import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// Sender identity is env-configured (no hardcoded production values).
process.env.TELNYX_FROM_NUMBER = '+18333130053';
process.env.TELNYX_MESSAGING_PROFILE_ID = 'test-messaging-profile-id';

import { app } from '../server.js';
import { setupTestAuth, seedTestConsent } from './helpers/testAuthHelper.js';
import {
  __resetInMemorySmsTestState,
  createDbLead,
} from '../src/db/repository.js';
import {
  __resetMemoryBillingForTest,
  __seedMemorySubscriptionForTest,
} from '../src/db/billingRepository.js';
import {
  __resetMemoryUsageForTest,
  getUsageTotals,
  USAGE_METRICS,
} from '../src/db/usageRepository.js';
import { __resetMemoryAuditForTest, getAuditStore } from '../src/db/sprint2Repository.js';
import {
  checkUsageCap,
  countSmsSegments,
  extractAiCallUsage,
  getUsageSummary,
  meterAiCall,
  meterContactCreated,
  meterEmailSent,
  meterSmsSegments,
  meterUsage,
  usagePeriodFor,
} from '../src/server/usageMetering.js';

const TINY_PLAN_ENV = {
  BILLING_PLANS_JSON: JSON.stringify([
    {
      id: 'tiny',
      name: 'Tiny (test)',
      trialDays: 14,
      seats: 2,
      usageCaps: { smsPerMonth: 2, aiCallsPerMonth: 1, emailsPerMonth: 3, leads: 2 },
      features: ['core_crm', 'sms', 'email_outreach', 'ai_calling'],
    },
    {
      id: 'roomy',
      name: 'Roomy (test)',
      trialDays: 14,
      seats: 5,
      usageCaps: { smsPerMonth: 100, aiCallsPerMonth: 10, emailsPerMonth: 100, leads: 10 },
      features: ['core_crm', 'sms', 'email_outreach', 'ai_calling'],
    },
  ]),
} as NodeJS.ProcessEnv;

function resetAll() {
  __resetMemoryBillingForTest();
  __resetMemoryUsageForTest();
  __resetMemoryAuditForTest();
}

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
        .catch((err) => {
          server.closeAllConnections?.();
          server.close(() => reject(err));
        });
    });
    server.on('error', reject);
  });
}

const bearer = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});

test('MCA-028 period: UTC calendar month boundaries and rollover resets usage', async () => {
  resetAll();
  assert.deepEqual(usagePeriodFor(new Date('2026-12-31T23:59:59Z')), {
    key: '2026-12',
    start: new Date('2026-12-01T00:00:00Z'),
    end: new Date('2027-01-01T00:00:00Z'),
  });
  assert.equal(usagePeriodFor(new Date('2027-01-01T00:00:00Z')).key, '2027-01');
  // Leap February ends Mar 1.
  assert.equal(usagePeriodFor(new Date('2028-02-15T12:00:00Z')).end.toISOString(), '2028-03-01T00:00:00.000Z');

  // Exhaust January's tiny SMS cap (2 segments), February is a fresh period.
  __seedMemorySubscriptionForTest({ organizationId: 11, planId: 'tiny', status: 'active' });
  await meterUsage({
    organizationId: 11,
    metric: USAGE_METRICS.SMS_SEGMENT,
    quantity: 2,
    idempotencyKey: 'sms:jan-msg',
    occurredAt: new Date('2027-01-20T10:00:00Z'),
    env: TINY_PLAN_ENV,
  });
  const jan = await checkUsageCap({
    organizationId: 11,
    metric: USAGE_METRICS.SMS_SEGMENT,
    units: 1,
    now: new Date('2027-01-31T23:00:00Z'),
    env: TINY_PLAN_ENV,
  });
  assert.equal(jan.allowed, false);
  assert.equal(jan.code, 'USAGE_CAP_EXCEEDED');
  assert.equal(jan.periodKey, '2027-01');

  const feb = await checkUsageCap({
    organizationId: 11,
    metric: USAGE_METRICS.SMS_SEGMENT,
    units: 2,
    now: new Date('2027-02-01T00:00:01Z'),
    env: TINY_PLAN_ENV,
  });
  assert.equal(feb.allowed, true);
  assert.equal(feb.used, 0);
  assert.equal(feb.periodKey, '2027-02');
});

