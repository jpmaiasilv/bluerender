import { serverLogger } from '../lib/logger';
import { getSupabaseAdmin } from '../lib/supabaseAdmin';
import { BillingInterval, BillingPlanId, PLAN_MONTHLY_CREDITS, TRIAL_CREDITS, isBillingInterval, isBillingPlanId } from '../config/billingPlans';
import { resetCreditsTo } from './creditWallet';

/**
 * Paid-plan credits. Rules (decided with the owner, 2026-12-14):
 *   - Every month the wallet is RESET to the plan's credits (leftovers do not
 *     accumulate): Starter 600, Pro 2000, Studio 7000.
 *   - Stripe free trial: TRIAL_CREDITS (100); the full amount arrives with the
 *     first real charge.
 *   - Cancelled: credits stay until the end of the paid period, then go to 0.
 *     Refunded: back to 0 immediately.
 *   - Yearly plans (Stripe yearly, or granted by hand / Kiwify) get the monthly
 *     refill from the scheduler below — there is no monthly invoice to trigger it.
 *   - A plan granted by hand lasts `months` months, then the account returns to free.
 *
 * Every balance change goes through resetCreditsTo() with a deterministic
 * idempotency key, so a retried webhook or a second scheduler pass (or two
 * server instances) can never refill twice.
 */

export type PlanSource = 'stripe' | 'admin' | 'kiwify';
export type GrantSource = 'admin' | 'kiwify';
export type GrantStatus = 'pending' | 'active' | 'expired' | 'canceled' | 'refunded';

export interface PlanGrant {
  id: string;
  email: string;
  userId: string | null;
  plan: BillingPlanId;
  months: number;
  source: GrantSource;
  status: GrantStatus;
  startsAt: string | null;
  endsAt: string | null;
  nextRefillAt: string | null;
  externalRef: string | null;
  notes: string | null;
  createdBy: string | null;
  endedAt: string | null;
  createdAt: string;
}

export interface StripeSubscriptionRow {
  organizationId: string;
  stripeSubscriptionId: string | null;
  plan: BillingPlanId | null;
  interval: BillingInterval | null;
  status: string;
  currentPeriodEnd: string | null;
  creditsUserId: string | null;
  nextRefillAt: string | null;
}

export interface EffectivePlan {
  plan: BillingPlanId;
  source: PlanSource;
  status: 'active' | 'trialing' | 'past_due';
  /** When paid access ends if nothing renews it (grant end / current Stripe period end). */
  accessUntil: string | null;
  grantId: string | null;
  organizationId: string | null;
}

/** Persistence used by this service — Supabase in the app, in-memory in tests. */
export interface PlanStore {
  findUserIdByEmail(email: string): Promise<string | null>;
  insertGrant(g: Omit<PlanGrant, 'id' | 'createdAt'>): Promise<{ grant: PlanGrant; created: boolean }>;
  updateGrant(id: string, patch: Partial<PlanGrant>): Promise<PlanGrant>;
  getGrant(id: string): Promise<PlanGrant | null>;
  pendingGrantsForEmail(email: string): Promise<PlanGrant[]>;
  activeGrantsForUser(userId: string): Promise<PlanGrant[]>;
  /** Active grants whose next refill or end is due. */
  dueGrants(nowIso: string): Promise<PlanGrant[]>;
  listGrants(limit: number): Promise<PlanGrant[]>;
  /** Stripe subscriptions of every organization the user belongs to. */
  subscriptionsForUser(userId: string): Promise<StripeSubscriptionRow[]>;
  getSubscriptionByStripeId(subscriptionId: string): Promise<StripeSubscriptionRow | null>;
  setSubscriptionRefill(organizationId: string, patch: { creditsUserId?: string | null; nextRefillAt: string | null }): Promise<void>;
  dueSubscriptionRefills(nowIso: string): Promise<StripeSubscriptionRow[]>;
}

