import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  loadPlanCatalogue,
  getPlan,
  purchasablePlans,
  resolveStripePriceId,
  planIdForStripePriceId,
  LEGACY_PLAN,
} from '../src/server/planCatalogue.js';
import {
  getStripeConfig,
  verifyStripeSignature,
  createCheckoutSession,
  encodeStripeForm,
} from '../src/server/stripeClient.js';
import { applyStripeEvent, startLocalTrial } from '../src/server/billingService.js';
import {
  getEffectivePlan,
  evaluatePlanGate,
  checkSeatAvailability,
} from '../src/server/planGate.js';
import {
  __resetMemoryBillingForTest,
  __seedMemorySubscriptionForTest,
  getSubscriptionByOrg,
  listBillingEvents,
} from '../src/db/billingRepository.js';
import { __resetMemoryAuditForTest, getAuditStore } from '../src/db/sprint2Repository.js';

function signStripe(rawBody: string, secret: string, timestampSec: number): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

function subscriptionEvent(
  id: string,
  type: string,
  orgId: number,
  overrides: Record<string, unknown> = {},
  created = 1_800_000_000
) {
  return {
    id,
    type,
    created,
    data: {
      object: {
        id: 'sub_test_123',
        object: 'subscription',
        customer: 'cus_test_123',
        status: 'active',
        metadata: { organization_id: String(orgId), plan_id: 'pro' },
        items: { data: [{ price: { id: 'price_pro_test' }, current_period_start: created, current_period_end: created + 2592000 }] },
        current_period_start: created,
        current_period_end: created + 2592000,
        trial_start: null,
        trial_end: null,
        cancel_at_period_end: false,
        ...overrides,
      },
    },
  };
}

test('MCA-027 catalogue: labelled test defaults, legacy grandfather not purchasable, no invented prices', () => {
  const catalogue = loadPlanCatalogue({});
  assert.equal(catalogue.source, 'default-test');
  assert.equal(catalogue.error, null);
  const purchasable = purchasablePlans({});
  assert.deepEqual(purchasable.map((p) => p.id), ['trial', 'starter', 'pro', 'agency']);
  for (const plan of purchasable) {
    assert.equal(plan.testOnly, true, `${plan.id} must be labelled test`);
    assert.equal(plan.displayPrice, null, `${plan.id} must not invent a price`);
    assert.equal(plan.stripePriceId, null);
    assert.ok(plan.seats != null && plan.seats > 0);
    assert.ok('smsPerMonth' in plan.usageCaps && 'aiCallsPerMonth' in plan.usageCaps);
  }
  assert.equal(LEGACY_PLAN.purchasable, false);
  assert.equal(LEGACY_PLAN.seats, null);
  assert.equal(getPlan('legacy', {})?.id, 'legacy');
  assert.equal(getPlan('nope', {}), null);
});

test('MCA-027 catalogue: BILLING_PLANS_JSON override replaces defaults; invalid override errors', () => {
  const env = {
    BILLING_PLANS_JSON: JSON.stringify([
      {
        id: 'solo',
        name: 'Solo',
        seats: 1,
        trialDays: 7,
        usageCaps: { smsPerMonth: 100, aiCallsPerMonth: null, emailsPerMonth: 100, leads: 100 },
        features: ['core_crm', 'sms'],
        stripePriceId: 'price_from_json',
        displayPrice: 'operator-set',
      },
    ]),
    STRIPE_PRICE_SOLO: 'price_from_env',
  } as NodeJS.ProcessEnv;
  const catalogue = loadPlanCatalogue(env);
  assert.equal(catalogue.source, 'env');
  assert.deepEqual(purchasablePlans(env).map((p) => p.id), ['solo']);
  assert.equal(getPlan('legacy', env)?.id, 'legacy', 'legacy always retained');
  const solo = getPlan('solo', env)!;
  assert.equal(resolveStripePriceId(solo, env), 'price_from_env', 'env price wins over JSON');
  assert.equal(planIdForStripePriceId('price_from_env', env), 'solo');

  const invalid = loadPlanCatalogue({ BILLING_PLANS_JSON: '{not json' });
  assert.ok(invalid.error?.includes('Invalid BILLING_PLANS_JSON'));
  const reserved = loadPlanCatalogue({
    BILLING_PLANS_JSON: JSON.stringify([{ id: 'legacy', name: 'Sneaky' }]),
  });
  assert.ok(reserved.error?.includes('reserved'));
  const dup = loadPlanCatalogue({
    BILLING_PLANS_JSON: JSON.stringify([
      { id: 'a', name: 'A' },
      { id: 'a', name: 'A2' },
    ]),
  });
  assert.ok(dup.error?.includes('duplicate'));
});

