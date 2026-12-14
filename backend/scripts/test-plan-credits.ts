/**
 * Plan credits: Stripe trial/monthly/yearly refills, plan end, plans granted by
 * hand (active now / pending until signup), monthly refill of 12-month grants,
 * expiry back to the free account, refund, idempotency and catch-up.
 *
 * Runs against the in-memory wallet + an in-memory PlanStore — no Supabase,
 * no Stripe, no network.
 *
 * Run: npx tsx scripts/test-plan-credits.ts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as wallet from '../src/services/creditWallet';
import * as pc from '../src/services/planCredits';

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.log(`  FAIL  ${name}`);
    console.log('        ', err instanceof Error ? err.stack : err);
    failed++;
  }
}

// --- in-memory PlanStore -----------------------------------------------------
class MemoryPlanStore implements pc.PlanStore {
  users = new Map<string, string>(); // email -> userId
  grants = new Map<string, pc.PlanGrant>();
  subs = new Map<string, pc.StripeSubscriptionRow>(); // orgId -> row
  members = new Map<string, string[]>(); // userId -> orgIds

  async findUserIdByEmail(email: string) { return this.users.get(email) ?? null; }
  async insertGrant(g: Omit<pc.PlanGrant, 'id' | 'createdAt'>) {
    if (g.externalRef) {
      const ex = [...this.grants.values()].find((x) => x.source === g.source && x.externalRef === g.externalRef);
      if (ex) return { grant: ex, created: false };
    }
    const grant = { ...g, id: crypto.randomUUID(), createdAt: new Date().toISOString() };
    this.grants.set(grant.id, grant);
    return { grant, created: true };
  }
  async updateGrant(id: string, patch: Partial<pc.PlanGrant>) {
    const g = { ...this.grants.get(id)!, ...patch };
    this.grants.set(id, g);
    return g;
  }
  async getGrant(id: string) { return this.grants.get(id) ?? null; }
  async pendingGrantsForEmail(email: string) { return [...this.grants.values()].filter((g) => g.email === email && g.status === 'pending'); }
  async activeGrantsForUser(userId: string) { return [...this.grants.values()].filter((g) => g.userId === userId && g.status === 'active'); }
  async dueGrants(now: string) {
    return [...this.grants.values()].filter((g) => g.status === 'active' && ((g.nextRefillAt && g.nextRefillAt <= now) || (g.endsAt && g.endsAt <= now)));
  }
  async listGrants() { return [...this.grants.values()]; }
  async subscriptionsForUser(userId: string) { return (this.members.get(userId) ?? []).map((o) => this.subs.get(o)).filter(Boolean) as pc.StripeSubscriptionRow[]; }
  async getSubscriptionByStripeId(id: string) { return [...this.subs.values()].find((s) => s.stripeSubscriptionId === id) ?? null; }
  async setSubscriptionRefill(orgId: string, patch: { creditsUserId?: string | null; nextRefillAt: string | null }) {
    const s = this.subs.get(orgId);
    if (!s) return;
    s.nextRefillAt = patch.nextRefillAt;
    if (patch.creditsUserId !== undefined) s.creditsUserId = patch.creditsUserId;
  }
  async dueSubscriptionRefills(now: string) { return [...this.subs.values()].filter((s) => s.nextRefillAt && s.nextRefillAt <= now); }
}

const mem = new wallet.MemoryWalletBackend();
wallet.setWalletBackendForTests(mem);
const store = new MemoryPlanStore();
pc.setPlanStoreForTests(store);

const bal = (u: string) => mem.balance(u);
let n = 0;
async function spend(userId: string, amount: number) {
  const r = await wallet.reserveCredits({ userId, amount, tool: 'test', generationId: crypto.randomUUID() });
  await wallet.captureCredits(r);
}
function newUser(email?: string) {
  const id = crypto.randomUUID();
  if (email) store.users.set(email, id);
  return id;
}
/** Simulates the Stripe webhook having synced organization_subscriptions. */
function stripeSub(userId: string, plan: 'starter' | 'pro' | 'studio', interval: 'monthly' | 'yearly', status: string, periodEnd: string) {
  const orgId = crypto.randomUUID();
  const subId = `sub_test_${++n}`;
  store.members.set(userId, [...(store.members.get(userId) ?? []), orgId]);
  store.subs.set(orgId, { organizationId: orgId, stripeSubscriptionId: subId, plan, interval, status, currentPeriodEnd: periodEnd, creditsUserId: null, nextRefillAt: null });
  const metadata = { organization_id: orgId, user_id: userId, plan, interval };
  return { orgId, subId, metadata };
}