// --- Dates ---------------------------------------------------------------------

/** Calendar months added, clamped to the month's last day (Jan 31 + 1 month = Feb 28/29). */
export function addMonths(iso: string, months: number): string {
  const d = new Date(iso);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString();
}

/** Index of the latest monthly slot (anchor + k months) at or before `now`; -1 if now is before the anchor. */
export function latestSlotIndex(anchorIso: string, nowIso: string): number {
  const now = Date.parse(nowIso);
  if (now < Date.parse(anchorIso)) return -1;
  let k = 0;
  while (Date.parse(addMonths(anchorIso, k + 1)) <= now) k++;
  return k;
}

const PLAN_RANK: Record<BillingPlanId, number> = { starter: 1, pro: 2, studio: 3 };
const PAID_STRIPE_STATUSES = new Set(['active', 'trialing', 'past_due']);

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

// --- Store selection -----------------------------------------------------------

let storeOverride: PlanStore | null = null;
export function setPlanStoreForTests(store: PlanStore | null): void {
  storeOverride = store;
}
function store(): PlanStore {
  return storeOverride ?? supabasePlanStore;
}

// --- Effective plan (who has paid access right now) ----------------------------

/** The user's best paid plan right now, or null for a free account. */
export async function getEffectivePlan(userId: string, opts: { now?: string; exclude?: { grantId?: string; stripeSubscriptionId?: string } } = {}): Promise<EffectivePlan | null> {
  const now = Date.parse(opts.now ?? new Date().toISOString());
  const candidates: EffectivePlan[] = [];

  for (const g of await store().activeGrantsForUser(userId)) {
    if (g.id === opts.exclude?.grantId) continue;
    if (g.status !== 'active' || !g.endsAt || Date.parse(g.endsAt) <= now) continue;
    candidates.push({ plan: g.plan, source: g.source, status: 'active', accessUntil: g.endsAt, grantId: g.id, organizationId: null });
  }
  for (const s of await store().subscriptionsForUser(userId)) {
    if (s.stripeSubscriptionId && s.stripeSubscriptionId === opts.exclude?.stripeSubscriptionId) continue;
    if (!s.plan || !PAID_STRIPE_STATUSES.has(s.status)) continue;
    candidates.push({ plan: s.plan, source: 'stripe', status: s.status as EffectivePlan['status'], accessUntil: s.currentPeriodEnd, grantId: null, organizationId: s.organizationId });
  }
  candidates.sort((a, b) => PLAN_RANK[b.plan] - PLAN_RANK[a.plan]);
  return candidates[0] ?? null;
}

/** Zeroes the wallet when a plan ends — unless the user still has another paid plan (that one keeps its own credits). */
async function zeroIfNoOtherPlan(userId: string, reason: string, key: string, exclude: { grantId?: string; stripeSubscriptionId?: string }, now?: string): Promise<boolean> {
  const other = await getEffectivePlan(userId, { exclude, now });
  if (other) {
    serverLogger.log(`Plan ended (${reason}) for user ${userId}, but another ${other.plan} plan (${other.source}) is still active — credits kept.`);
    return false;
  }
  await resetCreditsTo(userId, 0, reason, key);
  return true;
}

// --- Stripe --------------------------------------------------------------------

export interface InvoicePaidInput {
  invoiceId: string;
  billingReason: string | null;
  amountPaid: number;
  subscription: {
    id: string;
    status: string;
    metadata: Record<string, string> | null | undefined;
    /** Item period end (ISO) — the end of what this invoice paid for. */
    currentPeriodEnd: string | null;
  };
}

const REFILL_BILLING_REASONS = new Set(['subscription_create', 'subscription_cycle', 'subscription_update']);

/**
 * invoice.paid: the moment money (or a free-trial start) is confirmed. Resets
 * the subscriber's wallet: TRIAL_CREDITS while trialing, the full plan amount
 * for every real charge. Yearly plans also get their monthly refill scheduled.
 */