test('MCA-028 SMS segment counting: GSM-7, extension chars, UCS-2', () => {
  assert.equal(countSmsSegments(''), 0);
  assert.equal(countSmsSegments('hello'), 1);
  assert.equal(countSmsSegments('a'.repeat(160)), 1);
  assert.equal(countSmsSegments('a'.repeat(161)), 2);
  assert.equal(countSmsSegments('a'.repeat(306)), 2);
  assert.equal(countSmsSegments('a'.repeat(307)), 3);
  // € is a GSM extension char (2 septets): 80 of them fill one segment.
  assert.equal(countSmsSegments('€'.repeat(80)), 1);
  assert.equal(countSmsSegments('€'.repeat(81)), 2);
  // Emoji forces UCS-2: 70 units single, 67/unit concatenated.
  assert.equal(countSmsSegments('😀'.repeat(35)), 1); // 70 UTF-16 units
  assert.equal(countSmsSegments('😀'.repeat(36)), 2);
});

test('MCA-028 metering idempotency: retries and duplicate callbacks never double-count', async () => {
  resetAll();
  const first = await meterSmsSegments({ organizationId: 21, segments: 3, providerMessageId: 'msg-1' });
  const retry = await meterSmsSegments({ organizationId: 21, segments: 3, providerMessageId: 'msg-1' });
  assert.equal(first.duplicate, false);
  assert.equal(retry.duplicate, true);

  // AI call: start (0 minutes) -> completion (180s) -> stale report (60s).
  await meterAiCall({ organizationId: 21, callControlId: 'cid-1' });
  await meterAiCall({ organizationId: 21, callControlId: 'cid-1', durationSeconds: 180, tokens: 500 });
  await meterAiCall({ organizationId: 21, callControlId: 'cid-1', durationSeconds: 60, tokens: 500 });

  await meterContactCreated({ organizationId: 21, leadId: 9001 });
  const contactRetry = await meterContactCreated({ organizationId: 21, leadId: 9001 });
  assert.equal(contactRetry.duplicate, true);

  // Email metering is API-ready (no send handler yet) and idempotent by job id.
  await meterEmailSent({ organizationId: 21, jobId: 77 });
  await meterEmailSent({ organizationId: 21, jobId: 77 });

  const totals = await getUsageTotals(21, usagePeriodFor().key);
  assert.deepEqual(totals[USAGE_METRICS.SMS_SEGMENT], { quantity: 3, eventCount: 1 });
  assert.deepEqual(totals[USAGE_METRICS.AI_CALL_MINUTE], { quantity: 3, eventCount: 1 });
  assert.deepEqual(totals[USAGE_METRICS.AI_TOKENS], { quantity: 500, eventCount: 1 });
  assert.deepEqual(totals[USAGE_METRICS.CONTACT_CREATED], { quantity: 1, eventCount: 1 });
  assert.deepEqual(totals[USAGE_METRICS.EMAIL_SENT], { quantity: 1, eventCount: 1 });

  // Org isolation at the store level.
  const other = await getUsageTotals(22, usagePeriodFor().key);
  assert.equal(other[USAGE_METRICS.SMS_SEGMENT].quantity, 0);
});

test('MCA-028 extractAiCallUsage: only provider-reported values, never invented', () => {
  assert.deepEqual(extractAiCallUsage({}), { durationSeconds: null, tokens: null });
  assert.deepEqual(extractAiCallUsage(null), { durationSeconds: null, tokens: null });
  assert.deepEqual(
    extractAiCallUsage({ durationSeconds: 125, usage: { totalTokens: 999 } }),
    { durationSeconds: 125, tokens: 999 }
  );
  assert.deepEqual(
    extractAiCallUsage({ duration_seconds: '90', total_tokens: -5 }),
    { durationSeconds: 90, tokens: null }
  );
});

