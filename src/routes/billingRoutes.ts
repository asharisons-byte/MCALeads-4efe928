/**
 * Billing API routes (Sprint 3, MCA-027):
 *   GET  /api/billing/plans         purchasable catalogue (auth)
 *   GET  /api/billing/subscription  effective plan/state (auth)
 *   GET  /api/usage                 current-period usage vs plan caps
 *                                   (auth; also /api/billing/usage)
 *   POST /api/billing/checkout      Stripe Checkout session, or local
 *                                   card-free trial for the trial plan
 *                                   without a configured Stripe price
 *                                   (billing.manage permission)
 *   POST /api/billing/portal        Stripe customer portal session
 *                                   (billing.manage permission)
 *   POST /api/billing/webhook       Stripe webhooks (signature-verified,
 *                                   idempotent; no user auth)
 *
 * Fail closed: unconfigured Stripe, a blocked live key, an invalid
 * BILLING_PLANS_JSON, a plan without a price id, or missing return
 * URLs all return 503 with a stable code instead of guessing.
 * No card data touches this app; checkout/portal are Stripe-hosted.
 */
import express, { Response } from 'express';
import crypto from 'node:crypto';
import { requireActiveUser, requirePermission, AuthRequest } from '../middleware/auth.js';
import { runWithServiceContext } from '../db/rls.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { auditActorFromRequest, recordAudit } from '../server/auditLog.js';
import {
  loadPlanCatalogue,
  resolveStripePriceId,
  stripePriceEnvVar,
  type PlanDefinition,
} from '../server/planCatalogue.js';
import {
  createCheckoutSession,
  createPortalSession,
  getStripeConfig,
  verifyStripeSignature,
} from '../server/stripeClient.js';
import { applyStripeEvent, startLocalTrial } from '../server/billingService.js';
import { getEffectivePlan, type EffectivePlan } from '../server/planGate.js';
import { getUsageSummary } from '../server/usageMetering.js';