export async function applyStripeInvoicePaid(input: InvoicePaidInput, now = new Date().toISOString()): Promise<{ applied: boolean; target?: number; userId?: string; reason?: string }> {
  if (!input.billingReason || !REFILL_BILLING_REASONS.has(input.billingReason)) return { applied: false, reason: `ignored billing_reason ${input.billingReason}` };
  const md = input.subscription.metadata ?? {};
  const plan = isBillingPlanId(md.plan) ? md.plan : null;
  const interval = isBillingInterval(md.interval) ? md.interval : null;
  const userId = md.user_id || null;
  const organizationId = md.organization_id || null;
  if (!plan || !userId || !organizationId) {
    serverLogger.error(`invoice ${input.invoiceId}: subscription ${input.subscription.id} is missing plan/user_id/organization_id metadata — no credits granted`);
    return { applied: false, reason: 'missing metadata' };
  }

  const isTrial = input.subscription.status === 'trialing' && input.amountPaid === 0;
  const target = isTrial ? TRIAL_CREDITS : PLAN_MONTHLY_CREDITS[plan];
  const reset = await resetCreditsTo(userId, target, isTrial ? 'plan_trial_credits' : 'plan_invoice_refill', `plan_refill:stripe_invoice:${input.invoiceId}`);
  if (reset.reused) return { applied: false, reason: 'invoice already applied' };

  // Yearly: the next 11 monthly refills come from the scheduler, anchored on this period.
  let nextRefillAt: string | null = null;
  if (!isTrial && interval === 'yearly' && input.subscription.currentPeriodEnd) {
    const anchor = addMonths(input.subscription.currentPeriodEnd, -12);
    const k = Math.max(latestSlotIndex(anchor, now), 0);
    const next = addMonths(anchor, k + 1);
    nextRefillAt = Date.parse(next) < Date.parse(input.subscription.currentPeriodEnd) ? next : null;
  }
  await store().setSubscriptionRefill(organizationId, { creditsUserId: userId, nextRefillAt });
  serverLogger.log(`Plan credits: user ${userId} reset to ${target} (${plan}/${interval ?? '?'}${isTrial ? ', trial' : ''}) from invoice ${input.invoiceId}`);
  return { applied: true, target, userId };
}

/**
 * customer.subscription.deleted: the subscription is over — either at the end
 * of the paid period (normal cancellation) or immediately (refund + "cancel
 * now" in the Stripe dashboard). Either way, paid credits end now.
 */
export async function applyStripeSubscriptionEnded(subscription: { id: string; metadata: Record<string, string> | null | undefined }, now?: string): Promise<{ zeroed: boolean; userId: string | null }> {
  const row = await store().getSubscriptionByStripeId(subscription.id);
  const userId = row?.creditsUserId || subscription.metadata?.user_id || null;
  if (row) await store().setSubscriptionRefill(row.organizationId, { nextRefillAt: null });
  if (!userId) {
    serverLogger.error(`subscription ${subscription.id} ended but no credits user is known — nothing to zero`);
    return { zeroed: false, userId: null };
  }
  const zeroed = await zeroIfNoOtherPlan(userId, 'plan_ended', `plan_end:stripe_sub:${subscription.id}`, { stripeSubscriptionId: subscription.id }, now);
  return { zeroed, userId };
}