test('MCA-027 stripe config: fail-closed unconfigured, live key blocked without opt-in', () => {
  assert.equal(getStripeConfig({}).mode, 'unconfigured');
  assert.equal(getStripeConfig({ STRIPE_SECRET_KEY: 'sk_test_abc' }).mode, 'test');
  const live = getStripeConfig({ STRIPE_SECRET_KEY: 'sk_live_abc' });
  assert.equal(live.mode, 'blocked-live-key');
  assert.equal(live.secretKey, null, 'blocked key must never be usable');
  assert.equal(
    getStripeConfig({ STRIPE_SECRET_KEY: 'sk_live_abc', BILLING_ALLOW_LIVE_STRIPE: 'true' }).mode,
    'live'
  );
  assert.equal(getStripeConfig({ STRIPE_SECRET_KEY: 'garbage' }).mode, 'unconfigured');
});

test('MCA-027 signature: valid passes; tampered, wrong secret, stale timestamp fail', () => {
  const secret = 'whsec_test_secret';
  const body = JSON.stringify({ id: 'evt_1', type: 'ping' });
  const now = 1_800_000_000;
  const header = signStripe(body, secret, now);
  assert.equal(
    verifyStripeSignature({ rawBody: body, signatureHeader: header, webhookSecret: secret, nowSeconds: now }).valid,
    true
  );
  assert.equal(
    verifyStripeSignature({ rawBody: body + ' ', signatureHeader: header, webhookSecret: secret, nowSeconds: now }).valid,
    false,
    'tampered body'
  );
  assert.equal(
    verifyStripeSignature({ rawBody: body, signatureHeader: header, webhookSecret: 'whsec_other', nowSeconds: now }).valid,
    false,
    'wrong secret'
  );
  assert.equal(
    verifyStripeSignature({ rawBody: body, signatureHeader: header, webhookSecret: secret, nowSeconds: now + 3600 }).valid,
    false,
    'stale timestamp (replay bound)'
  );
  assert.equal(
    verifyStripeSignature({ rawBody: body, signatureHeader: null, webhookSecret: secret, nowSeconds: now }).valid,
    false
  );
  assert.equal(
    verifyStripeSignature({ rawBody: body, signatureHeader: header, webhookSecret: null, nowSeconds: now }).valid,
    false,
    'unconfigured secret fails closed'
  );
  // Secret rotation: multiple v1 values, one valid.
  const rotated = `t=${now},v1=${'0'.repeat(64)},${header.split(',')[1]}`;
  assert.equal(
    verifyStripeSignature({ rawBody: body, signatureHeader: rotated, webhookSecret: secret, nowSeconds: now }).valid,
    true
  );
});

