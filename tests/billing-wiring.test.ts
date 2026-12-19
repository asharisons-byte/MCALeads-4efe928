import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetMemoryBillingForTest,
  __seedMemorySubscriptionForTest,
} from '../src/db/billingRepository.js';
import { __resetMemoryAuditForTest, getAuditStore } from '../src/db/sprint2Repository.js';
import { __resetInMemoryJobStoreForTest } from '../src/db/jobQueueRepository.js';

const STRIPE_ENV_KEYS = [
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRICE_TRIAL',
  'STRIPE_PRICE_STARTER',
  'STRIPE_PRICE_PRO',
  'STRIPE_PRICE_AGENCY',
  'BILLING_PLANS_JSON',
  'BILLING_ALLOW_LIVE_STRIPE',
  'APP_BASE_URL',
  'BILLING_SUCCESS_URL',
  'BILLING_CANCEL_URL',
  'BILLING_PORTAL_RETURN_URL',
];

function clearStripeEnv() {
  const saved: Record<string, string | undefined> = {};
  for (const key of STRIPE_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return () => {
    for (const key of STRIPE_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
}

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => server.close(() => resolve()))
        .catch((err) => server.close(() => reject(err)));
    });
    server.on('error', reject);
  });
}

function authWithOrgs() {
  return setupTestAuth({
    extraUsers: [
      { token: 'org2-admin-token', id: 201, uid: 'uid-org2-admin', email: 'admin@org2.test', role: 'Admin', organizationId: 2 },
      { token: 'org3-admin-token', id: 301, uid: 'uid-org3-admin', email: 'admin@org3.test', role: 'Admin', organizationId: 3 },
      { token: 'org4-admin-token', id: 401, uid: 'uid-org4-admin', email: 'admin@org4.test', role: 'Admin', organizationId: 4 },
      { token: 'org1-sdr-token', id: 102, uid: 'uid-org1-sdr', email: 'sdr@org1.test', role: 'Sales', organizationId: 1 },
    ],
  });
}

const bearer = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});

test('MCA-027 plans + subscription: test catalogue listed, org1 grandfathered legacy', async () => {
  const restore = clearStripeEnv();
  __resetMemoryBillingForTest();
  const auth = authWithOrgs();
  try {
    await withServer(async (base) => {
      const plansRes = await fetch(`${base}/api/billing/plans`, { headers: auth.authHeaders });
      assert.equal(plansRes.status, 200);
      const plansBody: any = await plansRes.json();
      assert.equal(plansBody.catalogueSource, 'default-test');
      assert.equal(plansBody.stripeMode, 'unconfigured');
      assert.deepEqual(plansBody.plans.map((p: any) => p.id), ['trial', 'starter', 'pro', 'agency']);
      assert.ok(plansBody.plans.every((p: any) => p.testOnly === true && p.displayPrice === null));
      assert.equal(plansBody.plans.find((p: any) => p.id === 'pro').priceConfigured, false);

      const subRes = await fetch(`${base}/api/billing/subscription`, { headers: auth.authHeaders });
      assert.equal(subRes.status, 200);
      const subBody: any = await subRes.json();
      assert.equal(subBody.subscription.planId, 'legacy');
      assert.equal(subBody.subscription.grandfathered, true);
      assert.equal(subBody.subscription.status, 'legacy');
      assert.ok(subBody.subscription.features.includes('automation_queue'));
    });
  } finally {
    restore();
  }
});