async function processDueSubscription(s: StripeSubscriptionRow, now: string): Promise<'refilled' | 'stopped' | 'skipped'> {
  const stop = async () => {
    await store().setSubscriptionRefill(s.organizationId, { nextRefillAt: null });
    return 'stopped' as const;
  };
  if (!s.plan || !s.creditsUserId || !s.currentPeriodEnd || !s.stripeSubscriptionId) return stop();
  if (!PAID_STRIPE_STATUSES.has(s.status) || s.status === 'trialing') return stop();
  if (Date.parse(s.currentPeriodEnd) <= Date.parse(now)) return stop(); // the renewal invoice takes over

  const anchor = addMonths(s.currentPeriodEnd, -12);
  const k = latestSlotIndex(anchor, now);
  if (k >= 1) {
    await resetCreditsTo(s.creditsUserId, PLAN_MONTHLY_CREDITS[s.plan], 'plan_monthly_refill', `plan_refill:stripe_sub:${s.stripeSubscriptionId}:${s.currentPeriodEnd}:${k}`);
  }
  const next = addMonths(anchor, Math.max(k, 0) + 1);
  await store().setSubscriptionRefill(s.organizationId, { nextRefillAt: Date.parse(next) < Date.parse(s.currentPeriodEnd) ? next : null });
  return k >= 1 ? 'refilled' : 'skipped';
}

// --- Plans granted by hand (admin panel; Kiwify later) ---------------------------

async function activateGrant(g: PlanGrant, userId: string, now: string): Promise<PlanGrant> {
  const startsAt = now;
  const endsAt = addMonths(startsAt, g.months);
  const activated = await store().updateGrant(g.id, { userId, status: 'active', startsAt, endsAt, nextRefillAt: addMonths(startsAt, 1) });
  await resetCreditsTo(userId, PLAN_MONTHLY_CREDITS[g.plan], 'plan_activated', `plan_refill:grant:${g.id}:0`);
  serverLogger.log(`Plan grant ${g.id}: ${g.plan} for ${g.months} months activated for user ${userId} (until ${endsAt})`);
  return activated;
}

export interface CreateGrantInput {
  email: string;
  plan: BillingPlanId;
  months: number;
  source: GrantSource;
  externalRef?: string | null;
  notes?: string | null;
  createdBy?: string | null;
}

/**
 * Grants a plan to an e-mail. If an account with that e-mail exists the plan
 * starts now; otherwise it waits ('pending') and starts when that e-mail signs
 * up and confirms it. The same externalRef (e.g. a Kiwify order) never creates
 * a second grant.
 */
export async function createPlanGrant(input: CreateGrantInput, now = new Date().toISOString()): Promise<{ grant: PlanGrant; created: boolean; activatedNow: boolean }> {
  const email = normalizeEmail(input.email);
  if (!email || !email.includes('@')) throw new Error('invalid_email');
  if (!Number.isInteger(input.months) || input.months < 1 || input.months > 36) throw new Error('invalid_months');

  const { grant, created } = await store().insertGrant({
    email,
    userId: null,
    plan: input.plan,
    months: input.months,
    source: input.source,
    status: 'pending',
    startsAt: null,
    endsAt: null,
    nextRefillAt: null,
    externalRef: input.externalRef ?? null,
    notes: input.notes ?? null,
    createdBy: input.createdBy ?? null,
    endedAt: null,
  });
  if (!created || grant.status !== 'pending') return { grant, created, activatedNow: false };

  const userId = await store().findUserIdByEmail(email);
  if (!userId) return { grant, created, activatedNow: false };
  return { grant: await activateGrant(grant, userId, now), created, activatedNow: true };
}

/** Called for a signed-in user: activates any plan that was waiting for their (confirmed) e-mail. */
export async function claimPendingGrants(user: { id: string; email: string | null; emailConfirmed: boolean }, now = new Date().toISOString()): Promise<PlanGrant[]> {
  if (!user.email || !user.emailConfirmed) return [];
  const pending = await store().pendingGrantsForEmail(normalizeEmail(user.email));
  const out: PlanGrant[] = [];
  for (const g of pending) out.push(await activateGrant(g, user.id, now));
  return out;
}