test('MCA-027 checkout session: form-encoded, metadata carries org+plan, idempotency header', async () => {
  let captured: any = null;
  const fetchImpl = async (url: string, init: any) => {
    captured = { url, init };
    return new Response(
      JSON.stringify({ id: 'cs_test_1', url: 'https://checkout.stripe.com/x', customer: 'cus_1', subscription: null }),
      { status: 200 }
    );
  };
  const config = getStripeConfig({ STRIPE_SECRET_KEY: 'sk_test_abc' });
  const session = await createCheckoutSession(
    config,
    {
      organizationId: 7,
      planId: 'pro',
      priceId: 'price_pro_test',
      customerEmail: 'admin@example.com',
      successUrl: 'https://app.example/billing/success',
      cancelUrl: 'https://app.example/billing/cancelled',
      trialDays: 14,
      idempotencyKey: 'checkout-7-pro-1',
    },
    { fetchImpl: fetchImpl as any }
  );
  assert.equal(session.url, 'https://checkout.stripe.com/x');
  assert.equal(captured.url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(captured.init.headers['Idempotency-Key'], 'checkout-7-pro-1');
  const body = decodeURIComponent(captured.init.body.replace(/\+/g, ' '));
  assert.match(body, /mode=subscription/);
  assert.match(body, /line_items\[0\]\[price\]=price_pro_test/);
  assert.match(body, /metadata\[organization_id\]=7/);
  assert.match(body, /subscription_data\[metadata\]\[plan_id\]=pro/);
  assert.match(body, /subscription_data\[trial_period_days\]=14/);
  assert.match(body, /client_reference_id=7/);
  assert.equal(encodeStripeForm({ a: { b: 1 }, c: [{ d: 2 }] }), 'a%5Bb%5D=1&c%5B0%5D%5Bd%5D=2');

  // Unconfigured: throws 503-coded error before any fetch.
  await assert.rejects(
    createCheckoutSession(
      getStripeConfig({}),
      {
        organizationId: 7,
        planId: 'pro',
        priceId: 'price_x',
        successUrl: 'https://x/s',
        cancelUrl: 'https://x/c',
      },
      { fetchImpl: fetchImpl as any }
    ),
    (err: any) => err.status === 503 && err.code === 'STRIPE_NOT_CONFIGURED'
  );
});

test('MCA-027 webhook lifecycle: trialing -> active -> past_due dunning -> recovered -> canceled; idempotent', async () => {
  __resetMemoryBillingForTest();
  __resetMemoryAuditForTest();
  const org = 42;
  const t0 = 1_800_000_000;

  // Trialing subscription created
  let result = await applyStripeEvent(
    subscriptionEvent('evt_trial', 'customer.subscription.created', org, {
      status: 'trialing',
      trial_start: t0,
      trial_end: t0 + 14 * 86400,
    }, t0),
    { env: {} }
  );
  assert.equal(result.outcome, 'processed');
  assert.equal(result.subscription?.status, 'trialing');
  assert.equal(result.subscription?.planId, 'pro');
  assert.ok(result.subscription?.trialEnd);

  // Duplicate delivery of the same event: acked, not re-applied
  result = await applyStripeEvent(
    subscriptionEvent('evt_trial', 'customer.subscription.created', org, { status: 'trialing' }, t0),
    { env: {} }
  );
  assert.equal(result.outcome, 'duplicate');
  assert.equal((await listBillingEvents(org)).length, 1);

  // Trial converts to active
  result = await applyStripeEvent(
    subscriptionEvent('evt_active', 'customer.subscription.updated', org, { status: 'active' }, t0 + 100),
    { env: {} }
  );
  assert.equal(result.subscription?.status, 'active');

  // Payment failure -> past_due + dunning state
  const failedInvoice = {
    id: 'evt_payfail_1',
    type: 'invoice.payment_failed',
    created: t0 + 200,
    data: {
      object: {
        id: 'in_1',
        object: 'invoice',
        customer: 'cus_test_123',
        subscription: 'sub_test_123',
        attempt_count: 1,
        parent: { subscription_details: { metadata: { organization_id: String(org), plan_id: 'pro' } } },
      },
    },
  };
  result = await applyStripeEvent(failedInvoice, { env: {}, now: new Date((t0 + 200) * 1000) });
  assert.equal(result.subscription?.status, 'past_due');
  assert.equal(result.subscription?.dunningAttempts, 1);
  assert.ok(result.subscription?.pastDueSince);
  const pastDueSince = result.subscription!.pastDueSince;

  // Redelivered payment_failed must not double-count dunning
  result = await applyStripeEvent(failedInvoice, { env: {} });
  assert.equal(result.outcome, 'duplicate');
  assert.equal((await getSubscriptionByOrg(org))?.dunningAttempts, 1);

  // Second failure increments, grace clock does not restart
  result = await applyStripeEvent(
    { ...failedInvoice, id: 'evt_payfail_2', created: t0 + 300, data: { object: { ...failedInvoice.data.object, attempt_count: 2 } } },
    { env: {}, now: new Date((t0 + 300) * 1000) }
  );
  assert.equal(result.subscription?.dunningAttempts, 2);
  assert.equal(result.subscription?.pastDueSince?.getTime(), pastDueSince?.getTime());

  // Payment succeeds -> active, dunning cleared
  result = await applyStripeEvent(
    {
      id: 'evt_payok',
      type: 'invoice.payment_succeeded',
      created: t0 + 400,
      data: { object: { id: 'in_1', object: 'invoice', customer: 'cus_test_123', subscription: 'sub_test_123' } },
    },
    { env: {} }
  );
  assert.equal(result.subscription?.status, 'active');
  assert.equal(result.subscription?.dunningAttempts, 0);
  assert.equal(result.subscription?.pastDueSince, null);

  // Out-of-order older event is ignored, state does not regress
  result = await applyStripeEvent(
    subscriptionEvent('evt_old', 'customer.subscription.updated', org, { status: 'past_due' }, t0 + 50),
    { env: {} }
  );
  assert.equal(result.outcome, 'ignored');
  assert.equal(result.reason, 'out_of_order');
  assert.equal((await getSubscriptionByOrg(org))?.status, 'active');

  // Deletion -> canceled
  result = await applyStripeEvent(
    subscriptionEvent('evt_deleted', 'customer.subscription.deleted', org, { status: 'canceled', canceled_at: t0 + 500 }, t0 + 500),
    { env: {} }
  );
  assert.equal(result.subscription?.status, 'canceled');
  assert.ok(result.subscription?.canceledAt);

  // Unknown organisation: ignored, no ledger row (org NOT NULL)
  result = await applyStripeEvent(
    subscriptionEvent('evt_foreign', 'customer.subscription.updated', 0, {
      metadata: {},
      customer: 'cus_unknown',
      id: 'sub_unknown',
    }, t0 + 600),
    { env: {} }
  );
  assert.equal(result.outcome, 'ignored');
  assert.equal(result.reason, 'unknown_organization');

  // Audit trail recorded for applied billing events
  const audit = await getAuditStore().list(org, { resourceType: 'subscription' });
  assert.ok(audit.total >= 5);
  assert.ok(audit.entries.some((e) => e.action === 'billing.invoice.payment_failed'));
});

test('MCA-027 local trial: one per org ever, expiry gates paid features', async () => {
  __resetMemoryBillingForTest();
  __resetMemoryAuditForTest();
  const trialPlan = getPlan('trial', {})!;
  const now = new Date('2026-12-19T00:00:00Z');
  const sub = await startLocalTrial({ organizationId: 9, plan: trialPlan, now });
  assert.equal(sub.status, 'trialing');
  assert.equal(sub.trialEnd?.getTime(), now.getTime() + 14 * 86400 * 1000);

  await assert.rejects(
    startLocalTrial({ organizationId: 9, plan: trialPlan, now }),
    (err: any) => err.code === 'TRIAL_NOT_AVAILABLE'
  );

  const during = await getEffectivePlan(9, { env: {}, now: new Date(now.getTime() + 86400000) });
  assert.equal(evaluatePlanGate(during, { feature: 'automation_queue' }, { env: {} }).allowed, true);

  const after = await getEffectivePlan(9, { env: {}, now: new Date(now.getTime() + 15 * 86400000) });
  const decision = evaluatePlanGate(after, { feature: 'automation_queue' }, { env: {} });
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, 'TRIAL_EXPIRED');
});

