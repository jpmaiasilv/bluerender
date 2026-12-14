/**
 * Validates supabase/migrations/20261214110000_management_paid_only.sql on an
 * embedded PostgreSQL (PGlite), running the REAL auth, management, files,
 * billing and plan migrations first: a free organization cannot read or write
 * clients / projects / kanban / financial / project files; a paid one (Stripe
 * or plan granted by hand) can; existing data is kept and comes back when the
 * organization subscribes; other organizations and other Storage buckets are
 * not affected.
 *
 * Needs @electric-sql/pglite (not a repo dependency): PGLITE_DIR=<folder with it>.
 * Run: PGLITE_DIR=<dir> npx tsx scripts/test-management-paid-only-sql.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const PGLITE_DIR = process.env.PGLITE_DIR || 'C:/Users/jpmai/AppData/Local/Temp/pgtest';
const MIGRATIONS = path.resolve(__dirname, '../../supabase/migrations');
const FREE_USER = '11111111-1111-4111-8111-111111111111';
const PAID_USER = '22222222-2222-4222-8222-222222222222';
const GRANT_USER = '33333333-3333-4333-8333-333333333333';
const FREE_ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PAID_ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GRANT_ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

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
  console.log('Gestão only for paid plans — executed on embedded PostgreSQL\n');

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
    create schema if not exists storage;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (id uuid default gen_random_uuid() primary key, bucket_id text, name text, owner uuid);
    alter table storage.objects enable row level security;
    create or replace function storage.foldername(name text) returns text[] language sql as $$
      select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
    grant usage on schema public, auth, storage to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    grant all on storage.objects to anon, authenticated, service_role;
    -- another bucket, readable by anyone, must keep working
    create policy other_bucket_read on storage.objects for select to anon, authenticated using (bucket_id = 'public-stuff');
  `);
  const load = (f: string) => fs.readFileSync(path.join(MIGRATIONS, f), 'utf8').replace(/create extension if not exists pgcrypto;/g, '');
  const files = [
    '20260826120000_auth_foundation.sql',
    '20260826130000_management_foundation.sql',
    '20260902120000_billing_subscriptions.sql',
    '20260902140000_project_files.sql',
    '20260903000000_financial_evolution.sql',
    '20260920100000_credit_wallet.sql',
    '20261214100000_plan_credits.sql',
    '20261214110000_management_paid_only.sql',
  ];
  for (const f of files) {
    try {
      await db.exec(load(f));
    } catch (err) {
      throw new Error(`${f}: ${(err as Error).message}`);
    }
  }
  await db.exec(load('20261214110000_management_paid_only.sql')); // idempotent re-run

  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as any[];
  await db.exec(`
    insert into auth.users (id, email) values ('${FREE_USER}', 'free@x.com'), ('${PAID_USER}', 'paid@x.com'), ('${GRANT_USER}', 'grant@x.com');
    insert into public.organizations (id, name, owner_id) values ('${FREE_ORG}', 'Free', '${FREE_USER}'), ('${PAID_ORG}', 'Paid', '${PAID_USER}'), ('${GRANT_ORG}', 'Grant', '${GRANT_USER}');
    insert into public.organization_members (organization_id, user_id, role) values ('${FREE_ORG}', '${FREE_USER}', 'owner'), ('${PAID_ORG}', '${PAID_USER}', 'owner'), ('${GRANT_ORG}', '${GRANT_USER}', 'owner');
    insert into public.organization_subscriptions (organization_id, plan, billing_interval, status) values ('${PAID_ORG}', 'starter', 'monthly', 'active');
    insert into public.plan_grants (email, user_id, plan, months, source, status, starts_at, ends_at) values ('grant@x.com', '${GRANT_USER}', 'starter', 12, 'admin', 'active', now(), now() + interval '1 year');
    -- data a free org already had before this change
    insert into public.clients (organization_id, name) values ('${FREE_ORG}', 'Cliente antigo');
    insert into public.project_stages (id, organization_id, name) values
      ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', '${FREE_ORG}', 'Briefing'),
      ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', '${PAID_ORG}', 'Briefing');
  `);
  const FREE_STAGE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const PAID_STAGE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  const as = async <T>(user: string, fn: () => Promise<T>): Promise<T> => {
    await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${user}', false);`);
    try {
      return await fn();
    } finally {
      await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`);
    }
  };
  const expectDenied = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      assert.match(String((err as Error).message), /row-level security|permission denied/);
      return;
    }
    assert.fail('expected the write to be refused');
  };

  await test('policies exist on every management table (and are restrictive)', async () => {
    const rows = await q(`select tablename, permissive from pg_policies where policyname like '%_paid_plan_only' order by 1`);
    const tables = rows.map((r) => r.tablename);
    for (const t of ['clients', 'projects', 'project_stages', 'project_tasks', 'financial_transactions', 'financial_categories', 'financial_recurrences', 'project_files', 'project_history', 'project_tags', 'project_tag_links', 'objects']) {
      assert.ok(tables.includes(t), t);
    }
    for (const r of rows) assert.equal(r.permissive, 'RESTRICTIVE', r.tablename);
  });

  await test('free organization: cannot read its clients, nor create clients / projects / financial entries', async () => {
    await as(FREE_USER, async () => {
      assert.equal((await q(`select * from public.clients`)).length, 0, 'old data hidden (not deleted)');
      await expectDenied(() => q(`insert into public.clients (organization_id, name) values ($1, 'Novo')`, [FREE_ORG]));
      await expectDenied(() => q(`insert into public.projects (organization_id, stage_id, name) values ($1, $2, 'Obra')`, [FREE_ORG, FREE_STAGE]));
      await expectDenied(() => q(`insert into public.financial_categories (organization_id, name, type) values ($1, 'X', 'income')`, [FREE_ORG]));
      assert.equal((await q(`select public.my_org_has_paid_plan($1) as ok`, [FREE_ORG]))[0].ok, false);
    });
  });

  await test('paid organization (Stripe active): full use of the management tables', async () => {
    await as(PAID_USER, async () => {
      await q(`insert into public.clients (organization_id, name) values ($1, 'Cliente pago')`, [PAID_ORG]);
      await q(`insert into public.projects (organization_id, stage_id, name) values ($1, $2, 'Obra paga')`, [PAID_ORG, PAID_STAGE]);
      assert.equal((await q(`select name from public.projects`)).length, 1);
      assert.equal((await q(`select name from public.clients`)).length, 1);
      assert.equal((await q(`select public.my_org_has_paid_plan($1) as ok`, [PAID_ORG]))[0].ok, true);
    });
  });

  await test('organization of a user with a plan granted by hand (Kiwify/admin): also paid', async () => {
    await as(GRANT_USER, async () => {
      await q(`insert into public.clients (organization_id, name) values ($1, 'Cliente Kiwify')`, [GRANT_ORG]);
      assert.equal((await q(`select public.my_org_has_paid_plan($1) as ok`, [GRANT_ORG]))[0].ok, true);
    });
  });

  await test('a member never learns another organization\'s plan', async () => {
    await as(FREE_USER, async () => {
      assert.equal((await q(`select public.my_org_has_paid_plan($1) as ok`, [PAID_ORG]))[0].ok, false);
      assert.equal((await q(`select * from public.clients`)).length, 0, 'still cannot see the paid org data');
    });
  });

  await test('subscribing brings the old data back; cancelling (Stripe status canceled) hides it again', async () => {
    await q(`insert into public.organization_subscriptions (organization_id, plan, billing_interval, status) values ($1, 'starter', 'monthly', 'trialing')`, [FREE_ORG]);
    await as(FREE_USER, async () => {
      assert.deepEqual((await q(`select name from public.clients`)).map((r) => r.name), ['Cliente antigo'], 'trial gives access, old client is back');
    });
    await q(`update public.organization_subscriptions set status = 'canceled' where organization_id = $1`, [FREE_ORG]);
    await as(FREE_USER, async () => {
      assert.equal((await q(`select * from public.clients`)).length, 0);
    });
    assert.equal((await q(`select count(*)::int as n from public.clients where organization_id = $1`, [FREE_ORG]))[0].n, 1, 'data still in the database');
  });

  await test('a granted plan that expired or was refunded no longer gives access', async () => {
    await q(`update public.plan_grants set status = 'refunded' where user_id = $1`, [GRANT_USER]);
    await as(GRANT_USER, async () => {
      assert.equal((await q(`select * from public.clients`)).length, 0);
    });
    await q(`update public.plan_grants set status = 'active', ends_at = now() - interval '1 minute' where user_id = $1`, [GRANT_USER]);
    await as(GRANT_USER, async () => {
      assert.equal((await q(`select * from public.clients`)).length, 0, 'past ends_at = no access even before the scheduler marks it expired');
    });
  });

  await test('Storage: project files blocked for free orgs, allowed for paid; other buckets untouched', async () => {
    await q(`insert into storage.objects (bucket_id, name) values ('project-files', $1), ('project-files', $2), ('public-stuff', 'logo/not-a-uuid/x.png')`, [`${FREE_ORG}/p/a.pdf`, `${PAID_ORG}/p/b.pdf`]);
    await as(FREE_USER, async () => {
      assert.equal((await q(`select * from storage.objects where bucket_id = 'project-files'`)).length, 0);
      await expectDenied(() => q(`insert into storage.objects (bucket_id, name) values ('project-files', $1)`, [`${FREE_ORG}/p/c.pdf`]));
      assert.equal((await q(`select * from storage.objects where bucket_id = 'public-stuff'`)).length, 1, 'another bucket (path is not an org id) still readable');
    });
    await as(PAID_USER, async () => {
      assert.deepEqual((await q(`select name from storage.objects where bucket_id = 'project-files'`)).map((r) => r.name), [`${PAID_ORG}/p/b.pdf`]);
    });
    await db.exec(`set role anon;`);
    try {
      assert.equal((await q(`select * from storage.objects where bucket_id = 'public-stuff'`)).length, 1, 'anonymous public reads unaffected');
    } finally {
      await db.exec(`reset role;`);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

void main().catch((err) => {
  console.log('SETUP FAILED:', err instanceof Error ? err.message.slice(0, 400) : err);
  process.exit(1);
});