async function main() {
  console.log('Plan credits\n');

  await test('addMonths clamps to the last day of the month', () => {
    assert.equal(pc.addMonths('2027-01-31T12:00:00.000Z', 1), '2027-02-28T12:00:00.000Z');
    assert.equal(pc.addMonths('2028-01-31T12:00:00.000Z', 1), '2028-02-29T12:00:00.000Z');
    assert.equal(pc.addMonths('2027-03-15T00:00:00.000Z', 12), '2028-03-15T00:00:00.000Z');
    assert.equal(pc.addMonths('2027-03-15T00:00:00.000Z', -12), '2026-03-15T00:00:00.000Z');
    assert.equal(pc.latestSlotIndex('2027-01-10T00:00:00.000Z', '2027-04-09T23:59:59.000Z'), 2);
    assert.equal(pc.latestSlotIndex('2027-01-10T00:00:00.000Z', '2027-04-10T00:00:00.000Z'), 3);
  });

  await test('Stripe monthly with 30-day trial: 100 in trial, 600 at first charge, resets (no accumulation) every month', async () => {
    const u = newUser();
    const s = stripeSub(u, 'starter', 'monthly', 'trialing', '2027-02-01T00:00:00.000Z');
    const sub = (status: string) => ({ id: s.subId, status, metadata: s.metadata, currentPeriodEnd: null });

    await pc.applyStripeInvoicePaid({ invoiceId: 'in_trial', billingReason: 'subscription_create', amountPaid: 0, subscription: sub('trialing') });
    assert.equal(await bal(u), 100, 'trial credits');
    await spend(u, 30);
    assert.equal(await bal(u), 70);

    await pc.applyStripeInvoicePaid({ invoiceId: 'in_m1', billingReason: 'subscription_cycle', amountPaid: 4990, subscription: sub('active') });
    assert.equal(await bal(u), 600, 'first real charge -> 600 (not 670)');
    await spend(u, 450);
    await pc.applyStripeInvoicePaid({ invoiceId: 'in_m2', billingReason: 'subscription_cycle', amountPaid: 4990, subscription: sub('active') });
    assert.equal(await bal(u), 600, 'month 2 -> back to 600 (leftover 150 does not accumulate)');

    await spend(u, 100);
    await pc.applyStripeInvoicePaid({ invoiceId: 'in_m2', billingReason: 'subscription_cycle', amountPaid: 4990, subscription: sub('active') });
    assert.equal(await bal(u), 500, 'a retried webhook for the same invoice never refills again');
  });

  await test('Stripe: invoices that are not subscription charges are ignored; missing metadata grants nothing', async () => {
    const u = newUser();
    const s = stripeSub(u, 'starter', 'monthly', 'active', '2027-02-01T00:00:00.000Z');
    const r1 = await pc.applyStripeInvoicePaid({ invoiceId: 'in_manual', billingReason: 'manual', amountPaid: 100, subscription: { id: s.subId, status: 'active', metadata: s.metadata, currentPeriodEnd: null } });
    assert.equal(r1.applied, false);
    const r2 = await pc.applyStripeInvoicePaid({ invoiceId: 'in_nomd', billingReason: 'subscription_cycle', amountPaid: 4990, subscription: { id: s.subId, status: 'active', metadata: {}, currentPeriodEnd: null } });
    assert.equal(r2.applied, false);
  });

  await test('Stripe subscription ended (end of paid period, or cancelled now on refund): credits go to 0', async () => {
    const u = newUser();
    const s = stripeSub(u, 'starter', 'monthly', 'active', '2027-02-01T00:00:00.000Z');
    await pc.applyStripeInvoicePaid({ invoiceId: 'in_end1', billingReason: 'subscription_create', amountPaid: 4990, subscription: { id: s.subId, status: 'active', metadata: s.metadata, currentPeriodEnd: null } });
    assert.equal(await bal(u), 600);
    store.subs.get(s.orgId)!.status = 'canceled'; // webhook syncs status first
    const r = await pc.applyStripeSubscriptionEnded({ id: s.subId, metadata: s.metadata });
    assert.equal(r.zeroed, true);
    assert.equal(await bal(u), 0);
    assert.equal(await pc.getEffectivePlan(u), null, 'back to the free account');
  });

  await test('Stripe yearly: 600 on payment, then the scheduler refills every month until the year ends', async () => {
    const u = newUser();
    const paidAt = '2027-01-10T10:00:00.000Z';
    const periodEnd = '2028-01-10T10:00:00.000Z';
    const s = stripeSub(u, 'starter', 'yearly', 'active', periodEnd);
    await pc.applyStripeInvoicePaid({ invoiceId: 'in_y1', billingReason: 'subscription_create', amountPaid: 49900, subscription: { id: s.subId, status: 'active', metadata: s.metadata, currentPeriodEnd: periodEnd } }, paidAt);
    assert.equal(await bal(u), 600);
    assert.equal(store.subs.get(s.orgId)!.nextRefillAt, '2027-02-10T10:00:00.000Z');

    await spend(u, 500);
    let sum = await pc.runDuePlanRefills('2027-02-01T00:00:00.000Z');
    assert.equal(sum.refilled, 0, 'not due yet');
    assert.equal(await bal(u), 100);
    sum = await pc.runDuePlanRefills('2027-02-10T10:05:00.000Z');
    assert.equal(sum.refilled, 1);
    assert.equal(await bal(u), 600, 'month 2 refill');
    await spend(u, 50);
    sum = await pc.runDuePlanRefills('2027-02-10T10:15:00.000Z');
    assert.equal(sum.refilled, 0, 'a second pass the same month does nothing');
    assert.equal(await bal(u), 550);

    for (let m = 3; m <= 12; m++) {
      await spend(u, 10);
      const when = pc.addMonths(paidAt, m - 1);
      await pc.runDuePlanRefills(new Date(Date.parse(when) + 60_000).toISOString());
      assert.equal(await bal(u), 600, `month ${m}`);
    }
    assert.equal(store.subs.get(s.orgId)!.nextRefillAt, null, 'after month 12 the renewal invoice takes over');
  });

  await test('Plan granted by hand to an existing account: active now, 600 every month for 12 months, then free again', async () => {
    const u = newUser('cliente@exemplo.com');
    const start = '2027-03-05T14:00:00.000Z';
    const { grant, activatedNow } = await pc.createPlanGrant({ email: '  Cliente@Exemplo.com ', plan: 'starter', months: 12, source: 'admin', createdBy: 'admin@test' }, start);
    assert.equal(activatedNow, true);
    assert.equal(grant.status, 'active');
    assert.equal(grant.endsAt, '2028-03-05T14:00:00.000Z');
    assert.equal(await bal(u), 600);
    assert.equal((await pc.getEffectivePlan(u, { now: start }))?.plan, 'starter');

    for (let m = 1; m <= 11; m++) {
      await spend(u, 123);
      await pc.runDuePlanRefills(new Date(Date.parse(pc.addMonths(start, m)) + 60_000).toISOString());
      assert.equal(await bal(u), 600, `refill ${m}`);
    }
    const grantNow = store.grants.get(grant.id)!;
    assert.equal(grantNow.nextRefillAt, pc.addMonths(start, 12));

    await spend(u, 1);
    const sum = await pc.runDuePlanRefills('2028-03-05T14:01:00.000Z');
    assert.equal(sum.expired, 1);
    assert.equal(store.grants.get(grant.id)!.status, 'expired');
    assert.equal(await bal(u), 0, 'after 12 months: credits 0');
    assert.equal(await pc.getEffectivePlan(u, { now: '2028-03-05T14:01:00.000Z' }), null, 'back to the free account');
  });

  await test('Scheduler down for 3 months: one catch-up refill, next refill on the right date', async () => {
    const u = newUser('atraso@exemplo.com');
    const start = '2027-01-20T00:00:00.000Z';
    const { grant } = await pc.createPlanGrant({ email: 'atraso@exemplo.com', plan: 'starter', months: 12, source: 'admin' }, start);
    await spend(u, 400);
    const sum = await pc.runDuePlanRefills('2027-04-25T00:00:00.000Z');
    assert.equal(sum.refilled, 1);
    assert.equal(await bal(u), 600);
    assert.equal(store.grants.get(grant.id)!.nextRefillAt, '2027-05-20T00:00:00.000Z');
  });

  await test('Plan for an e-mail with no account: waits, and starts only when that e-mail signs up AND confirms it', async () => {
    const start = '2027-05-01T00:00:00.000Z';
    const { grant, activatedNow } = await pc.createPlanGrant({ email: 'novo@exemplo.com', plan: 'starter', months: 12, source: 'admin' }, start);
    assert.equal(activatedNow, false);
    assert.equal(grant.status, 'pending');

    const u = newUser('novo@exemplo.com');
    const signup = '2027-05-20T09:00:00.000Z';
    assert.equal((await pc.claimPendingGrants({ id: u, email: 'novo@exemplo.com', emailConfirmed: false }, signup)).length, 0, 'unconfirmed e-mail cannot claim');
    assert.equal(store.grants.get(grant.id)!.status, 'pending');

    await pc.syncPlanForUser({ id: u, email: 'Novo@Exemplo.com', emailConfirmed: true }, signup);
    const g = store.grants.get(grant.id)!;
    assert.equal(g.status, 'active');
    assert.equal(g.userId, u);
    assert.equal(g.startsAt, signup, 'the 12 months count from activation, not from purchase');
    assert.equal(g.endsAt, '2028-05-20T09:00:00.000Z');
    assert.equal(await bal(u), 600);
    await pc.syncPlanForUser({ id: u, email: 'novo@exemplo.com', emailConfirmed: true }, signup);
    assert.equal(await bal(u), 600, 'claiming twice changes nothing');
  });

  await test('Refund of a plan granted by hand: access cut and credits 0 immediately', async () => {
    const u = newUser('reembolso@exemplo.com');
    const { grant } = await pc.createPlanGrant({ email: 'reembolso@exemplo.com', plan: 'starter', months: 12, source: 'admin' }, '2027-06-01T00:00:00.000Z');
    assert.equal(await bal(u), 600);
    const ended = await pc.endPlanGrant(grant.id, 'refunded', '2027-06-03T00:00:00.000Z');
    assert.equal(ended.status, 'refunded');
    assert.equal(await bal(u), 0);
    assert.equal(await pc.getEffectivePlan(u, { now: '2027-06-03T00:00:00.000Z' }), null);
    const sum = await pc.runDuePlanRefills('2027-07-02T00:00:00.000Z');
    assert.equal(store.grants.get(grant.id)!.status, 'refunded', 'no more refills after a refund');
    assert.equal(sum.refilled + sum.expired >= 0, true);
    assert.equal(await bal(u), 0);
  });

  await test('Same external purchase (e.g. Kiwify order) never creates a second plan', async () => {
    newUser('kiwi@exemplo.com');
    const a = await pc.createPlanGrant({ email: 'kiwi@exemplo.com', plan: 'starter', months: 12, source: 'kiwify', externalRef: 'order_123' }, '2027-07-01T00:00:00.000Z');
    const b = await pc.createPlanGrant({ email: 'kiwi@exemplo.com', plan: 'starter', months: 12, source: 'kiwify', externalRef: 'order_123' }, '2027-07-01T00:01:00.000Z');
    assert.equal(a.created, true);
    assert.equal(b.created, false);
    assert.equal(a.grant.id, b.grant.id);
  });

  await test('A plan ending does not zero credits while another paid plan is still active', async () => {
    const u = newUser('dois@exemplo.com');
    const s = stripeSub(u, 'pro', 'monthly', 'active', '2099-01-01T00:00:00.000Z');
    const { grant } = await pc.createPlanGrant({ email: 'dois@exemplo.com', plan: 'starter', months: 1, source: 'admin' }, '2027-08-01T00:00:00.000Z');
    await pc.applyStripeInvoicePaid({ invoiceId: 'in_two', billingReason: 'subscription_create', amountPaid: 11990, subscription: { id: s.subId, status: 'active', metadata: s.metadata, currentPeriodEnd: null } });
    assert.equal(await bal(u), 2000);
    await pc.runDuePlanRefills('2027-09-02T00:00:00.000Z');
    assert.equal(store.grants.get(grant.id)!.status, 'expired');
    assert.equal(await bal(u), 2000, 'Stripe Pro is still paid: credits kept');
    assert.equal((await pc.getEffectivePlan(u, { now: '2027-09-02T00:00:00.000Z' }))?.plan, 'pro');
  });

  await test('Invalid input is refused', async () => {
    await assert.rejects(pc.createPlanGrant({ email: 'sem-arroba', plan: 'starter', months: 12, source: 'admin' }), /invalid_email/);
    await assert.rejects(pc.createPlanGrant({ email: 'a@b.com', plan: 'starter', months: 0, source: 'admin' }), /invalid_months/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

void main();
