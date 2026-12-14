-- Blue Render — Plan credits (monthly refill) + manually granted plans
--
-- What this adds (purely additive, idempotent — safe to re-run):
--   1. organization_subscriptions.credits_user_id / next_refill_at:
--      who receives a Stripe subscription's credits, and (yearly plans only)
--      when the next monthly refill is due — a yearly Stripe plan is charged
--      once a year, so no invoice exists to trigger the monthly refill.
--   2. plan_grants: plans activated WITHOUT Stripe (admin panel today, Kiwify
--      webhook later). A grant for an e-mail with no account yet stays
--      'pending' and is claimed when that e-mail signs up / logs in.
--   3. plan_refill_events: one row per refill/reset ever applied — the
--      idempotency guard (a retried webhook or a second scheduler pass can
--      never refill twice).
--   4. wallet_reset_to(): sets a wallet's spendable balance to an exact value
--      ("zera e volta para 600"), atomically, writing one immutable ledger row.
--   5. find_user_id_by_email(): lets the backend resolve an e-mail to a user.
--
-- Written only by the backend (service_role). No browser role can call any
-- function here or write any of these tables.

-- 1. Stripe subscription refill bookkeeping ----------------------------------
alter table public.organization_subscriptions add column if not exists credits_user_id uuid references auth.users (id) on delete set null;
alter table public.organization_subscriptions add column if not exists next_refill_at timestamptz;

create index if not exists idx_org_subscriptions_next_refill
  on public.organization_subscriptions (next_refill_at)
  where next_refill_at is not null;

-- 2. Manually granted plans ----------------------------------------------------
create table if not exists public.plan_grants (
  id uuid primary key default gen_random_uuid(),
  email text not null check (email = lower(btrim(email)) and email <> ''),
  user_id uuid references auth.users (id) on delete set null,
  plan text not null check (plan in ('starter', 'pro', 'studio')),
  months integer not null check (months between 1 and 36),
  source text not null check (source in ('admin', 'kiwify')),
  status text not null default 'pending'
    check (status in ('pending', 'active', 'expired', 'canceled', 'refunded')),
  -- Set when the grant becomes active (now, or when a pending e-mail signs up).
  starts_at timestamptz,
  ends_at timestamptz,
  next_refill_at timestamptz,
  external_ref text,
  notes text,
  created_by text,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint plan_grants_active_has_dates check (
    status = 'pending' or (starts_at is not null and ends_at is not null and user_id is not null)
  )
);

create index if not exists idx_plan_grants_email_pending on public.plan_grants (email) where status = 'pending';
create index if not exists idx_plan_grants_user on public.plan_grants (user_id) where user_id is not null;
create index if not exists idx_plan_grants_due on public.plan_grants (next_refill_at) where status = 'active';
-- The same external purchase (e.g. a Kiwify order id) can only ever create one grant.
create unique index if not exists uq_plan_grants_source_ref on public.plan_grants (source, external_ref) where external_ref is not null;

drop trigger if exists trg_plan_grants_updated_at on public.plan_grants;
create trigger trg_plan_grants_updated_at
  before update on public.plan_grants
  for each row execute function public.set_updated_at();

alter table public.plan_grants enable row level security;
-- A user may see their own grants (e.g. "Plano Starter anual até 12/2027").
drop policy if exists plan_grants_select_own on public.plan_grants;
create policy plan_grants_select_own on public.plan_grants for select using (user_id = auth.uid());
revoke insert, update, delete on public.plan_grants from anon, authenticated;
grant select on public.plan_grants to authenticated;

-- 3. Refill idempotency ---------------------------------------------------------
create table if not exists public.plan_refill_events (
  idempotency_key text primary key,
  user_id uuid not null,
  target_balance integer not null check (target_balance >= 0),
  balance_before integer not null,
  reason text not null,
  created_at timestamptz not null default now()
);
alter table public.plan_refill_events enable row level security;
revoke all on public.plan_refill_events from anon, authenticated;

-- 4. Exact-balance reset ---------------------------------------------------------
-- Sets the spendable balance to p_target (creating the wallet if needed).
-- Credits currently reserved by a running generation are not touched: that
-- generation still captures or refunds them normally.
create or replace function public.wallet_reset_to(
  p_user uuid,
  p_target integer,
  p_reason text,
  p_idempotency_key text,
  p_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  w public.credit_wallets%rowtype;
  v_delta integer;
begin
  if p_user is null then raise exception 'invalid_user' using errcode = '22023'; end if;
  if p_target is null or p_target < 0 then raise exception 'invalid_amount' using errcode = '22023'; end if;
  if p_idempotency_key is null or btrim(p_idempotency_key) = '' then raise exception 'idempotency_key_required' using errcode = '22023'; end if;
  if p_reason is null or btrim(p_reason) = '' then raise exception 'reason_required' using errcode = '22023'; end if;

  insert into public.credit_wallets (user_id, balance) values (p_user, 0) on conflict (user_id) do nothing;
  select * into w from public.credit_wallets where user_id = p_user for update;

  insert into public.plan_refill_events (idempotency_key, user_id, target_balance, balance_before, reason)
  values (p_idempotency_key, p_user, p_target, w.balance, p_reason)
  on conflict (idempotency_key) do nothing;
  if not found then
    return jsonb_build_object('balance_after', w.balance, 'reused', true);
  end if;

  v_delta := p_target - w.balance;
  if v_delta <> 0 then
    update public.credit_wallets set balance = p_target where user_id = p_user;
    insert into public.credit_ledger (user_id, idempotency_key, transaction_type, amount, balance_before, balance_after, status, reason, tool, metadata)
    values (p_user, p_idempotency_key, 'adjustment', v_delta, w.balance, p_target, 'completed', p_reason, 'plan', coalesce(p_metadata, '{}'::jsonb));
  end if;
  return jsonb_build_object('balance_after', p_target, 'reused', false);
end;
$$;

-- 5. E-mail lookup (auth.users is not exposed through the API) ------------------
create or replace function public.find_user_id_by_email(p_email text)
returns uuid
language sql
stable
security definer
set search_path = public, auth, pg_temp
as $$
  select id from auth.users where lower(email) = lower(btrim(p_email)) order by created_at limit 1;
$$;

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'wallet_reset_to(uuid, integer, text, text, jsonb)',
    'find_user_id_by_email(text)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
end
$$;

notify pgrst, 'reload schema';
