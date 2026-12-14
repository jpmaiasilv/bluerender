-- Blue Render — Gestão (clients, projects/kanban, financial, project files)
-- only for organizations with a paid plan (Starter, Pro or Studio).
--
-- Depends on 20261214100000_plan_credits.sql (plan_grants). Purely additive and
-- idempotent: the existing per-table policies are NOT changed. One RESTRICTIVE
-- policy per table is added on top — Postgres ANDs restrictive policies with
-- the existing permissive ones, so access now needs BOTH "member/admin of the
-- organization" (unchanged) AND "the organization has a paid plan".
--
-- Nothing is deleted: a free organization's existing data stays in the database
-- and is visible again as soon as it subscribes.
--
-- Paid plan = (a) the organization's Stripe subscription is active, trialing or
-- past_due (a failed renewal keeps access while Stripe retries), or (b) a member
-- of the organization has an active plan granted by hand / Kiwify.

create or replace function public.org_has_paid_plan(org uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
      select 1 from public.organization_subscriptions s
      where s.organization_id = org
        and s.status in ('active', 'trialing', 'past_due')
        and s.plan is not null
    )
    or exists (
      select 1
      from public.plan_grants g
      join public.organization_members m on m.user_id = g.user_id
      where m.organization_id = org
        and g.status = 'active'
        and g.ends_at > now()
    );
$$;

-- For the app's screens: same answer as the database rules, but only for an
-- organization the caller belongs to (never reveals another org's plan).
create or replace function public.my_org_has_paid_plan(org uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.is_organization_member(org) and public.org_has_paid_plan(org);
$$;

revoke all on function public.org_has_paid_plan(uuid) from public, anon;
grant execute on function public.org_has_paid_plan(uuid) to authenticated, service_role;
revoke all on function public.my_org_has_paid_plan(uuid) from public, anon;
grant execute on function public.my_org_has_paid_plan(uuid) to authenticated, service_role;

do $$
declare
  t text;
begin
  foreach t in array array[
    'clients',
    'project_stages',
    'projects',
    'project_tasks',
    'project_tags',
    'project_tag_links',
    'project_history',
    'financial_categories',
    'financial_recurrences',
    'financial_transactions',
    'project_files'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists %I on public.%I', t || '_paid_plan_only', t);
      execute format(
        'create policy %I on public.%I as restrictive for all to authenticated using (public.org_has_paid_plan(organization_id)) with check (public.org_has_paid_plan(organization_id))',
        t || '_paid_plan_only', t
      );
    end if;
  end loop;
end
$$;

-- Project files in Storage (bucket "project-files", path "<organization_id>/...").
-- CASE (not OR) guarantees the path is only parsed as an organization id for
-- this bucket — other buckets' objects are never evaluated by the function.
-- Only `authenticated`: anonymous reads of public buckets are untouched (anon
-- has no access to project-files at all through the existing policies).
drop policy if exists "project_files_storage_paid_plan_only" on storage.objects;
create policy "project_files_storage_paid_plan_only"
  on storage.objects
  as restrictive
  for all
  to authenticated
  using (case when bucket_id = 'project-files' then public.org_has_paid_plan(((storage.foldername(name))[1])::uuid) else true end)
  with check (case when bucket_id = 'project-files' then public.org_has_paid_plan(((storage.foldername(name))[1])::uuid) else true end);

notify pgrst, 'reload schema';