test('MCA-027 checkout/portal fail closed unconfigured; local trial once; role gate', async () => {
  const restore = clearStripeEnv();
  __resetMemoryBillingForTest();
  __resetMemoryAuditForTest();
  const auth = authWithOrgs();
  try {
    await withServer(async (base) => {
      // Paid checkout without Stripe configured -> 503, never a fake session
      const checkout = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: bearer('test-admin-token'),
        body: JSON.stringify({ planId: 'pro' }),
      });
      assert.equal(checkout.status, 503);
      assert.equal((await checkout.json()).code, 'STRIPE_NOT_CONFIGURED');

      const portal = await fetch(`${base}/api/billing/portal`, {
        method: 'POST',
        headers: bearer('test-admin-token'),
        body: '{}',
      });
      assert.equal(portal.status, 503);
      assert.equal((await portal.json()).code, 'STRIPE_NOT_CONFIGURED');

      // Non-admin cannot start checkout
      const sdr = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: bearer('org1-sdr-token'),
        body: JSON.stringify({ planId: 'trial' }),
      });
      assert.equal(sdr.status, 403);

      // Unknown plan -> 400
      const badPlan = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: bearer('test-admin-token'),
        body: JSON.stringify({ planId: 'legacy' }),
      });
      assert.equal(badPlan.status, 400);

      // Card-free local trial for org4, exactly once
      const trial = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: bearer('org4-admin-token'),
        body: JSON.stringify({ planId: 'trial' }),
      });
      assert.equal(trial.status, 201);
      const trialBody: any = await trial.json();
      assert.equal(trialBody.mode, 'local_trial');
      assert.equal(trialBody.subscription.status, 'trialing');
      assert.ok(trialBody.subscription.trialEnd);

      const trialAgain = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: bearer('org4-admin-token'),
        body: JSON.stringify({ planId: 'trial' }),
      });
      assert.equal(trialAgain.status, 409);
      assert.equal((await trialAgain.json()).code, 'TRIAL_NOT_AVAILABLE');

      // Configured test key but no price id for the plan -> 503
      process.env.STRIPE_SECRET_KEY = 'sk_test_wiring';
      const noPrice = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: bearer('test-admin-token'),
        body: JSON.stringify({ planId: 'pro' }),
      });
      assert.equal(noPrice.status, 503);
      assert.equal((await noPrice.json()).code, 'STRIPE_PRICE_NOT_CONFIGURED');

      // Portal with key configured but no Stripe customer yet -> 409
      const noCustomer = await fetch(`${base}/api/billing/portal`, {
        method: 'POST',
        headers: bearer('test-admin-token'),
        body: '{}',
      });
      assert.equal(noCustomer.status, 409);
      assert.equal((await noCustomer.json()).code, 'NO_STRIPE_CUSTOMER');
      delete process.env.STRIPE_SECRET_KEY;
    });
  } finally {
    restore();
  }
});

test('MCA-027 plan gate on POST /api/jobs: starter denied + audited, legacy org1 passes', async () => {
  const restore = clearStripeEnv();
  __resetMemoryBillingForTest();
  __resetMemoryAuditForTest();
  __resetInMemoryJobStoreForTest();
  __seedMemorySubscriptionForTest({ organizationId: 2, planId: 'starter', status: 'active' });
  const auth = authWithOrgs();
  try {
    await withServer(async (base) => {
      const payload = {
        jobType: 'sms',
        idempotencyKey: 'billing-gate-job-1',
        campaignId: 'camp-billing',
        payload: { to: '+12125550123', content: 'hello', idempotencyKey: 'sms-billing-1' },
      };
      const denied = await fetch(`${base}/api/jobs`, {
        method: 'POST',
        headers: bearer('org2-admin-token'),
        body: JSON.stringify(payload),
      });
      assert.equal(denied.status, 402);
      const deniedBody: any = await denied.json();
      assert.equal(deniedBody.code, 'PLAN_FEATURE_NOT_INCLUDED');
      assert.equal(deniedBody.upgradeRequired, true);

      const audit = await getAuditStore().list(2, { action: 'billing.plan_gate' });
      assert.equal(audit.total, 1);
      assert.equal(audit.entries[0].outcome, 'denied');
      assert.equal(audit.entries[0].reason, 'PLAN_FEATURE_NOT_INCLUDED');

      // Grandfathered org1 enqueues exactly as before billing existed
      const allowed = await fetch(`${base}/api/jobs`, {
        method: 'POST',
        headers: bearer('test-admin-token'),
        body: JSON.stringify({ ...payload, idempotencyKey: 'billing-gate-job-legacy' }),
      });
      assert.equal(allowed.status, 201);
    });
  } finally {
    restore();
  }
});