export interface BillingRouteDeps {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

const billingAdmins = requirePermission('billing.manage');

function billingUrls(env: NodeJS.ProcessEnv) {
  const base = env.APP_BASE_URL?.trim().replace(/\/$/, '');
  return {
    successUrl:
      env.BILLING_SUCCESS_URL?.trim() ||
      (base ? `${base}/billing/success?session_id={CHECKOUT_SESSION_ID}` : null),
    cancelUrl: env.BILLING_CANCEL_URL?.trim() || (base ? `${base}/billing/cancelled` : null),
    portalReturnUrl:
      env.BILLING_PORTAL_RETURN_URL?.trim() || (base ? `${base}/billing` : null),
  };
}

function publicPlan(plan: PlanDefinition, env: NodeJS.ProcessEnv) {
  const priceId = resolveStripePriceId(plan, env);
  return {
    id: plan.id,
    name: plan.name,
    description: plan.description,
    testOnly: plan.testOnly,
    trialDays: plan.trialDays,
    seats: plan.seats,
    usageCaps: plan.usageCaps,
    features: plan.features,
    displayPrice: plan.displayPrice,
    // Price ids themselves are not exposed; only whether checkout can run.
    checkoutAvailable: Boolean(priceId) || plan.id === 'trial',
    priceConfigured: Boolean(priceId),
  };
}

function subscriptionView(effective: EffectivePlan) {
  const sub = effective.subscription;
  return {
    planId: effective.planId,
    planName: effective.plan?.name ?? null,
    status: effective.trialExpired ? 'trial_expired' : effective.status,
    source: effective.source,
    grandfathered: effective.source === 'grandfathered_legacy',
    features: effective.plan?.features ?? [],
    seats: effective.plan?.seats ?? null,
    usageCaps: effective.plan?.usageCaps ?? null,
    trialEnd: sub?.trialEnd?.toISOString() ?? null,
    currentPeriodEnd: sub?.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: sub?.cancelAtPeriodEnd ?? false,
    hasStripeCustomer: Boolean(sub?.stripeCustomerId),
    dunning:
      effective.status === 'past_due' || effective.dunning.attempts > 0
        ? {
            pastDueSince: effective.dunning.pastDueSince?.toISOString() ?? null,
            graceEndsAt: effective.dunning.graceEndsAt?.toISOString() ?? null,
            inGrace: effective.dunning.inGrace,
            attempts: effective.dunning.attempts,
            lastPaymentError: effective.dunning.lastPaymentError,
          }
        : null,
    billingStoreAvailable: !effective.storeUnavailable,
  };
}

export function createBillingRouter(deps: BillingRouteDeps = {}) {
  const router = express.Router();
  const env = () => deps.env || process.env;

  router.get('/billing/plans', requireActiveUser, async (_req: AuthRequest, res: Response) => {
    const catalogue = loadPlanCatalogue(env());
    if (catalogue.error) {
      return res.status(503).json({ error: catalogue.error, code: 'BILLING_CATALOGUE_INVALID' });
    }
    const stripe = getStripeConfig(env());
    return res.json({
      success: true,
      catalogueSource: catalogue.source,
      stripeMode: stripe.mode,
      plans: catalogue.plans
        .filter((p) => p.purchasable)
        .map((p) => publicPlan(p, env())),
    });
  });

  router.get('/billing/subscription', requireActiveUser, async (req: AuthRequest, res: Response) => {
    const effective = await getEffectivePlan(req.dbUser!.organizationId, { env: env() });
    return res.json({
      success: true,
      stripeMode: getStripeConfig(env()).mode,
      subscription: subscriptionView(effective),
    });
  });

  // MCA-028: current UTC-calendar-month usage vs plan caps, per metric
  // (used/cap/remaining/percent + 80%/100% threshold flags and recorded
  // alerts). Org-scoped to the caller; grandfathered legacy orgs read
  // as unlimited. storeAvailable=false is the honest pre-migration
  // state — zeros then are placeholders, not measured usage.
  router.get(['/usage', '/billing/usage'], requireActiveUser, async (req: AuthRequest, res: Response) => {
    const usage = await getUsageSummary(req.dbUser!.organizationId, { env: env() });
    return res.json({ success: true, usage });
  });

  router.post(
    '/billing/checkout',
    requireActiveUser,
    billingAdmins,
    async (req: AuthRequest, res: Response) => {
      const dbUser = req.dbUser!;
      const planId = String((req.body || {}).planId || '').trim().toLowerCase();
      const catalogue = loadPlanCatalogue(env());
      if (catalogue.error) {
        return res.status(503).json({ error: catalogue.error, code: 'BILLING_CATALOGUE_INVALID' });
      }
      const plan = catalogue.plans.find((p) => p.id === planId && p.purchasable);
      if (!plan) {
        return res.status(400).json({ error: `Unknown or non-purchasable plan: ${planId || '(missing)'}`, code: 'PLAN_NOT_FOUND' });
      }

      const priceId = resolveStripePriceId(plan, env());

      // Card-free local trial: only the trial plan, only when no
      // Stripe price is configured for it. One per org, ever.
      if (plan.id === 'trial' && !priceId) {
        try {
          const sub = await startLocalTrial({ organizationId: dbUser.organizationId, plan });
          await recordAudit(getAuditStore(), {
            organizationId: dbUser.organizationId,
            ...auditActorFromRequest(req),
            action: 'billing.trial_started',
            resourceType: 'subscription',
            resourceId: String(dbUser.organizationId),
            newData: { planId: plan.id, trialEnd: sub.trialEnd?.toISOString() },
          });
          const effective = await getEffectivePlan(dbUser.organizationId, { env: env() });
          return res.status(201).json({
            success: true,
            mode: 'local_trial',
            subscription: subscriptionView(effective),
          });
        } catch (err: any) {
          return res
            .status(err?.httpStatus || 500)
            .json({ error: err?.message || 'Could not start trial', code: err?.code || 'TRIAL_FAILED' });
        }
      }

      const stripe = getStripeConfig(env());
      if (!stripe.secretKey) {
        return res.status(503).json({
          error: stripe.blockedReason || 'Stripe is not configured',
          code: stripe.mode === 'blocked-live-key' ? 'STRIPE_LIVE_KEY_BLOCKED' : 'STRIPE_NOT_CONFIGURED',
        });
      }
      if (!priceId) {
        return res.status(503).json({
          error: `No Stripe price configured for plan "${plan.id}"; set ${stripePriceEnvVar(plan.id)}`,
          code: 'STRIPE_PRICE_NOT_CONFIGURED',
        });
      }
      const urls = billingUrls(env());
      if (!urls.successUrl || !urls.cancelUrl) {
        return res.status(503).json({
          error: 'Billing return URLs are not configured; set BILLING_SUCCESS_URL/BILLING_CANCEL_URL or APP_BASE_URL',
          code: 'BILLING_URLS_NOT_CONFIGURED',
        });
      }

      const effective = await getEffectivePlan(dbUser.organizationId, { env: env() });
      // A live Stripe subscription already exists: plan changes go
      // through the customer portal, never a second checkout (which
      // would create a duplicate subscription). Local-trial orgs have
      // no Stripe subscription and may check out to upgrade.
      if (
        effective.subscription?.stripeSubscriptionId &&
        ['active', 'trialing', 'past_due'].includes(effective.status)
      ) {
        return res.status(409).json({
          error: 'Organisation already has a Stripe subscription; use the customer portal to change plan or payment details',
          code: 'SUBSCRIPTION_EXISTS_USE_PORTAL',
        });
      }
      try {
        const session = await createCheckoutSession(
          stripe,
          {
            organizationId: dbUser.organizationId,
            planId: plan.id,
            priceId,
            customerId: effective.subscription?.stripeCustomerId || null,
            customerEmail: dbUser.email,
            successUrl: urls.successUrl,
            cancelUrl: urls.cancelUrl,
            trialDays: plan.trialDays,
            idempotencyKey:
              String((req.body || {}).idempotencyKey || '').trim() ||
              `checkout-${dbUser.organizationId}-${plan.id}-${crypto.randomUUID()}`,
          },
          { fetchImpl: deps.fetchImpl }
        );
        await recordAudit(getAuditStore(), {
          organizationId: dbUser.organizationId,
          ...auditActorFromRequest(req),
          action: 'billing.checkout_created',
          resourceType: 'checkout_session',
          resourceId: session.id,
          newData: { planId: plan.id, stripeMode: stripe.mode },
        });
        return res.json({ success: true, mode: 'stripe_checkout', url: session.url, sessionId: session.id });
      } catch (err: any) {
        console.error('[billing] checkout session failed:', err?.message);
        return res.status(502).json({
          error: 'Could not create Stripe checkout session',
          code: 'STRIPE_CHECKOUT_FAILED',
        });
      }
    }
  );

  router.post(
    '/billing/portal',
    requireActiveUser,
    billingAdmins,
    async (req: AuthRequest, res: Response) => {
      const dbUser = req.dbUser!;
      const stripe = getStripeConfig(env());
      if (!stripe.secretKey) {
        return res.status(503).json({
          error: stripe.blockedReason || 'Stripe is not configured',
          code: stripe.mode === 'blocked-live-key' ? 'STRIPE_LIVE_KEY_BLOCKED' : 'STRIPE_NOT_CONFIGURED',
        });
      }
      const effective = await getEffectivePlan(dbUser.organizationId, { env: env() });
      const customerId = effective.subscription?.stripeCustomerId;
      if (!customerId) {
        return res.status(409).json({
          error: 'No Stripe customer for this organisation yet; complete checkout first',
          code: 'NO_STRIPE_CUSTOMER',
        });
      }
      const urls = billingUrls(env());
      if (!urls.portalReturnUrl) {
        return res.status(503).json({
          error: 'Billing return URL is not configured; set BILLING_PORTAL_RETURN_URL or APP_BASE_URL',
          code: 'BILLING_URLS_NOT_CONFIGURED',
        });
      }
      try {
        const session = await createPortalSession(
          stripe,
          { customerId, returnUrl: urls.portalReturnUrl },
          { fetchImpl: deps.fetchImpl }
        );
        await recordAudit(getAuditStore(), {
          organizationId: dbUser.organizationId,
          ...auditActorFromRequest(req),
          action: 'billing.portal_created',
          resourceType: 'portal_session',
          resourceId: session.id,
        });
        return res.json({ success: true, url: session.url });
      } catch (err: any) {
        console.error('[billing] portal session failed:', err?.message);
        return res.status(502).json({
          error: 'Could not create Stripe customer portal session',
          code: 'STRIPE_PORTAL_FAILED',
        });
      }
    }
  );

  // Stripe webhook: signature over the RAW body (captured by the
  // express.json verify hook in server.ts as req.rawBody).
  router.post('/billing/webhook', async (req: any, res: Response) => {
    const stripe = getStripeConfig(env());
    if (!stripe.webhookSecret) {
      return res.status(503).json({
        error: 'STRIPE_WEBHOOK_SECRET is not configured',
        code: 'STRIPE_WEBHOOK_NOT_CONFIGURED',
      });
    }
    const rawBody: Buffer | string | undefined =
      req.rawBody ?? (Buffer.isBuffer(req.body) || typeof req.body === 'string' ? req.body : undefined);
    if (rawBody === undefined) {
      return res.status(400).json({
        error: 'Raw request body unavailable; cannot verify Stripe signature',
        code: 'STRIPE_SIGNATURE_UNVERIFIABLE',
      });
    }
    const verification = verifyStripeSignature({
      rawBody,
      signatureHeader: req.headers['stripe-signature'],
      webhookSecret: stripe.webhookSecret,
    });
    if (!verification.valid) {
      console.warn('[billing] webhook signature rejected:', verification.reason);
      return res.status(400).json({ error: verification.reason, code: 'STRIPE_SIGNATURE_INVALID' });
    }
    let event: any;
    try {
      event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody);
    } catch {
      return res.status(400).json({ error: 'Webhook payload is not valid JSON', code: 'STRIPE_BAD_PAYLOAD' });
    }
    if (!event?.id || !event?.type) {
      return res.status(400).json({ error: 'Webhook payload missing id/type', code: 'STRIPE_BAD_PAYLOAD' });
    }
    try {
      const result = await runWithServiceContext(() =>
        applyStripeEvent(event, { env: env(), fetchImpl: deps.fetchImpl })
      );
      return res.json({
        received: true,
        outcome: result.outcome,
        duplicate: result.outcome === 'duplicate',
        reason: result.reason,
      });
    } catch (err: any) {
      // 500 -> Stripe redelivers the same event id; the ledger row is
      // marked failed and re-claimed on redelivery.
      console.error('[billing] webhook processing failed:', err?.message);
      return res.status(500).json({ error: 'Webhook processing failed', code: 'STRIPE_WEBHOOK_FAILED' });
    }
  });

  return router;
}