/** Ends a granted plan now (cancel or refund): access is cut and the credits go to 0. */
export async function endPlanGrant(grantId: string, status: 'canceled' | 'refunded', now = new Date().toISOString()): Promise<PlanGrant> {
  const g = await store().getGrant(grantId);
  if (!g) throw new Error('grant_not_found');
  if (g.status !== 'active' && g.status !== 'pending') return g;
  const ended = await store().updateGrant(g.id, { status, endedAt: now, nextRefillAt: null });
  if (g.userId && g.status === 'active') {
    await zeroIfNoOtherPlan(g.userId, status === 'refunded' ? 'plan_refunded' : 'plan_canceled', `plan_end:grant:${g.id}`, { grantId: g.id }, now);
  }
  return ended;
}

async function processDueGrant(g: PlanGrant, now: string): Promise<'refilled' | 'expired' | 'skipped'> {
  if (g.status !== 'active' || !g.userId || !g.startsAt || !g.endsAt) return 'skipped';
  if (Date.parse(g.endsAt) <= Date.parse(now)) {
    await store().updateGrant(g.id, { status: 'expired', endedAt: now, nextRefillAt: null });
    const zeroed = await zeroIfNoOtherPlan(g.userId, 'plan_expired', `plan_end:grant:${g.id}`, { grantId: g.id }, now);
    serverLogger.log(`Plan grant ${g.id} expired${zeroed ? ` — user ${g.userId} back to the free account` : ''}`);
    return 'expired';
  }
  if (!g.nextRefillAt || Date.parse(g.nextRefillAt) > Date.parse(now)) return 'skipped';
  const k = latestSlotIndex(g.startsAt, now);
  await resetCreditsTo(g.userId, PLAN_MONTHLY_CREDITS[g.plan], 'plan_monthly_refill', `plan_refill:grant:${g.id}:${k}`);
  await store().updateGrant(g.id, { nextRefillAt: addMonths(g.startsAt, k + 1) });
  return 'refilled';
}

// --- Scheduler ------------------------------------------------------------------

export interface RefillSummary {
  refilled: number;
  expired: number;
  stopped: number;
  failed: number;
}

/** One pass: monthly refills of yearly plans + expiry of granted plans. Safe to run any number of times. */
export async function runDuePlanRefills(now = new Date().toISOString()): Promise<RefillSummary> {
  const summary: RefillSummary = { refilled: 0, expired: 0, stopped: 0, failed: 0 };
  for (const g of await store().dueGrants(now)) {
    try {
      const r = await processDueGrant(g, now);
      if (r === 'refilled') summary.refilled++;
      if (r === 'expired') summary.expired++;
    } catch (err) {
      summary.failed++;
      serverLogger.error(`Plan grant ${g.id} refill failed; next pass retries`, err instanceof Error ? err.message : String(err));
    }
  }
  for (const s of await store().dueSubscriptionRefills(now)) {
    try {
      const r = await processDueSubscription(s, now);
      if (r === 'refilled') summary.refilled++;
      if (r === 'stopped') summary.stopped++;
    } catch (err) {
      summary.failed++;
      serverLogger.error(`Subscription ${s.stripeSubscriptionId} refill failed; next pass retries`, err instanceof Error ? err.message : String(err));
    }
  }
  return summary;
}

/** Refills/expiry due for ONE user, plus claiming plans waiting for their e-mail — run when they open the app, so a sleeping server never delays their credits. */
export async function syncPlanForUser(user: { id: string; email: string | null; emailConfirmed: boolean }, now = new Date().toISOString()): Promise<void> {
  await claimPendingGrants(user, now);
  for (const g of await store().activeGrantsForUser(user.id)) {
    const due = (g.nextRefillAt && Date.parse(g.nextRefillAt) <= Date.parse(now)) || (g.endsAt && Date.parse(g.endsAt) <= Date.parse(now));
    if (due) await processDueGrant(g, now);
  }
  for (const s of await store().subscriptionsForUser(user.id)) {
    if (s.creditsUserId === user.id && s.nextRefillAt && Date.parse(s.nextRefillAt) <= Date.parse(now)) await processDueSubscription(s, now);
  }
}