test('MCA-027 plan gate: legacy grandfather passes all; tier/feature/seat/past-due decisions', async () => {
  __resetMemoryBillingForTest();
  __resetMemoryAuditForTest();

  // No subscription row -> legacy, everything allowed (existing org1)
  const legacy = await getEffectivePlan(1, { env: {} });
  assert.equal(legacy.planId, 'legacy');
  assert.equal(legacy.source, 'grandfathered_legacy');
  assert.equal(evaluatePlanGate(legacy, { feature: 'automation_queue' }).allowed, true);
  assert.equal(evaluatePlanGate(legacy, { minPlanId: 'agency' }).allowed, true);
  assert.equal(evaluatePlanGate(legacy, { seats: { current: 500 } }).allowed, true);

  // Starter: automation_queue not included; seat limit enforced
  __seedMemorySubscriptionForTest({ organizationId: 2, planId: 'starter', status: 'active' });
  const starter = await getEffectivePlan(2, { env: {} });
  const featureDecision = evaluatePlanGate(starter, { feature: 'automation_queue' });
  assert.equal(featureDecision.allowed, false);
  assert.equal(featureDecision.code, 'PLAN_FEATURE_NOT_INCLUDED');
  assert.equal(evaluatePlanGate(starter, { feature: 'sms' }).allowed, true);
  assert.equal(evaluatePlanGate(starter, { minPlanId: 'pro' }).code, 'PLAN_TIER_TOO_LOW');
  const seats = await checkSeatAvailability(2, 3, 1, { env: {} });
  assert.equal(seats.decision.code, 'PLAN_SEAT_LIMIT');
  assert.equal((await checkSeatAvailability(2, 2, 1, { env: {} })).decision.allowed, true);

  // Past due inside grace passes; after grace denied
  const pastDueSince = new Date('2026-12-01T00:00:00Z');
  __seedMemorySubscriptionForTest({
    organizationId: 3,
    planId: 'pro',
    status: 'past_due',
    pastDueSince,
    dunningAttempts: 2,
  });
  const inGrace = await getEffectivePlan(3, { env: {}, now: new Date('2026-12-05T00:00:00Z') });
  assert.equal(inGrace.dunning.inGrace, true);
  assert.equal(evaluatePlanGate(inGrace, { feature: 'automation_queue' }).allowed, true);
  const afterGrace = await getEffectivePlan(3, { env: {}, now: new Date('2026-12-20T00:00:00Z') });
  assert.equal(afterGrace.dunning.inGrace, false);
  assert.equal(
    evaluatePlanGate(afterGrace, { feature: 'automation_queue' }).code,
    'SUBSCRIPTION_PAST_DUE'
  );

  // Canceled / unpaid denied
  __seedMemorySubscriptionForTest({ organizationId: 4, planId: 'pro', status: 'canceled' });
  const canceled = await getEffectivePlan(4, { env: {} });
  assert.equal(evaluatePlanGate(canceled, { feature: 'sms' }).code, 'SUBSCRIPTION_INACTIVE');
});