test('MCA-028 cap block + audited denial; trial caps enforced; expired trial blocked', async () => {
  resetAll();
  __seedMemorySubscriptionForTest({ organizationId: 31, planId: 'tiny', status: 'active' });
  await meterSmsSegments({ organizationId: 31, segments: 2, providerMessageId: 'cap-msg' });

  const blocked = await checkUsageCap({
    organizationId: 31,
    metric: USAGE_METRICS.SMS_SEGMENT,
    units: 1,
    env: TINY_PLAN_ENV,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, 'USAGE_CAP_EXCEEDED');
  assert.equal(blocked.used, 2);
  assert.equal(blocked.cap, 2);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.percentUsed, 100);

  const audit = await getAuditStore().list(31, { action: 'usage.cap_check' });
  assert.equal(audit.total, 1);
  assert.equal(audit.entries[0].outcome, 'denied');
  assert.equal(audit.entries[0].reason, 'USAGE_CAP_EXCEEDED');

  // A multi-segment message that would cross the cap is blocked whole.
  __seedMemorySubscriptionForTest({ organizationId: 32, planId: 'tiny', status: 'active' });
  await meterSmsSegments({ organizationId: 32, segments: 1, providerMessageId: 'cap-msg-2' });
  const crossing = await checkUsageCap({
    organizationId: 32,
    metric: USAGE_METRICS.SMS_SEGMENT,
    units: 2,
    env: TINY_PLAN_ENV,
  });
  assert.equal(crossing.allowed, false);

  // Trialing org: same caps enforced.
  __seedMemorySubscriptionForTest({
    organizationId: 33,
    planId: 'tiny',
    status: 'trialing',
    trialEnd: new Date(Date.now() + 7 * 24 * 3600 * 1000),
  });
  await meterAiCall({ organizationId: 33, callControlId: 'trial-cid' });
  const trialBlocked = await checkUsageCap({
    organizationId: 33,
    metric: USAGE_METRICS.AI_CALL_MINUTE,
    units: 1,
    env: TINY_PLAN_ENV,
  });
  assert.equal(trialBlocked.allowed, false);
  assert.equal(trialBlocked.code, 'USAGE_CAP_EXCEEDED');

  // Expired local trial: blocked by subscription state, not just caps.
  __seedMemorySubscriptionForTest({
    organizationId: 34,
    planId: 'tiny',
    status: 'trialing',
    trialEnd: new Date(Date.now() - 24 * 3600 * 1000),
  });
  const expired = await checkUsageCap({
    organizationId: 34,
    metric: USAGE_METRICS.SMS_SEGMENT,
    units: 1,
    env: TINY_PLAN_ENV,
  });
  assert.equal(expired.allowed, false);
  assert.equal(expired.code, 'TRIAL_EXPIRED');
});

