/**
 * Sprint 6 batch A (MCA-044 AI cost ledger + PII redaction,
 * MCA-051 attribution + cost-per-meeting).
 *
 * Honesty under test: ledger entries derive only from real metering,
 * unconfigured rates yield NULL cost (never estimated), budgets block
 * AI-spend actions only (fail closed, audited), redaction masks
 * copies (logs/exports/prompts) and never stored lead data except
 * via the explicit confirm-gated redact-lead action, and
 * cost-per-meeting / campaign ROI are unknown when inputs are missing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  createDbLead,
  getDbLeadById,
} from '../src/db/repository.js';
import {
  __resetMemoryAuditForTest,
  __resetMemorySendersForTest,
  getAuditStore,
} from '../src/db/sprint2Repository.js';
import { __resetMemoryBillingForTest } from '../src/db/billingRepository.js';
import {
  __resetMemoryUsageForTest,
  recordUsage,
  USAGE_METRICS,
} from '../src/db/usageRepository.js';
import { __resetInMemoryJobStoreForTest } from '../src/db/jobQueueRepository.js';
import {
  __resetMemoryLeadManagementForTest,
  insertCampaign,
  insertCampaignRecipient,
} from '../src/db/leadManagementRepository.js';
import {
  __resetMemoryCallingForTest,
  insertCallDispositionRecord,
  insertInboxItem,
} from '../src/db/callingRepository.js';
import { __resetMemoryCostAttributionForTest } from '../src/db/costAttributionRepository.js';
import { __setAiSmsFetchForTest } from '../src/server/aiSmsService.js';
import { checkAiBudget, resolveModelForTask } from '../src/server/aiCostService.js';
import {
  __clearPiiPolicyCacheForTest,
  DEFAULT_PII_POLICY,
  redactForLog,
  redactRecord,
  redactText,
} from '../src/server/piiRedaction.js';
import { usagePeriodFor } from '../src/server/usageMetering.js';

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

const headersFor = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});
const admin = () => headersFor('test-admin-token');
const manager = () => headersFor('manager-token');
const sdr = () => headersFor('sdr-token');
const org2 = () => headersFor('org2-token');

async function call(base: string, method: string, pathName: string, headers: any, body?: any) {
  const res = await fetch(`${base}${pathName}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let parsed: any = {};
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

const ENV_KEYS = [
  'COST_PER_SMS_SEGMENT_USD', 'COST_PER_AI_CALL_MINUTE_USD',
  'COST_PER_AI_TOKEN_USD', 'COST_PER_EMAIL_USD',
  'AI_MODEL_DEFAULT', 'AI_MODEL_SMS_DRAFT',
  'AI_SMS_PROVIDER_URL', 'AI_SMS_PROVIDER_API_KEY', 'AI_SMS_PROVIDER_NAME',
  'COMPLIANCE_QUIET_HOURS_START', 'COMPLIANCE_QUIET_HOURS_END',
];
function snapshotEnv() {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.COMPLIANCE_QUIET_HOURS_START = '8';
  process.env.COMPLIANCE_QUIET_HOURS_END = '8';
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    __setAiSmsFetchForTest(null);
  };
}

const periodKey = () => usagePeriodFor(new Date()).key;

async function setup() {
  __resetInMemoryTestState();
  __resetMemoryLeadManagementForTest();
  __resetMemoryCallingForTest();
  __resetMemoryCostAttributionForTest();
  __clearPiiPolicyCacheForTest();
  __resetMemoryAuditForTest();
  __resetMemorySendersForTest();
  __resetMemoryBillingForTest();
  __resetMemoryUsageForTest();
  __resetInMemoryJobStoreForTest();
  setupTestAuth({
    extraUsers: [
      { token: 'manager-token', id: 2, uid: 'uid-s6a-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-s6a-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-s6a-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  const leadA: any = await createDbLead({
    lead_id: 'S6A-A', business_name: 'Alpha Roofing', contact_name: 'Ann Example',
    city: 'Portland', state: 'OR', niche: 'Roofing',
    phone: '(503) 555-0101', email: 'ann@alpha.test',
    pipeline_stage: 'Contacted', lead_source: 'Website',
  }, undefined, { organizationId: 1 });
  const leadB: any = await createDbLead({
    lead_id: 'S6A-B', business_name: 'Beta Plumbing', contact_name: 'Bob Example',
    city: 'Salem', state: 'OR', niche: 'Plumbing',
    phone: '(503) 555-0102', email: 'bob@beta.test',
    pipeline_stage: 'Won', lead_source: 'Referral', estimated_retainer: 500,
  }, undefined, { organizationId: 1 });
  const leadOrg2: any = await createDbLead({
    lead_id: 'S6A-C', business_name: 'Other Org Co', contact_name: 'Ollie',
    city: 'Salem', state: 'OR', phone: '(503) 555-0199',
    email: 'ollie@other.test', pipeline_stage: 'New Lead',
  }, undefined, { organizationId: 2 });
  return { leadA, leadB, leadOrg2 };
}

async function meter(org: number, metric: any, quantity: number, key: string, metadata?: any) {
  return recordUsage({
    organizationId: org, metric, quantity, periodKey: periodKey(),
    sourceType: 'test', sourceId: key, idempotencyKey: key,
    metadata: metadata ?? null, occurredAt: new Date(),
  });
}

test('MCA-044 ledger derives from real metering; unrated metric cost is unknown, resync idempotent', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    process.env.COST_PER_SMS_SEGMENT_USD = '0.01';
    // ai_tokens rate deliberately unconfigured.
    await meter(1, USAGE_METRICS.SMS_SEGMENT, 100, 'sms:1', { provider: 'telnyx' });
    await meter(1, USAGE_METRICS.AI_TOKENS, 5000, 'tok:1',
      { provider: 'test-provider', model: 'model-x', agentKey: 'sophia' });
    await meter(2, USAGE_METRICS.SMS_SEGMENT, 999, 'sms:org2');

    await withServer(async (base) => {
      const res = await call(base, 'GET', '/api/ai-cost/ledger', manager());
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.entryCount, 2);
      assert.equal(res.body.totalCostUsd, 1); // 100 × $0.01; tokens excluded
      assert.equal(res.body.costComplete, false);
      assert.deepEqual(res.body.unratedMetrics, ['ai_tokens']);
      assert.match(res.body.note, /Partial cost/);
      const tokenEntry = res.body.entries.find((e: any) => e.metric === 'ai_tokens');
      assert.equal(tokenEntry.costUsd, null);
      assert.equal(tokenEntry.unitRateUsd, null);
      assert.equal(tokenEntry.rateSource, 'unconfigured');
      assert.equal(tokenEntry.provider, 'test-provider');
      assert.equal(tokenEntry.model, 'model-x');
      assert.equal(tokenEntry.agentKey, 'sophia');
      assert.ok(tokenEntry.usageRecordId > 0);
      const smsEntry = res.body.entries.find((e: any) => e.metric === 'sms_segment');
      assert.equal(smsEntry.model, null); // unreported, never guessed
      assert.equal(smsEntry.rateSource, 'env:COST_PER_SMS_SEGMENT_USD');

      // Resync does not duplicate entries.
      const again = await call(base, 'GET', '/api/ai-cost/ledger', manager());
      assert.equal(again.body.entryCount, 2);

      // Cross-org isolation: org 2 sees only its own metering.
      const other = await call(base, 'GET', '/api/ai-cost/ledger', org2());
      assert.equal(other.body.entryCount, 1);
      assert.equal(other.body.totalCostUsd, 9.99);

      // SDR cannot read cost.
      const denied = await call(base, 'GET', '/api/ai-cost/ledger', sdr());
      assert.equal(denied.status, 403);
    });

    // No rates at all: total unknown, quantities still real.
    delete process.env.COST_PER_SMS_SEGMENT_USD;
    await withServer(async (base) => {
      const res = await call(base, 'GET', '/api/ai-cost/ledger', manager());
      assert.equal(res.body.totalCostUsd, null);
      assert.match(res.body.note, /cost is unknown/);
      const sms = res.body.byMetric.find((m: any) => m.metric === 'sms_segment');
      assert.equal(sms.quantity, 100);
      assert.equal(sms.costUsd, null);
    });
  } finally {
    restore();
  }
});

test('MCA-044 budget alert + block (AI only), alert-only allows, unverifiable fails closed', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    process.env.COST_PER_SMS_SEGMENT_USD = '0.01';
    await meter(1, USAGE_METRICS.SMS_SEGMENT, 90, 'sms:budget'); // $0.90

    const actor = { userId: 2, email: 'manager@org1.test', role: 'SALES_MANAGER' };
    const ctx = { ip: null, userAgent: null };

    // No budget: allowed (grandfathered legacy org never locked out).
    assert.equal((await checkAiBudget({ organizationId: 1, action: 'test' })).allowed, true);

    await withServer(async (base) => {
      const created = await call(base, 'POST', '/api/ai-cost/budgets', manager(), {
        name: 'Monthly AI', monthlyLimitUsd: 1, alertThresholdPercent: 80,
        enforcement: 'block_ai',
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const status = created.body.budgets[0];
      assert.equal(status.state, 'alert'); // 90% >= 80%
      assert.equal(status.percentUsed, 90);
      assert.ok(created.body.alerts.length >= 1, 'threshold alert recorded');

      // Still under the limit: AI allowed.
      assert.equal((await checkAiBudget({ organizationId: 1, action: 'test', actor, ctx })).allowed, true);

      // Push spend over the limit.
      await meter(1, USAGE_METRICS.SMS_SEGMENT, 20, 'sms:budget2'); // +$0.20 = $1.10
      const decision = await checkAiBudget({ organizationId: 1, action: 'ai_sms.draft.generate', actor, ctx });
      assert.equal(decision.allowed, false);
      assert.equal(decision.code, 'AI_BUDGET_EXCEEDED');
      const audit = await getAuditStore().list(1, { action: 'ai_budget.block' });
      assert.ok(audit.total >= 1, 'budget block audited');
      assert.equal(audit.entries[0].outcome, 'denied');

      // Org 2 has no budget: unaffected.
      assert.equal((await checkAiBudget({ organizationId: 2, action: 'test' })).allowed, true);
      const org2Budgets = await call(base, 'GET', '/api/ai-cost/budgets', org2());
      assert.equal(org2Budgets.body.budgets.length, 0);

      // Archiving the blocking budget re-allows AI.
      const budgetId = status.budget.id;
      const archived = await call(base, 'DELETE', `/api/ai-cost/budgets/${budgetId}`, manager());
      assert.equal(archived.status, 200);
      assert.equal((await checkAiBudget({ organizationId: 1, action: 'test' })).allowed, true);

      // Alert-only budget never blocks, even exceeded.
      await call(base, 'POST', '/api/ai-cost/budgets', manager(), {
        name: 'Watch only', monthlyLimitUsd: 0.5, enforcement: 'alert_only',
      });
      assert.equal((await checkAiBudget({ organizationId: 1, action: 'test' })).allowed, true);
    });

    // Unverifiable: blocking budget + unrated usage fails closed.
    await setup();
    await meter(1, USAGE_METRICS.AI_TOKENS, 1000, 'tok:unrated');
    await withServer(async (base) => {
      await call(base, 'POST', '/api/ai-cost/budgets', manager(), {
        name: 'Monthly AI', monthlyLimitUsd: 100, enforcement: 'block_ai',
      });
      const decision = await checkAiBudget({ organizationId: 1, action: 'test', actor, ctx });
      assert.equal(decision.allowed, false);
      assert.equal(decision.code, 'AI_BUDGET_UNVERIFIABLE');
      const view = await call(base, 'GET', '/api/ai-cost/budgets', manager());
      assert.equal(view.body.budgets[0].state, 'unknown');
    });
  } finally {
    restore();
  }
});

test('MCA-044 budget gate blocks AI SMS draft generation before the provider is called', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA } = await setup();
    process.env.COST_PER_SMS_SEGMENT_USD = '1';
    await meter(1, USAGE_METRICS.SMS_SEGMENT, 5, 'sms:spend'); // $5
    const providerCalls: any[] = [];
    process.env.AI_SMS_PROVIDER_URL = 'https://ai-sms.example.test/draft';
    process.env.AI_SMS_PROVIDER_API_KEY = 'test-key';
    __setAiSmsFetchForTest((async (url: string, init: any) => {
      providerCalls.push(JSON.parse(init.body));
      return {
        ok: true, status: 200,
        json: async () => ({
          draftText: 'Hello. Sent by our AI assistant.', confidence: 0.9,
          intent: 'interest', knowledgeRefsUsed: [], model: 'model-x',
        }),
      };
    }) as any);

    await withServer(async (base) => {
      const modeRes = await call(base, 'PATCH', '/api/automation/ai-sms/settings', manager(), { mode: 'suggest' });
      assert.ok([200, 201].includes(modeRes.status), JSON.stringify(modeRes.body));
      await call(base, 'POST', '/api/ai-cost/budgets', manager(), {
        name: 'Tiny', monthlyLimitUsd: 1, enforcement: 'block_ai',
      });
      const res = await call(base, 'POST', '/api/automation/ai-sms/drafts', manager(), {
        leadId: leadA.id, inboundText: 'Interested, call me',
      });
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body.code, 'AI_BUDGET_EXCEEDED');
      assert.equal(providerCalls.length, 0, 'provider not called when budget blocks');
    });
  } finally {
    restore();
  }
});

test('MCA-044 redaction helpers mask copies; policy is per-org, audited, non-destructive', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA } = await setup();

    // Pure helpers with the default policy (phone/email, logs+prompts).
    const text = redactText(
      'Call Ann at (503) 555-0101 or ann@alpha.test about order 12345',
      DEFAULT_PII_POLICY, { contact_name: 'Ann' });
    assert.ok(!text.includes('555-0101'), text);
    assert.ok(!text.includes('ann@alpha.test'), text);
    assert.ok(text.includes('Ann'), 'name not redacted by default');
    assert.ok(text.includes('12345'), 'short numbers survive');

    const row = redactRecord(
      { 'Contact Phone Number': '+15035550101', 'Contact / Recipient Name': 'Ann Example', Note: 'mail ann@alpha.test' },
      { ...DEFAULT_PII_POLICY, fields: ['phone', 'email', 'contact_name'], applyToExports: true },
      'exports');
    assert.equal(row['Contact Phone Number'], '[redacted:phone]');
    assert.equal(row['Contact / Recipient Name'], '[redacted:contact_name]');
    assert.ok(!String(row.Note).includes('ann@alpha.test'));

    const logged = redactForLog(
      { phone: '+15035550101', detail: 'emailed ann@alpha.test' }, DEFAULT_PII_POLICY) as any;
    assert.equal(logged.phone, '[redacted:phone]');
    assert.ok(!logged.detail.includes('ann@alpha.test'));

    await withServer(async (base) => {
      const before = await call(base, 'GET', '/api/ai-cost/pii-policy', manager());
      assert.equal(before.body.policy.source, 'default');
      assert.equal(before.body.policy.applyToExports, false);

      const updated = await call(base, 'PUT', '/api/ai-cost/pii-policy', manager(), {
        fields: ['phone', 'email', 'contact_name', 'business_name', 'address'],
        applyToLogs: true, applyToExports: true, applyToPrompts: true,
        maskStyle: 'partial', isActive: true,
      });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      assert.equal(updated.body.policy.source, 'stored');
      const audit = await getAuditStore().list(1, { action: 'pii.policy.update' });
      assert.equal(audit.total, 1, 'policy change audited');

      // Org 2 still on the default policy.
      const other = await call(base, 'GET', '/api/ai-cost/pii-policy', org2());
      assert.equal(other.body.policy.source, 'default');

      // Stored lead data untouched by the policy.
      const stored: any = await getDbLeadById(leadA.id);
      assert.equal(stored.contactName, 'Ann Example');
      assert.ok(String(stored.phone).includes('555-0101'));
      assert.equal(stored.email, 'ann@alpha.test');

      // Invalid field rejected.
      const bad = await call(base, 'PUT', '/api/ai-cost/pii-policy', manager(), {
        fields: ['ssn'], applyToLogs: true, applyToExports: true,
        applyToPrompts: true, maskStyle: 'full',
      });
      assert.equal(bad.status, 400);
    });
  } finally {
    restore();
  }
});

test('MCA-044 AI prompt is a redacted copy; stored lead unchanged', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA } = await setup();
    const providerCalls: any[] = [];
    process.env.AI_SMS_PROVIDER_URL = 'https://ai-sms.example.test/draft';
    process.env.AI_SMS_PROVIDER_API_KEY = 'test-key';
    __setAiSmsFetchForTest((async (url: string, init: any) => {
      providerCalls.push(JSON.parse(init.body));
      return {
        ok: true, status: 200,
        json: async () => ({
          draftText: 'Hello. Sent by our AI assistant.', confidence: 0.9,
          intent: 'interest', knowledgeRefsUsed: [], model: 'model-x',
        }),
      };
    }) as any);

    await withServer(async (base) => {
      await call(base, 'PUT', '/api/ai-cost/pii-policy', manager(), {
        fields: ['phone', 'email', 'contact_name', 'business_name'],
        applyToLogs: true, applyToExports: false, applyToPrompts: true,
        maskStyle: 'full', isActive: true,
      });
      const settings = await call(base, 'GET', '/api/automation/ai-sms', manager());
      assert.equal(settings.status, 200, JSON.stringify(settings.body));
      const modeRes = await call(base, 'PATCH', '/api/automation/ai-sms/settings', manager(), { mode: 'suggest' });
      assert.ok([200, 201].includes(modeRes.status), JSON.stringify(modeRes.body));

      const res = await call(base, 'POST', '/api/automation/ai-sms/drafts', manager(), {
        leadId: leadA.id,
        inboundText: 'This is Ann Example, reach me at (503) 555-0101 or ann@alpha.test',
      });
      assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
      assert.equal(providerCalls.length, 1);
      const sent = JSON.stringify(providerCalls[0]);
      assert.ok(!sent.includes('Ann Example'), sent);
      assert.ok(!sent.includes('Alpha Roofing'), sent);
      assert.ok(!sent.includes('555-0101'), sent);
      assert.ok(!sent.includes('ann@alpha.test'), sent);
      assert.ok(sent.includes('[redacted:contact_name]'), sent);
      // Prompt trace stored on the draft is the redacted copy too.
      assert.ok(!String(res.body.draft.promptTrace).includes('Ann Example'));

      const stored: any = await getDbLeadById(leadA.id);
      assert.equal(stored.contactName, 'Ann Example');
      assert.equal(stored.email, 'ann@alpha.test');
    });
  } finally {
    restore();
  }
});

test('MCA-044 explicit redact-lead requires confirm + permission, is audited and org-scoped', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA, leadOrg2 } = await setup();
    await withServer(async (base) => {
      const noConfirm = await call(
        base, 'POST', `/api/ai-cost/leads/${leadA.id}/redact-pii`, manager(), {});
      assert.equal(noConfirm.status, 400);
      assert.equal(noConfirm.body.code, 'PII_REDACT_CONFIRM_REQUIRED');
      let stored: any = await getDbLeadById(leadA.id);
      assert.equal(stored.email, 'ann@alpha.test', 'nothing erased without confirm');

      const sdrDenied = await call(
        base, 'POST', `/api/ai-cost/leads/${leadA.id}/redact-pii`, sdr(),
        { confirm: 'REDACT_LEAD_PII' });
      assert.equal(sdrDenied.status, 403);

      const crossOrg = await call(
        base, 'POST', `/api/ai-cost/leads/${leadOrg2.id}/redact-pii`, manager(),
        { confirm: 'REDACT_LEAD_PII' });
      assert.equal(crossOrg.status, 404);

      const done = await call(
        base, 'POST', `/api/ai-cost/leads/${leadA.id}/redact-pii`, manager(),
        { confirm: 'REDACT_LEAD_PII' });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      stored = await getDbLeadById(leadA.id);
      assert.equal(stored.contactName, '[redacted:contact_name]');
      assert.equal(stored.email ?? null, null);
      assert.equal(stored.phone ?? null, null);
      assert.equal(stored.businessName, 'Alpha Roofing', 'business name left intact');
      const audit = await getAuditStore().list(1, { action: 'pii.lead.redact' });
      assert.equal(audit.total, 1);
      assert.ok(!JSON.stringify(audit.entries[0].newData).includes('ann@alpha.test'),
        'erased values never recorded in audit');
    });
  } finally {
    restore();
  }
});

test('MCA-044 model routing: org policy beats env, unavailable is honest', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    let resolved = await resolveModelForTask(1, 'sms_draft');
    assert.equal(resolved.source, 'unavailable');
    assert.equal(resolved.model, null);

    process.env.AI_MODEL_SMS_DRAFT = 'env-model';
    resolved = await resolveModelForTask(1, 'sms_draft');
    assert.equal(resolved.source, 'env');
    assert.equal(resolved.model, 'env-model');

    await withServer(async (base) => {
      const saved = await call(base, 'PUT', '/api/ai-cost/model-routing', manager(), {
        taskType: 'sms_draft', preferredProvider: 'test-provider', preferredModel: 'org-model',
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const view = await call(base, 'GET', '/api/ai-cost/model-routing', manager());
      const sms = view.body.resolved.find((r: any) => r.taskType === 'sms_draft');
      assert.equal(sms.source, 'org_policy');
      assert.equal(sms.model, 'org-model');
      // Org 2 has no policy: env applies there, org policy does not leak.
      const other = await call(base, 'GET', '/api/ai-cost/model-routing', org2());
      const otherSms = other.body.resolved.find((r: any) => r.taskType === 'sms_draft');
      assert.equal(otherSms.source, 'env');
    });
  } finally {
    restore();
  }
});

test('MCA-051 attribution funnel + cost-per-meeting known and unknown; campaign ROI honesty', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA, leadB } = await setup();
    // Reply from lead A, meeting booked for lead A.
    await insertInboxItem({
      id: null, organizationId: 1, conversationId: 1, leadId: leadA.id,
      channel: 'sms', direction: 'inbound', sourceType: 'test', sourceId: 'in-1',
      subject: null, body: 'Interested', status: null,
      occurredAt: new Date(), readAt: null, readByUserId: null,
      createdAt: null, updatedAt: null,
    });
    await insertCallDispositionRecord({
      id: null, organizationId: 1, leadId: leadA.id, inboundCallId: null,
      dialerItemId: null, disposition: 'appointment_booked', note: null,
      recordedByUserId: null, recordedByLabel: 'test',
      createdAt: new Date(), updatedAt: null,
    });
    // Campaign with both leads as recipients; no campaign-attributed
    // metering yet, so ROI must be unknown.
    const campaign = await insertCampaign({
      id: null, organizationId: 1, name: 'Spring push', channel: 'sms',
      status: 'completed', segmentId: null, audienceType: 'lead_ids',
      leadIds: [leadA.id, leadB.id], senderIdentityId: null,
      fromNumber: null, fromEmail: null, fromName: null, domainIdentityId: null,
      subject: null, messageTemplate: 'Hi', kind: 'marketing',
      scheduledAt: null, startedAt: null, completedAt: null,
      audienceCount: 2, eligibleCount: 2, blockedCount: 0, blockedReasons: {},
      idempotencyKey: null, createdByUserId: 2, createdAt: null, updatedAt: null,
    } as any);
    for (const lead of [leadA, leadB]) {
      await insertCampaignRecipient({
        id: null, organizationId: 1, campaignId: campaign!.id!, leadId: lead.id,
        channel: 'sms', destination: '+15035550101', status: 'sent',
        blockCode: null, blockReason: null, jobId: null, providerRef: null,
        outcomeAt: new Date(), createdAt: null, updatedAt: null,
      } as any);
    }

    // Unknown cost first: no rates configured.
    await meter(1, USAGE_METRICS.SMS_SEGMENT, 100, 'sms:attr');
    await withServer(async (base) => {
      const res = await call(base, 'GET', '/api/attribution', sdr());
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.funnel, {
        leads: 2, contacted: 2, replied: 1, meetings: 1, won: 1,
      });
      assert.equal(res.body.meetingsInPeriod, 1);
      assert.equal(res.body.costPerMeetingUsd, null);
      assert.match(res.body.costPerMeetingNote, /Cost unknown/);
      const website = res.body.bySource.find((s: any) => s.source === 'Website');
      assert.equal(website.meetings, 1);
      const camp = res.body.byCampaign[0];
      assert.equal(camp.sent, 2);
      assert.equal(camp.won, 1);
      assert.equal(camp.costUsd, null);
      assert.equal(camp.roi, null);
      assert.match(camp.roiNote, /Campaign cost unknown/);

      // Org 2 funnel is its own cohort only.
      const other = await call(base, 'GET', '/api/attribution', org2());
      assert.equal(other.body.funnel.leads, 1);
      assert.equal(other.body.funnel.meetings, 0);
    });

    // Rated cost: $1.00 / 1 meeting = $1.00 per meeting.
    process.env.COST_PER_SMS_SEGMENT_USD = '0.01';
    await withServer(async (base) => {
      const res = await call(base, 'GET', '/api/attribution', manager());
      assert.equal(res.body.cost.totalCostUsd, 1);
      assert.equal(res.body.costPerMeetingUsd, 1);
    });

    // Campaign-attributed metering makes campaign cost + ROI computable
    // (won lead estimated value is labelled an estimate).
    await meter(1, USAGE_METRICS.SMS_SEGMENT, 50, 'sms:campaign',
      { campaignId: String(campaign!.id) });
    await withServer(async (base) => {
      const res = await call(base, 'GET', '/api/attribution', manager());
      const camp = res.body.byCampaign[0];
      assert.equal(camp.costUsd, 0.5);
      assert.ok(camp.wonEstimatedValueUsd > 0);
      assert.ok(camp.roi != null && camp.roi > 0);
      assert.match(camp.roiNote, /estimated value/);
    });
  } finally {
    restore();
  }
});

test('MCA-051 report definitions + on-demand snapshot labelled not_sent, org-scoped', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    await withServer(async (base) => {
      const created = await call(base, 'POST', '/api/attribution/reports', manager(), {
        name: 'Monthly attribution', scheduleCron: '0 8 1 * *',
        recipients: ['ops@org1.test'],
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const definition = created.body.definitions[0];
      assert.match(definition.deliveryNote, /not_sent/);

      const badCron = await call(base, 'POST', '/api/attribution/reports', manager(), {
        name: 'Bad', scheduleCron: 'every day',
      });
      assert.equal(badCron.status, 400);

      const snapshot = await call(base, 'POST', '/api/attribution/reports/snapshot', manager(), {
        definitionId: definition.id,
      });
      assert.equal(snapshot.status, 201, JSON.stringify(snapshot.body));
      assert.equal(snapshot.body.snapshot.deliveryStatus, 'not_sent');
      assert.ok(snapshot.body.report.funnel);

      const list = await call(base, 'GET', '/api/attribution/reports', manager());
      assert.equal(list.body.snapshots.length, 1);
      assert.equal(list.body.snapshots[0].deliveryStatus, 'not_sent');

      // Cross-org: org 2 cannot snapshot org 1's definition or see it.
      const cross = await call(base, 'POST', '/api/attribution/reports/snapshot', org2(), {
        definitionId: definition.id,
      });
      assert.equal(cross.status, 404);
      const otherList = await call(base, 'GET', '/api/attribution/reports', org2());
      assert.equal(otherList.body.definitions.length, 0);
      assert.equal(otherList.body.snapshots.length, 0);

      const audit = await getAuditStore().list(1, { action: 'attribution.report_snapshot.generate' });
      assert.equal(audit.total, 1);
    });
  } finally {
    restore();
  }
});