let timer: NodeJS.Timeout | null = null;
export function startPlanRefillScheduler(intervalMs = 10 * 60 * 1000): void {
  if (timer) return;
  const run = async () => {
    try {
      const s = await runDuePlanRefills();
      if (s.refilled || s.expired || s.failed) serverLogger.log(`Plan refills: ${s.refilled} refilled, ${s.expired} expired, ${s.stopped} stopped, ${s.failed} failed`);
    } catch (err) {
      serverLogger.error('Plan refill pass failed', err instanceof Error ? err.message : String(err));
    }
  };
  setTimeout(() => void run(), 30_000).unref();
  timer = setInterval(() => void run(), intervalMs);
  timer.unref();
}

// --- Supabase store ---------------------------------------------------------------

type GrantDbRow = {
  id: string; email: string; user_id: string | null; plan: BillingPlanId; months: number; source: GrantSource; status: GrantStatus;
  starts_at: string | null; ends_at: string | null; next_refill_at: string | null; external_ref: string | null; notes: string | null;
  created_by: string | null; ended_at: string | null; created_at: string;
};

const GRANT_COLUMNS = 'id, email, user_id, plan, months, source, status, starts_at, ends_at, next_refill_at, external_ref, notes, created_by, ended_at, created_at';
const SUB_COLUMNS = 'organization_id, stripe_subscription_id, plan, billing_interval, status, current_period_end, credits_user_id, next_refill_at';

function grantFromDb(r: GrantDbRow): PlanGrant {
  return {
    id: r.id, email: r.email, userId: r.user_id, plan: r.plan, months: r.months, source: r.source, status: r.status,
    startsAt: r.starts_at, endsAt: r.ends_at, nextRefillAt: r.next_refill_at, externalRef: r.external_ref, notes: r.notes,
    createdBy: r.created_by, endedAt: r.ended_at, createdAt: r.created_at,
  };
}

function grantToDb(g: Partial<PlanGrant>): Record<string, unknown> {
  const map: Record<string, string> = {
    email: 'email', userId: 'user_id', plan: 'plan', months: 'months', source: 'source', status: 'status', startsAt: 'starts_at',
    endsAt: 'ends_at', nextRefillAt: 'next_refill_at', externalRef: 'external_ref', notes: 'notes', createdBy: 'created_by', endedAt: 'ended_at',
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(g)) if (map[k] && v !== undefined) out[map[k]] = v;
  return out;
}

function subFromDb(r: Record<string, unknown>): StripeSubscriptionRow {
  return {
    organizationId: r.organization_id as string,
    stripeSubscriptionId: (r.stripe_subscription_id as string | null) ?? null,
    plan: isBillingPlanId(r.plan) ? r.plan : null,
    interval: isBillingInterval(r.billing_interval) ? r.billing_interval : null,
    status: r.status as string,
    currentPeriodEnd: (r.current_period_end as string | null) ?? null,
    creditsUserId: (r.credits_user_id as string | null) ?? null,
    nextRefillAt: (r.next_refill_at as string | null) ?? null,
  };
}

function check<T>(res: { data: T; error: { message: string; code?: string } | null }, what: string): T {
  if (res.error) throw new Error(`${what}: ${res.error.code ?? ''} ${res.error.message}`.trim());
  return res.data;
}