test('MCA-028 legacy grandfathered org: unlimited, metering still recorded', async () => {
  resetAll();
  await meterSmsSegments({ organizationId: 41, segments: 100000, providerMessageId: 'legacy-msg' });
  const decision = await checkUsageCap({
    organizationId: 41,
    metric: USAGE_METRICS.SMS_SEGMENT,
    units: 100000,
    env: TINY_PLAN_ENV,
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.cap, null);
  assert.equal(decision.planId, 'legacy');

  const summary = await getUsageSummary(41, { env: TINY_PLAN_ENV });
  assert.equal(summary.grandfathered, true);
  assert.equal(summary.storeAvailable, true);
  const sms = summary.metrics.find((m) => m.metric === 'sms_segment')!;
  assert.equal(sms.used, 100000);
  assert.equal(sms.cap, null);
  assert.equal(sms.percentUsed, null);
  assert.deepEqual(summary.alerts, []);
});

test('MCA-028 threshold alerts at 80% and 100%: rows + audit, once each', async () => {
  resetAll();
  // roomy leads cap = 10.
  __seedMemorySubscriptionForTest({ organizationId: 51, planId: 'roomy', status: 'active' });
  for (let i = 1; i <= 8; i += 1) {
    await meterUsage({
      organizationId: 51,
      metric: USAGE_METRICS.CONTACT_CREATED,
      quantity: 1,
      idempotencyKey: `lead:alert-${i}`,
      env: TINY_PLAN_ENV,
    });
  }
  let summary = await getUsageSummary(51, { env: TINY_PLAN_ENV });
  assert.deepEqual(summary.alerts.map((a) => a.thresholdPercent), [80]);
  const contacts = summary.metrics.find((m) => m.metric === 'contact_created')!;
  assert.equal(contacts.percentUsed, 80);
  assert.deepEqual(contacts.thresholdsCrossed, [80]);

  for (let i = 9; i <= 10; i += 1) {
    await meterUsage({
      organizationId: 51,
      metric: USAGE_METRICS.CONTACT_CREATED,
      quantity: 1,
      idempotencyKey: `lead:alert-${i}`,
      env: TINY_PLAN_ENV,
    });
  }
  // Duplicate re-report must not re-alert.
  await meterUsage({
    organizationId: 51,
    metric: USAGE_METRICS.CONTACT_CREATED,
    quantity: 1,
    idempotencyKey: 'lead:alert-10',
    env: TINY_PLAN_ENV,
  });
  summary = await getUsageSummary(51, { env: TINY_PLAN_ENV });
  assert.deepEqual(
    summary.alerts.map((a) => a.thresholdPercent).sort((a, b) => a - b),
    [80, 100]
  );
  const audit = await getAuditStore().list(51, { action: 'usage.threshold_alert' });
  assert.equal(audit.total, 2);
});

test('MCA-028 GET /api/usage: shape, caps, org isolation, honest email state', async () => {
  resetAll();
  const prevPlans = process.env.BILLING_PLANS_JSON;
  process.env.BILLING_PLANS_JSON = TINY_PLAN_ENV.BILLING_PLANS_JSON;
  __seedMemorySubscriptionForTest({ organizationId: 2, planId: 'tiny', status: 'active' });
  await meterSmsSegments({ organizationId: 2, segments: 1, providerMessageId: 'api-msg' });
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'org2-token', id: 201, uid: 'uid-usage-org2', email: 'admin@org2.test', role: 'Admin', organizationId: 2 },
    ],
  });
  try {
    await withServer(async (base) => {
      const org2Res = await fetch(`${base}/api/usage`, { headers: bearer('org2-token') });
      assert.equal(org2Res.status, 200);
      const org2 = (await org2Res.json()).usage;
      assert.equal(org2.planId, 'tiny');
      assert.equal(org2.grandfathered, false);
      assert.equal(org2.enforcement, 'block');
      assert.equal(org2.period.timezone, 'UTC');
      assert.match(org2.period.key, /^\d{4}-\d{2}$/);
      const sms = org2.metrics.find((m: any) => m.metric === 'sms_segment');
      assert.deepEqual(
        { used: sms.used, cap: sms.cap, remaining: sms.remaining, percentUsed: sms.percentUsed },
        { used: 1, cap: 2, remaining: 1, percentUsed: 50 }
      );
      const ai = org2.metrics.find((m: any) => m.metric === 'ai_call_minute');
      assert.equal(ai.cap, 1);
      assert.equal(ai.capUnit, 'calls');
      assert.equal(ai.quantityUnit, 'minutes');
      assert.equal(org2.channels.email.handlerConfigured, false);
      assert.match(org2.channels.email.note, /No email send handler/);

      // Org 1 (legacy) sees none of org 2's usage and no caps.
      const org1Res = await fetch(`${base}/api/usage`, { headers: auth.authHeaders });
      assert.equal(org1Res.status, 200);
      const org1 = (await org1Res.json()).usage;
      assert.equal(org1.grandfathered, true);
      assert.equal(org1.metrics.find((m: any) => m.metric === 'sms_segment').used, 0);
      assert.equal(org1.metrics.find((m: any) => m.metric === 'sms_segment').cap, null);

      const unauth = await fetch(`${base}/api/usage`);
      assert.equal(unauth.status, 401);
    });
  } finally {
    auth.cleanup();
    if (prevPlans === undefined) delete process.env.BILLING_PLANS_JSON;
    else process.env.BILLING_PLANS_JSON = prevPlans;
  }
});

