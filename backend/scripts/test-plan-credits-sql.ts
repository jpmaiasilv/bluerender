/**
 * Validates supabase/migrations/20261214100000_plan_credits.sql on an embedded
 * PostgreSQL (PGlite): wallet_reset_to (exact reset, idempotency, ledger row,
 * reserved credits untouched), find_user_id_by_email, plan_grants constraints,
 * RLS and function privileges. Same approach as test-wallet-sql.ts.
 *
 * Needs @electric-sql/pglite (not a repo dependency): point PGLITE_DIR at a
 * folder whose node_modules contains it. Without it this suite reports SKIPPED.
 *
 * Run: PGLITE_DIR=<dir> npx tsx scripts/test-plan-credits-sql.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const PGLITE_DIR = process.env.PGLITE_DIR || 'C:/Users/jpmai/AppData/Local/Temp/pgtest';
const MIGRATIONS = path.resolve(__dirname, '../../supabase/migrations');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.log(`  FAIL  ${name}`);
    console.log('        ', err instanceof Error ? err.message : err);
    failed++;
  }
}

async function main() {
  let PGlite: new () => any;
  try {
    PGlite = createRequire(path.join(PGLITE_DIR, 'noop.js'))('@electric-sql/pglite').PGlite;
  } catch {
    console.log(`SKIPPED: @electric-sql/pglite not found (looked in ${PGLITE_DIR}/node_modules).`);
    process.exit(0);
  }
  const db = new PGlite();
  console.log('Plan credits migration — executed on embedded PostgreSQL\n');

  await db.exec(`
    create schema if not exists auth;
    create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}'::jsonb, created_at timestamptz default now());
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
    end $$;
    grant usage on schema public, auth to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    -- Minimal stand-ins for what 20260826120000_auth_foundation.sql provides (it needs pgcrypto, absent in PGlite).
    create or replace function public.set_updated_at() returns trigger language plpgsql as $$
      begin new.updated_at = now(); return new; end; $$;
    create table public.organizations (id uuid primary key default gen_random_uuid(), name text, owner_id uuid);
    create table public.organization_members (organization_id uuid, user_id uuid, role text, primary key (organization_id, user_id));
    create or replace function public.is_organization_member(org uuid) returns boolean language sql stable as $$
      select exists (select 1 from public.organization_members where organization_id = org and user_id = auth.uid()) $$;
  `);
  const files = ['20260902120000_billing_subscriptions.sql', '20260920100000_credit_wallet.sql', '20261214100000_plan_credits.sql'];
  for (const f of files) await db.exec(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
  for (const f of files.slice(-1)) await db.exec(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8')); // idempotent re-run
  await db.exec(`insert into auth.users (id, email) values ('${A}', 'Ana@Exemplo.com'), ('${B}', 'bia@exemplo.com');`);

  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as any[];
  const reset = async (u: string, target: number, key: string) => (await q(`select public.wallet_reset_to($1, $2, 'test', $3) as r`, [u, target, key]))[0].r;
  const wallet = async (u: string) => (await q('select balance, reserved_balance from public.credit_wallets where user_id = $1', [u]))[0];
  const asRole = async (role: string, sub: string | null, fn: () => Promise<void>) => {
    await db.exec(`set role ${role}; select set_config('request.jwt.claim.sub', '${sub ?? ''}', false);`);
    try {
      await fn();
    } finally {
      await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`);
    }
  };
  const expectError = async (fn: () => Promise<unknown>, match: RegExp) => {
    try {
      await fn();
    } catch (err) {
      assert.match(String((err as Error).message), match);
      return;
    }
    assert.fail(`expected an error matching ${match}`);
  };

  await test('migration is idempotent and adds tables, columns and functions', async () => {
    const tables = (await q(`select table_name from information_schema.tables where table_schema='public'`)).map((r) => r.table_name);
    for (const t of ['plan_grants', 'plan_refill_events']) assert.ok(tables.includes(t), t);
    const cols = (await q(`select column_name from information_schema.columns where table_name='organization_subscriptions'`)).map((r) => r.column_name);
    for (const c of ['credits_user_id', 'next_refill_at']) assert.ok(cols.includes(c), c);
  });

  await test('wallet_reset_to creates the wallet and sets the exact balance (up and down), one ledger row each', async () => {
    const r1 = await reset(A, 600, 'k1');
    assert.deepEqual(r1, { balance_after: 600, reused: false });
    assert.equal((await wallet(A)).balance, 600);
    await q(`update public.credit_wallets set balance = 150 where user_id = $1`, [A]); // spent 450
    const r2 = await reset(A, 600, 'k2');
    assert.equal(r2.balance_after, 600);
    const rows = await q(`select transaction_type, amount, balance_before, balance_after, tool from public.credit_ledger where user_id=$1 and idempotency_key in ('k1','k2') order by created_at`, [A]);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1], { transaction_type: 'adjustment', amount: 450, balance_before: 150, balance_after: 600, tool: 'plan' });
    const r3 = await reset(A, 0, 'k3');
    assert.equal(r3.balance_after, 0);
    assert.equal((await wallet(A)).balance, 0);
  });

  await test('wallet_reset_to is idempotent per key (a retried webhook never refills twice)', async () => {
    await reset(B, 600, 'inv_1');
    await q(`update public.credit_wallets set balance = 200 where user_id = $1`, [B]);
    const again = await reset(B, 600, 'inv_1');
    assert.deepEqual(again, { balance_after: 200, reused: true });
    assert.equal((await wallet(B)).balance, 200);
  });

  await test('reset to the same value still records the key (so it cannot fire later)', async () => {
    await reset(B, 200, 'same');
    await q(`update public.credit_wallets set balance = 50 where user_id = $1`, [B]);
    assert.equal((await reset(B, 200, 'same')).reused, true);
    assert.equal((await wallet(B)).balance, 50);
  });

  await test('reserved credits (generation running) are not touched by a reset', async () => {
    await reset(A, 600, 'k4');
    await q(`select public.wallet_reserve($1, 100, 'render', null, 'res1', '{}'::jsonb)`, [A]);
    await reset(A, 600, 'k5');
    assert.deepEqual(await wallet(A), { balance: 600, reserved_balance: 100 });
  });

  await test('invalid input is refused', async () => {
    await expectError(() => reset(A, -1, 'neg'), /invalid_amount/);
    await expectError(() => q(`select public.wallet_reset_to($1, 10, 'x', '')`, [A]), /idempotency_key_required/);
  });

  await test('find_user_id_by_email ignores case and spaces', async () => {
    assert.equal((await q(`select public.find_user_id_by_email('  ana@exemplo.COM ') as id`))[0].id, A);
    assert.equal((await q(`select public.find_user_id_by_email('ninguem@exemplo.com') as id`))[0].id, null);
  });

  await test('plan_grants: e-mail must be normalized, active rows need dates, external ref is unique per source', async () => {
    await expectError(() => q(`insert into public.plan_grants (email, plan, months, source) values ('Ana@X.com', 'starter', 12, 'admin')`), /check/i);
    await expectError(() => q(`insert into public.plan_grants (email, plan, months, source, status) values ('a@x.com', 'starter', 12, 'admin', 'active')`), /plan_grants_active_has_dates/);
    await q(`insert into public.plan_grants (email, plan, months, source, external_ref) values ('a@x.com', 'starter', 12, 'kiwify', 'ord1')`);
    await expectError(() => q(`insert into public.plan_grants (email, plan, months, source, external_ref) values ('a@x.com', 'starter', 12, 'kiwify', 'ord1')`), /uq_plan_grants_source_ref|duplicate/);
  });

  await test('browser roles cannot call the functions nor write grants/refill events; a user sees only their own grants', async () => {
    await q(`insert into public.plan_grants (email, user_id, plan, months, source, status, starts_at, ends_at) values ('ana@exemplo.com', $1, 'starter', 12, 'admin', 'active', now(), now() + interval '1 year')`, [A]);
    for (const role of ['anon', 'authenticated']) {
      await asRole(role, A, async () => {
        await expectError(() => reset(A, 9999, 'hack'), /permission denied/);
        await expectError(() => q(`select public.find_user_id_by_email('bia@exemplo.com')`), /permission denied/);
        await expectError(() => q(`insert into public.plan_grants (email, plan, months, source) values ('z@z.com', 'studio', 36, 'admin')`), /permission denied|row-level security/);
        await expectError(() => q(`select * from public.plan_refill_events`), /permission denied/);
      });
    }
    await asRole('authenticated', A, async () => {
      const mine = await q(`select email from public.plan_grants`);
      assert.deepEqual(mine.map((r) => r.email), ['ana@exemplo.com']);
    });
    await asRole('authenticated', B, async () => {
      assert.equal((await q(`select email from public.plan_grants`)).length, 0);
    });
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

void main();