test('MCA-027 webhook route: unconfigured 503, bad signature 400, signed lifecycle + duplicate ack', async () => {
  const restore = clearStripeEnv();
  __resetMemoryBillingForTest();
  __resetMemoryAuditForTest();
  const auth = authWithOrgs();
  const secret = 'whsec_wiring_test';
  try {
    await withServer(async (base) => {
      const event = {
        id: 'evt_wiring_1',
        type: 'customer.subscription.created',
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: 'sub_wiring_1',
            object: 'subscription',
            customer: 'cus_wiring_1',
            status: 'active',
            metadata: { organization_id: '3', plan_id: 'pro' },
            items: { data: [{ price: { id: 'price_pro_test' } }] },
            cancel_at_period_end: false,
          },
        },
      };
      const raw = JSON.stringify(event);
      const sign = (body: string) => {
        const t = Math.floor(Date.now() / 1000);
        const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
        return `t=${t},v1=${sig}`;
      };

      // No webhook secret configured -> fail closed
      const unconfigured = await fetch(`${base}/api/billing/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sign(raw) },
        body: raw,
      });
      assert.equal(unconfigured.status, 503);

      process.env.STRIPE_WEBHOOK_SECRET = secret;

      // Bad signature -> 400, nothing applied
      const bad = await fetch(`${base}/api/billing/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sign(raw + 'tamper') },
        body: raw,
      });
      assert.equal(bad.status, 400);
      assert.equal((await bad.json()).code, 'STRIPE_SIGNATURE_INVALID');

      // Valid signature -> processed; org3 now on pro/active
      const ok = await fetch(`${base}/api/billing/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sign(raw) },
        body: raw,
      });
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).outcome, 'processed');

      const subRes = await fetch(`${base}/api/billing/subscription`, {
        headers: bearer('org3-admin-token'),
      });
      const subBody: any = await subRes.json();
      assert.equal(subBody.subscription.planId, 'pro');
      assert.equal(subBody.subscription.status, 'active');
      assert.equal(subBody.subscription.hasStripeCustomer, true);

      // Redelivery -> duplicate ack, no state change
      const dup = await fetch(`${base}/api/billing/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sign(raw) },
        body: raw,
      });
      assert.equal(dup.status, 200);
      assert.equal((await dup.json()).duplicate, true);

      // Payment failure -> past_due with dunning visible on subscription
      const failEvent = {
        id: 'evt_wiring_2',
        type: 'invoice.payment_failed',
        created: Math.floor(Date.now() / 1000) + 10,
        data: {
          object: {
            id: 'in_wiring_1',
            object: 'invoice',
            customer: 'cus_wiring_1',
            subscription: 'sub_wiring_1',
            attempt_count: 1,
            parent: {
              subscription_details: { metadata: { organization_id: '3', plan_id: 'pro' } },
            },
          },
        },
      };
      const failRaw = JSON.stringify(failEvent);
      const failRes = await fetch(`${base}/api/billing/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sign(failRaw) },
        body: failRaw,
      });
      assert.equal(failRes.status, 200);
      const afterFail = await fetch(`${base}/api/billing/subscription`, {
        headers: bearer('org3-admin-token'),
      });
      const afterFailBody: any = await afterFail.json();
      assert.equal(afterFailBody.subscription.status, 'past_due');
      assert.equal(afterFailBody.subscription.dunning.attempts, 1);
      assert.equal(afterFailBody.subscription.dunning.inGrace, true);
      assert.ok(afterFailBody.subscription.dunning.graceEndsAt);
    });
  } finally {
    restore();
  }
});