test('MCA-027 migration 0011: tenant tables NOT NULL org + FORCE RLS, env names documented', () => {
  const root = process.cwd();
  const mig = fs.readFileSync(path.join(root, 'drizzle/0011_sprint3_billing_onboarding.sql'), 'utf8');
  assert.match(mig, /CREATE TABLE IF NOT EXISTS "subscriptions"/);
  assert.match(mig, /CREATE TABLE IF NOT EXISTS "billing_events"/);
  // 2 billing tables (MCA-027) + usage_records/usage_alerts (MCA-028)
  // + onboarding_state appended by MCA-029 + domain_identities (MCA-030).
  assert.equal((mig.match(/"organization_id" integer NOT NULL/g) || []).length, 6);
  assert.match(mig, /CREATE TABLE IF NOT EXISTS "usage_records"/);
  assert.match(mig, /CREATE TABLE IF NOT EXISTS "usage_alerts"/);
  assert.match(mig, /ALTER TABLE "usage_records" FORCE ROW LEVEL SECURITY/);
  assert.match(mig, /ALTER TABLE "usage_alerts" FORCE ROW LEVEL SECURITY/);
  assert.match(mig, /ALTER TABLE "subscriptions" FORCE ROW LEVEL SECURITY/);
  assert.match(mig, /ALTER TABLE "billing_events" FORCE ROW LEVEL SECURITY/);
  assert.equal((mig.match(/CREATE POLICY "tenant_isolation"/g) || []).length, 6);
  assert.match(mig, /CREATE UNIQUE INDEX IF NOT EXISTS "billing_events_stripe_event_uniq"/);
  assert.match(mig, /ADD COLUMN IF NOT EXISTS "plan_id" text NOT NULL DEFAULT 'legacy'/);
  assert.equal(/\bDROP TABLE\b/i.test(mig), false);

  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const key of [
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'STRIPE_PRICE_STARTER',
    'STRIPE_PRICE_PRO',
    'STRIPE_PRICE_AGENCY',
    'BILLING_PLANS_JSON',
    'BILLING_SUCCESS_URL',
    'BILLING_CANCEL_URL',
    'BILLING_PORTAL_RETURN_URL',
    'BILLING_DUNNING_GRACE_DAYS',
    'BILLING_ALLOW_LIVE_STRIPE',
  ]) {
    assert.ok(envExample.includes(`${key}=`), `.env.example must document ${key}`);
  }
});
