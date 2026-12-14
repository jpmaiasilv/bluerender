import { Response, Router } from 'express';
import { AppError } from '../lib/errors';
import { serverLogger } from '../lib/logger';
import { AuthenticatedRequest, requireAuth } from '../middleware/requireAuth';
import { getWalletBalance, grantCredits } from '../services/creditWallet';
import { isProduction } from '../config/runtimeEnvironment';
import { getEffectivePlan, syncPlanForUser } from '../services/planCredits';
import { PLAN_MONTHLY_CREDITS } from '../config/billingPlans';

/**
 * Applies anything due for this user before answering (a plan waiting for their
 * e-mail, a monthly refill, a plan that ended) — so a sleeping server or a
 * missed scheduler pass never shows them a stale balance. Never blocks the
 * response: a failure is logged and the scheduler retries.
 */
async function syncPlanQuietly(req: AuthenticatedRequest): Promise<void> {
  try {
    await syncPlanForUser(req.user!);
  } catch (err) {
    serverLogger.error('Plan sync failed (scheduler will retry)', err instanceof Error ? err.message : String(err));
  }
}

export const walletRouter = Router();

const DEV_TEST_CREDITS = 100;

function sendWalletError(res: Response, err: unknown): void {
  if (err instanceof AppError) {
    res.status(err.httpStatus).json({ error: { code: err.code, message: err.message } });
    return;
  }
  serverLogger.error('Unexpected wallet error', err instanceof Error ? err.message : String(err));
  res.status(500).json({ error: { code: 'UNKNOWN_ERROR', message: 'An unexpected error occurred.' } });
}

/** The signed-in user's OWN spendable balance — the user id comes from the verified token, never from the request. */
walletRouter.get('/wallet', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    await syncPlanQuietly(req);
    res.json({ balance: await getWalletBalance(req.user!.id) });
  } catch (err) {
    sendWalletError(res, err);
  }
});

/** The signed-in user's current paid plan (null = free account). Source of truth for paid-only features. */
walletRouter.get('/plan', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    await syncPlanQuietly(req);
    const plan = await getEffectivePlan(req.user!.id);
    res.json({
      plan: plan
        ? { id: plan.plan, source: plan.source, status: plan.status, accessUntil: plan.accessUntil, monthlyCredits: PLAN_MONTHLY_CREDITS[plan.plan] }
        : null,
    });
  } catch (err) {
    serverLogger.error('Could not read plan', err instanceof Error ? err.message : String(err));
    res.status(503).json({ error: { code: 'PLAN_UNAVAILABLE', message: 'Could not read your plan right now.' } });
  }
});

// DEV-ONLY: grants free test credits to the caller's own wallet (recorded in the ledger). Does not exist in production.
walletRouter.post('/wallet/test-credits', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  if (isProduction()) {
    res.status(404).json({ error: { code: 'UNKNOWN_ERROR', message: 'Not found.' } });
    return;
  }
  try {
    const userId = req.user!.id;
    await getWalletBalance(userId);
    res.json({ balance: await grantCredits(userId, DEV_TEST_CREDITS, 'dev_test_credits', 'dev') });
  } catch (err) {
    sendWalletError(res, err);
  }
});