const supabasePlanStore: PlanStore = {
  async findUserIdByEmail(email) {
    const { data, error } = await getSupabaseAdmin().rpc('find_user_id_by_email', { p_email: email });
    if (error) throw new Error(`find_user_id_by_email: ${error.message}`);
    return (data as string | null) ?? null;
  },
  async insertGrant(g) {
    const db = getSupabaseAdmin();
    if (g.externalRef) {
      const existing = check(await db.from('plan_grants').select(GRANT_COLUMNS).eq('source', g.source).eq('external_ref', g.externalRef).maybeSingle(), 'read plan_grants');
      if (existing) return { grant: grantFromDb(existing as GrantDbRow), created: false };
    }
    const row = check(await db.from('plan_grants').insert(grantToDb(g)).select(GRANT_COLUMNS).single(), 'insert plan_grants');
    return { grant: grantFromDb(row as GrantDbRow), created: true };
  },
  async updateGrant(id, patch) {
    const row = check(await getSupabaseAdmin().from('plan_grants').update(grantToDb(patch)).eq('id', id).select(GRANT_COLUMNS).single(), 'update plan_grants');
    return grantFromDb(row as GrantDbRow);
  },
  async getGrant(id) {
    const row = check(await getSupabaseAdmin().from('plan_grants').select(GRANT_COLUMNS).eq('id', id).maybeSingle(), 'read plan_grants');
    return row ? grantFromDb(row as GrantDbRow) : null;
  },
  async pendingGrantsForEmail(email) {
    const rows = check(await getSupabaseAdmin().from('plan_grants').select(GRANT_COLUMNS).eq('email', email).eq('status', 'pending').order('created_at'), 'read plan_grants');
    return (rows ?? []).map((r) => grantFromDb(r as GrantDbRow));
  },
  async activeGrantsForUser(userId) {
    const rows = check(await getSupabaseAdmin().from('plan_grants').select(GRANT_COLUMNS).eq('user_id', userId).eq('status', 'active'), 'read plan_grants');
    return (rows ?? []).map((r) => grantFromDb(r as GrantDbRow));
  },
  async dueGrants(nowIso) {
    const rows = check(
      await getSupabaseAdmin().from('plan_grants').select(GRANT_COLUMNS).eq('status', 'active').or(`next_refill_at.lte.${nowIso},ends_at.lte.${nowIso}`).limit(500),
      'read due plan_grants'
    );
    return (rows ?? []).map((r) => grantFromDb(r as GrantDbRow));
  },
  async listGrants(limit) {
    const rows = check(await getSupabaseAdmin().from('plan_grants').select(GRANT_COLUMNS).order('created_at', { ascending: false }).limit(limit), 'list plan_grants');
    return (rows ?? []).map((r) => grantFromDb(r as GrantDbRow));
  },
  async subscriptionsForUser(userId) {
    const db = getSupabaseAdmin();
    const members = check(await db.from('organization_members').select('organization_id').eq('user_id', userId), 'read organization_members');
    const orgIds = (members ?? []).map((m) => (m as { organization_id: string }).organization_id);
    if (orgIds.length === 0) return [];
    const rows = check(await db.from('organization_subscriptions').select(SUB_COLUMNS).in('organization_id', orgIds), 'read organization_subscriptions');
    return (rows ?? []).map((r) => subFromDb(r as Record<string, unknown>));
  },
  async getSubscriptionByStripeId(subscriptionId) {
    const row = check(await getSupabaseAdmin().from('organization_subscriptions').select(SUB_COLUMNS).eq('stripe_subscription_id', subscriptionId).maybeSingle(), 'read organization_subscriptions');
    return row ? subFromDb(row as Record<string, unknown>) : null;
  },
  async setSubscriptionRefill(organizationId, patch) {
    const update: Record<string, unknown> = { next_refill_at: patch.nextRefillAt };
    if (patch.creditsUserId !== undefined) update.credits_user_id = patch.creditsUserId;
    check(await getSupabaseAdmin().from('organization_subscriptions').update(update).eq('organization_id', organizationId), 'update organization_subscriptions');
  },
  async dueSubscriptionRefills(nowIso) {
    const rows = check(await getSupabaseAdmin().from('organization_subscriptions').select(SUB_COLUMNS).lte('next_refill_at', nowIso).limit(500), 'read due organization_subscriptions');
    return (rows ?? []).map((r) => subFromDb(r as Record<string, unknown>));
  },
};