test('MCA-028 SMS wiring: over-cap send blocked pre-dispatch (402, no Telnyx call, audited)', async () => {
  resetAll();
  __resetInMemorySmsTestState();
  const prevPlans = process.env.BILLING_PLANS_JSON;
  process.env.BILLING_PLANS_JSON = TINY_PLAN_ENV.BILLING_PLANS_JSON;
  __seedMemorySubscriptionForTest({ organizationId: 2, planId: 'tiny', status: 'active' });
  await meterSmsSegments({ organizationId: 2, segments: 2, providerMessageId: 'pre-used' });
  await seedTestConsent(['+17135550171'], 2);
  const lead: any = await createDbLead({
    lead_id: 'USAGE-SMS-CAP',
    business_name: 'Usage Cap Co',
    phone: '+17135550171',
    phone_e164: '+17135550171',
    pipeline_stage: 'New Lead',
  } as any, undefined, { organizationId: 2 });
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'org2-token', id: 201, uid: 'uid-usage-org2', email: 'admin@org2.test', role: 'Admin', organizationId: 2 },
    ],
  });
  const origFetch = globalThis.fetch;
  let telnyxCalls = 0;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (String(input).startsWith('https://api.telnyx.com/')) {
      telnyxCalls += 1;
      return new Response(JSON.stringify({ data: { id: 'should-not-send' } }), { status: 200 });
    }
    return origFetch(input, init);
  }) as typeof fetch;
  try {
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/sms/send`, {
        method: 'POST',
        headers: bearer('org2-token'),
        body: JSON.stringify({
          to: '+17135550171',
          leadId: lead.leadId,
          content: 'Hello from usage cap test',
          idempotencyKey: 'usage-cap-sms-1',
        }),
      });
      assert.equal(res.status, 402);
      const body: any = await res.json();
      assert.equal(body.code, 'USAGE_CAP_EXCEEDED');
      assert.equal(body.usage.used, 2);
      assert.equal(body.usage.cap, 2);
      assert.equal(telnyxCalls, 0, 'cap block must happen before provider dispatch');
    });
    const smsAudit = await getAuditStore().list(2, { action: 'sms.send' });
    assert.ok(smsAudit.entries.some((e) => e.outcome === 'denied' && String(e.reason).includes('USAGE_CAP_EXCEEDED')));
    const capAudit = await getAuditStore().list(2, { action: 'usage.cap_check' });
    assert.equal(capAudit.total, 1);
  } finally {
    globalThis.fetch = origFetch;
    auth.cleanup();
    if (prevPlans === undefined) delete process.env.BILLING_PLANS_JSON;
    else process.env.BILLING_PLANS_JSON = prevPlans;
  }
});

test('MCA-028 SMS wiring: successful send meters segments once', async () => {
  resetAll();
  __resetInMemorySmsTestState();
  const prevPlans = process.env.BILLING_PLANS_JSON;
  const prevKey = process.env.TELNYX_API_KEY;
  process.env.BILLING_PLANS_JSON = TINY_PLAN_ENV.BILLING_PLANS_JSON;
  process.env.TELNYX_API_KEY = 'test-telnyx-key';
  __seedMemorySubscriptionForTest({ organizationId: 2, planId: 'roomy', status: 'active' });
  await seedTestConsent(['+17135550172'], 2);
  const lead: any = await createDbLead({
    lead_id: 'USAGE-SMS-OK',
    business_name: 'Usage Ok Co',
    phone: '+17135550172',
    phone_e164: '+17135550172',
    pipeline_stage: 'New Lead',
  } as any, undefined, { organizationId: 2 });
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'org2-token', id: 201, uid: 'uid-usage-org2', email: 'admin@org2.test', role: 'Admin', organizationId: 2 },
    ],
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (String(input).startsWith('https://api.telnyx.com/v2/messages')) {
      return new Response(JSON.stringify({ data: { id: 'telnyx-usage-msg-1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return origFetch(input, init);
  }) as typeof fetch;
  try {
    await withServer(async (base) => {
      // 200 GSM chars = 2 segments.
      const res = await fetch(`${base}/api/sms/send`, {
        method: 'POST',
        headers: bearer('org2-token'),
        body: JSON.stringify({
          to: '+17135550172',
          leadId: lead.leadId,
          content: 'x'.repeat(200),
          idempotencyKey: 'usage-ok-sms-1',
        }),
      });
      assert.equal(res.status, 200);
      const usageRes = await fetch(`${base}/api/usage`, { headers: bearer('org2-token') });
      const usage = (await usageRes.json()).usage;
      const sms = usage.metrics.find((m: any) => m.metric === 'sms_segment');
      assert.equal(sms.used, 2);
      assert.equal(sms.eventCount, 1);
    });
  } finally {
    globalThis.fetch = origFetch;
    auth.cleanup();
    if (prevPlans === undefined) delete process.env.BILLING_PLANS_JSON;
    else process.env.BILLING_PLANS_JSON = prevPlans;
    if (prevKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevKey;
  }
});

test('MCA-028 AI call wiring: cap blocks dial; completion meters minutes + tokens', async () => {
  resetAll();
  __resetInMemorySmsTestState();
  const prevPlans = process.env.BILLING_PLANS_JSON;
  const prevBackend = process.env.AI_BACKEND_URL;
  process.env.BILLING_PLANS_JSON = TINY_PLAN_ENV.BILLING_PLANS_JSON;

  let dials = 0;
  const backend = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/outbound/call' && req.method === 'POST') {
      dials += 1;
      return res.end(JSON.stringify({ callControlId: `usage-cid-${dials}` }));
    }
    if (req.url?.startsWith('/api/call/') && req.url.endsWith('/status')) {
      return res.end(
        JSON.stringify({
          status: 'ended',
          ended: true,
          durationSeconds: 125,
          usage: { totalTokens: 999 },
        })
      );
    }
    res.statusCode = 404;
    return res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  process.env.AI_BACKEND_URL = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;

  // Org 2: tiny plan, AI cap already consumed. Org 3: roomy plan.
  __seedMemorySubscriptionForTest({ organizationId: 2, planId: 'tiny', status: 'active' });
  __seedMemorySubscriptionForTest({ organizationId: 3, planId: 'roomy', status: 'active' });
  await meterAiCall({ organizationId: 2, callControlId: 'already-used-cid', durationSeconds: 60 });
  await seedTestConsent(['+17135550173'], 2);
  await seedTestConsent(['+17135550174'], 3);
  await createDbLead({
    lead_id: 'USAGE-AI-CAP', business_name: 'AI Cap Co', phone: '+17135550173',
    pipeline_stage: 'New Lead',
  } as any, undefined, { organizationId: 2 });
  await createDbLead({
    lead_id: 'USAGE-AI-OK', business_name: 'AI Ok Co', phone: '+17135550174',
    pipeline_stage: 'New Lead',
  } as any, undefined, { organizationId: 3 });
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'org2-token', id: 201, uid: 'uid-usage-org2', email: 'admin@org2.test', role: 'Admin', organizationId: 2 },
      { token: 'org3-token', id: 301, uid: 'uid-usage-org3', email: 'admin@org3.test', role: 'Admin', organizationId: 3 },
    ],
  });
  try {
    await withServer(async (base) => {
      const blocked = await fetch(`${base}/api/ai-calls/start`, {
        method: 'POST',
        headers: bearer('org2-token'),
        body: JSON.stringify({
          idempotencyKey: 'usage-ai-cap-1',
          leadId: 'USAGE-AI-CAP',
          leadPhone: '+17135550173',
        }),
      });
      assert.equal(blocked.status, 402);
      assert.equal((await blocked.json()).code, 'USAGE_CAP_EXCEEDED');
      assert.equal(dials, 0, 'cap block must happen before dialling');

      const started = await fetch(`${base}/api/ai-calls/start`, {
        method: 'POST',
        headers: bearer('org3-token'),
        body: JSON.stringify({
          idempotencyKey: 'usage-ai-ok-1',
          leadId: 'USAGE-AI-OK',
          leadPhone: '+17135550174',
        }),
      });
      assert.equal(started.status, 200);
      const { callControlId } = await started.json();
      assert.equal(dials, 1);

      const status = await fetch(`${base}/api/ai-calls/${callControlId}/status`, {
        headers: bearer('org3-token'),
      });
      assert.equal(status.status, 200);

      const usageRes = await fetch(`${base}/api/usage`, { headers: bearer('org3-token') });
      const usage = (await usageRes.json()).usage;
      const ai = usage.metrics.find((m: any) => m.metric === 'ai_call_minute');
      assert.equal(ai.used, 1); // 1 call against the cap
      assert.equal(ai.quantity, 2.083); // 125s in minutes
      const tokens = usage.metrics.find((m: any) => m.metric === 'ai_tokens');
      assert.equal(tokens.used, 999);
      assert.equal(tokens.cap, null);
    });
  } finally {
    auth.cleanup();
    backend.closeAllConnections?.();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    if (prevPlans === undefined) delete process.env.BILLING_PLANS_JSON;
    else process.env.BILLING_PLANS_JSON = prevPlans;
    if (prevBackend === undefined) delete process.env.AI_BACKEND_URL;
    else process.env.AI_BACKEND_URL = prevBackend;
  }
});

test('MCA-028 lead wiring: create meters contacts, cap blocks create + whole import', async () => {
  resetAll();
  __resetInMemorySmsTestState();
  const prevPlans = process.env.BILLING_PLANS_JSON;
  process.env.BILLING_PLANS_JSON = TINY_PLAN_ENV.BILLING_PLANS_JSON;
  // tiny leads cap = 2.
  __seedMemorySubscriptionForTest({ organizationId: 2, planId: 'tiny', status: 'active' });
  __seedMemorySubscriptionForTest({ organizationId: 3, planId: 'tiny', status: 'active' });
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'org2-token', id: 201, uid: 'uid-usage-org2', email: 'admin@org2.test', role: 'Admin', organizationId: 2 },
      { token: 'org3-token', id: 301, uid: 'uid-usage-org3', email: 'admin@org3.test', role: 'Admin', organizationId: 3 },
    ],
  });
  try {
    await withServer(async (base) => {
      for (const n of [1, 2]) {
        const res = await fetch(`${base}/api/leads`, {
          method: 'POST',
          headers: bearer('org2-token'),
          body: JSON.stringify({
            business_name: `Usage Lead Co ${n}`,
            phone: `+1713555020${n}`,
            pipeline_stage: 'New Lead',
          }),
        });
        assert.ok([200, 201].includes(res.status), `lead ${n} should be created, got ${res.status}`); // 200 = memory-only (no DB in tests)
      }
      const third = await fetch(`${base}/api/leads`, {
        method: 'POST',
        headers: bearer('org2-token'),
        body: JSON.stringify({
          business_name: 'Usage Lead Co 3',
          phone: '+17135550203',
          pipeline_stage: 'New Lead',
        }),
      });
      assert.equal(third.status, 402);
      assert.equal((await third.json()).code, 'USAGE_CAP_EXCEEDED');

      const usageRes = await fetch(`${base}/api/usage`, { headers: bearer('org2-token') });
      const usage = (await usageRes.json()).usage;
      const contacts = usage.metrics.find((m: any) => m.metric === 'contact_created');
      assert.equal(contacts.used, 2);
      assert.equal(contacts.cap, 2);

      // Import larger than the remaining cap is blocked whole (org 3: 3 rows > cap 2).
      const importRes = await fetch(`${base}/api/leads/batch-import`, {
        method: 'POST',
        headers: bearer('org3-token'),
        body: JSON.stringify({
          rows: [1, 2, 3].map((n) => ({
            business_name: `Import Co ${n}`,
            phone: `+1713555030${n}`,
          })),
          meta: { fileName: 'usage-test.csv' },
        }),
      });
      assert.equal(importRes.status, 402);
      assert.equal((await importRes.json()).code, 'USAGE_CAP_EXCEEDED');
      const org3Usage = (await (await fetch(`${base}/api/usage`, { headers: bearer('org3-token') })).json()).usage;
      assert.equal(
        org3Usage.metrics.find((m: any) => m.metric === 'contact_created').used,
        0,
        'blocked import must insert nothing'
      );
    });
  } finally {
    auth.cleanup();
    if (prevPlans === undefined) delete process.env.BILLING_PLANS_JSON;
    else process.env.BILLING_PLANS_JSON = prevPlans;
  }
});
