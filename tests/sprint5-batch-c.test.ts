import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  createDbLead,
  getDbLeadById,
  recordContactConsent,
} from '../src/db/repository.js';
import {
  __resetMemoryAuditForTest,
  __resetMemorySendersForTest,
  getAuditStore,
} from '../src/db/sprint2Repository.js';
import { __resetMemoryBillingForTest } from '../src/db/billingRepository.js';
import { __resetMemoryUsageForTest } from '../src/db/usageRepository.js';
import { __resetInMemoryJobStoreForTest, getJobStore } from '../src/db/jobQueueRepository.js';
import {
  __resetMemoryLeadManagementForTest,
  listLeadTagAssignments,
} from '../src/db/leadManagementRepository.js';
import {
  __resetMemoryCallingForTest,
  insertInboundCall,
  insertVoicemailMessage,
  listCallFollowupTasks,
} from '../src/db/callingRepository.js';
import { hasPermission } from '../src/utils/permissions.js';
import { __setAiSmsFetchForTest, qaSampled } from '../src/server/aiSmsService.js';
import { __setWorkflowFetchForTest } from '../src/server/workflowService.js';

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
const cs = () => headersFor('cs-token');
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
  return { status: res.status, body: parsed, headers: res.headers };
}

const ENV_KEYS = [
  'AI_SMS_PROVIDER_URL', 'AI_SMS_PROVIDER_API_KEY', 'AI_SMS_PROVIDER_NAME',
  'WORKFLOW_WEBHOOK_SIGNING_SECRET', 'WORKFLOW_WEBHOOK_TIMEOUT_MS',
  'COMPLIANCE_GATE_ENFORCE', 'COMPLIANCE_QUIET_HOURS_START',
  'COMPLIANCE_QUIET_HOURS_END', 'COMPLIANCE_MAX_PER_DAY',
  'COMPLIANCE_MAX_PER_WEEK', 'COMPLIANCE_MAX_ATTEMPTS',
  'EMAIL_PROVIDER_URL', 'EMAIL_PROVIDER_API_KEY', 'CRON_SECRET',
];
function snapshotEnv() {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  // Deterministic compliance: quiet-hours window disabled (start==end)
  // unless a test opts into a blocking window. Batch C enforces the
  // gate regardless of COMPLIANCE_GATE_ENFORCE.
  process.env.COMPLIANCE_QUIET_HOURS_START = '8';
  process.env.COMPLIANCE_QUIET_HOURS_END = '8';
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    __setAiSmsFetchForTest(null);
    __setWorkflowFetchForTest(null);
  };
}

async function setup() {
  __resetInMemoryTestState();
  __resetMemoryLeadManagementForTest();
  __resetMemoryCallingForTest();
  __resetMemoryAuditForTest();
  __resetMemorySendersForTest();
  __resetMemoryBillingForTest();
  __resetMemoryUsageForTest();
  __resetInMemoryJobStoreForTest();
  setupTestAuth({
    extraUsers: [
      { token: 'manager-token', id: 2, uid: 'uid-s5c-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-s5c-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'cs-token', id: 4, uid: 'uid-s5c-cs', email: 'cs@org1.test', role: 'CLIENT_SUCCESS', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-s5c-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  const leadA: any = await createDbLead({
    lead_id: 'S5C-A', business_name: 'Alpha Roofing', contact_name: 'Ann',
    city: 'Portland', state: 'OR', niche: 'Roofing',
    phone: '(503) 555-0101', email: 'ann@alpha.test',
    pipeline_stage: 'New Lead', assignedUserId: 3,
  }, undefined, { organizationId: 1 });
  const leadB: any = await createDbLead({
    lead_id: 'S5C-B', business_name: 'Beta Plumbing', contact_name: 'Bob',
    city: 'Salem', state: 'OR', niche: 'Plumbing',
    phone: '(503) 555-0102', email: 'bob@beta.test',
    pipeline_stage: 'New Lead', assignedUserId: 3,
  }, undefined, { organizationId: 1 });
  const leadOrg2: any = await createDbLead({
    lead_id: 'S5C-C', business_name: 'Other Org Co', contact_name: 'Ollie',
    city: 'Salem', state: 'OR', phone: '(503) 555-0199',
    email: 'ollie@other.test', pipeline_stage: 'New Lead',
  }, undefined, { organizationId: 2 });
  // Only lead A has SMS consent evidence.
  await recordContactConsent({
    phone: '+15035550101', organizationId: 1, leadId: leadA.id,
    channel: 'sms', status: 'granted', source: 'website form',
    capturedAt: new Date('2026-12-01T00:00:00Z'),
  } as any);
  return { leadA, leadB, leadOrg2 };
}

function mockAiProvider(response: any, calls?: any[]) {
  process.env.AI_SMS_PROVIDER_URL = 'https://ai-sms.example.test/draft';
  process.env.AI_SMS_PROVIDER_API_KEY = 'test-key';
  process.env.AI_SMS_PROVIDER_NAME = 'test-provider';
  __setAiSmsFetchForTest((async (url: string, init: any) => {
    calls?.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => response };
  }) as any);
}

async function smsJobs(org = 1) {
  const { jobs } = await getJobStore().listJobs(org, { limit: 200 });
  return jobs.filter((j) => j.jobType === 'sms');
}

test('MCA-045/047/048 migration batch C shape: 14 new tenant tables, FORCE RLS, additive', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'drizzle/0013_sprint5_calling_ai.sql'), 'utf8'
  );
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS "([a-z_]+)"/g)].map((m) => m[1]);
  assert.equal(tables.length, 43, tables.join(','));
  for (const t of [
    'ai_sms_settings', 'ai_sms_drafts', 'ai_sms_qa_samples',
    'sequences', 'sequence_steps', 'sequence_enrolments', 'sequence_step_runs',
    'inbox_conversations', 'inbox_items',
    'workflows', 'workflow_versions', 'workflow_runs', 'workflow_run_steps',
    'workflow_approvals',
  ]) {
    assert.ok(tables.includes(t), `missing ${t}`);
    assert.match(sql, new RegExp(`ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`DROP POLICY IF EXISTS "tenant_isolation" ON "${t}"`));
    const block = sql.slice(
      sql.indexOf(`CREATE TABLE IF NOT EXISTS "${t}"`),
      sql.indexOf(');', sql.indexOf(`CREATE TABLE IF NOT EXISTS "${t}"`))
    );
    assert.match(block, /"organization_id" integer NOT NULL/, `${t} org NOT NULL`);
  }
  assert.equal(/\bDROP TABLE\b/i.test(sql), false);
  // Idempotency / dedupe uniques.
  assert.match(sql, /"ai_sms_settings_org_uniq"/);
  assert.match(sql, /"inbox_items_org_source_uniq"/);
  assert.match(sql, /"inbox_conversations_org_lead_uniq"/);
  assert.match(sql, /"workflow_runs_org_idempotency_uniq"/);
  // Voicemail stays metadata-only: no audio column in inbox either.
  const inbox = sql.slice(
    sql.indexOf('CREATE TABLE IF NOT EXISTS "inbox_items"'),
    sql.indexOf(');', sql.indexOf('CREATE TABLE IF NOT EXISTS "inbox_items"'))
  );
  assert.equal(/audio|blob|download_url/.test(inbox), false);
});

test('MCA-045/047/048 permissions matrix', () => {
  assert.equal(hasPermission('SALES_MANAGER', 'automation.manage'), true);
  assert.equal(hasPermission('SALES_MANAGER', 'automation.use'), true);
  assert.equal(hasPermission('SDR', 'automation.use'), true);
  assert.equal(hasPermission('SDR', 'automation.manage'), false);
  assert.equal(hasPermission('CLIENT_SUCCESS', 'automation.use'), false);
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'automation.use'), false);
  assert.equal(qaSampled(1, 0), false);
  assert.equal(qaSampled(1, 100), true);
});

test('MCA-045 AI SMS off blocks, unconfigured unavailable, suggest has no send path', async () => {
  const restore = snapshotEnv();
  const { leadA } = await setup();
  const providerCalls: any[] = [];
  try {
    await withServer(async (base) => {
      // Client Success has no automation.use.
      const denied = await call(base, 'GET', '/api/automation/ai-sms', cs());
      assert.equal(denied.status, 403);

      // Default mode is off: generation blocked, recorded, provider untouched.
      mockAiProvider({
        draftText: 'Hi Ann. Sent by our AI assistant.',
        confidence: 0.95, intent: 'interest', model: 'test-model-1',
      }, providerCalls);
      const off = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'Interested, tell me more',
      });
      assert.equal(off.status, 403, JSON.stringify(off.body));
      assert.equal(off.body.code, 'AI_SMS_MODE_OFF');
      assert.equal(providerCalls.length, 0, 'provider never called while off');
      let view = await call(base, 'GET', '/api/automation/ai-sms', manager());
      assert.equal(view.body.settings.mode, 'off');
      assert.equal(view.body.drafts[0].status, 'blocked');
      assert.equal(view.body.drafts[0].draftText, null);

      // SDR cannot change governance settings.
      const sdrSettings = await call(base, 'PATCH', '/api/automation/ai-sms/settings', sdr(), {
        mode: 'auto',
      });
      assert.equal(sdrSettings.status, 403);

      // Suggest mode + unconfigured provider = unavailable, no fabrication.
      delete process.env.AI_SMS_PROVIDER_URL;
      delete process.env.AI_SMS_PROVIDER_API_KEY;
      const saved = await call(base, 'PATCH', '/api/automation/ai-sms/settings', manager(), {
        mode: 'suggest',
        knowledgeRefs: [{ id: 'pricing', title: 'Pricing page', url: 'https://example.com/pricing' }],
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.settings.configVersion, 2);
      const unavailable = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'What does it cost?',
      });
      assert.equal(unavailable.status, 201);
      assert.equal(unavailable.body.draft.status, 'unavailable');
      assert.equal(unavailable.body.draft.draftText, null);
      assert.equal(unavailable.body.providerConfigured, false);

      // Suggest mode + provider: draft with full trace, nothing queued.
      mockAiProvider({
        draftText: 'Hi Ann, happy to share pricing. Sent by our AI assistant.',
        confidence: 0.9, intent: 'pricing',
        knowledgeRefsUsed: ['pricing', 'invented-ref'],
        model: 'test-model-1',
      }, providerCalls);
      const suggested = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'What does it cost?',
      });
      assert.equal(suggested.status, 201, JSON.stringify(suggested.body));
      const draft = suggested.body.draft;
      assert.equal(draft.status, 'suggested');
      assert.equal(draft.intent, 'pricing');
      assert.equal(draft.confidencePercent, 90);
      assert.deepEqual(draft.knowledgeRefsUsed, ['pricing']);
      assert.deepEqual(draft.ungroundedRefs, ['invented-ref']);
      assert.equal(draft.model, 'test-model-1');
      assert.equal(draft.configVersion, 2);
      assert.match(draft.promptTrace, /Alpha Roofing/);
      assert.match(draft.promptTrace, /\[pricing\] Pricing page/);
      assert.equal((await smsJobs()).length, 0, 'suggest never queues');

      // Suggested drafts cannot be approved into a send.
      const decide = await call(
        base, 'POST', `/api/automation/ai-sms/drafts/${draft.id}/decide`, manager(),
        { decision: 'approve' });
      assert.equal(decide.status, 409);
      assert.equal(decide.body.code, 'AI_SMS_SUGGEST_NO_SEND');
      assert.equal((await smsJobs()).length, 0);
    });
  } finally {
    restore();
  }
});

test('MCA-045 approve mode parks, manager approve queues + QA sample, reject works', async () => {
  const restore = snapshotEnv();
  const { leadA } = await setup();
  try {
    await withServer(async (base) => {
      await call(base, 'PATCH', '/api/automation/ai-sms/settings', manager(), {
        mode: 'approve', qaSampleRatePercent: 100,
      });
      mockAiProvider({
        draftText: 'Hi Ann, Thursday works. Sent by our AI assistant.',
        confidence: 0.6, intent: 'scheduling', model: 'test-model-1',
      });
      const parked = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'Can we talk Thursday?',
      });
      assert.equal(parked.body.draft.status, 'pending_approval');
      assert.equal((await smsJobs()).length, 0, 'parked draft not queued');

      const sdrDecide = await call(
        base, 'POST', `/api/automation/ai-sms/drafts/${parked.body.draft.id}/decide`,
        sdr(), { decision: 'approve' });
      assert.equal(sdrDecide.status, 403, 'SDR cannot approve');

      const approved = await call(
        base, 'POST', `/api/automation/ai-sms/drafts/${parked.body.draft.id}/decide`,
        manager(), { decision: 'approve' });
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.equal(approved.body.draft.status, 'queued_approved');
      const jobs = await smsJobs();
      assert.equal(jobs.length, 1);
      assert.equal((jobs[0].payload as any).aiGenerated, true);
      assert.equal((jobs[0].payload as any).aiDisclosureIncluded, true);

      // QA sampled at 100% and reviewable.
      const view = await call(base, 'GET', '/api/automation/ai-sms', manager());
      assert.equal(view.body.qaSamples.length, 1);
      assert.equal(view.body.summary.qaPending, 1);
      const reviewed = await call(
        base, 'POST', `/api/automation/ai-sms/qa/${view.body.qaSamples[0].id}/review`,
        sdr(), { score: 4, notes: 'Good, disclosure present' });
      assert.equal(reviewed.status, 200);
      assert.equal(reviewed.body.sample.score, 4);

      // Reject path.
      const second = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'Hello again',
      });
      const rejected = await call(
        base, 'POST', `/api/automation/ai-sms/drafts/${second.body.draft.id}/decide`,
        manager(), { decision: 'reject', note: 'Tone off' });
      assert.equal(rejected.body.draft.status, 'rejected');
      assert.equal((await smsJobs()).length, 1, 'reject queues nothing');

      // Cross-org: org2 cannot decide org1 draft; org2 settings independent.
      const cross = await call(
        base, 'POST', `/api/automation/ai-sms/drafts/${second.body.draft.id}/decide`,
        org2(), { decision: 'approve' });
      assert.equal(cross.status, 404);
      const org2View = await call(base, 'GET', '/api/automation/ai-sms', org2());
      assert.equal(org2View.body.settings.mode, 'off');
      assert.equal(org2View.body.drafts.length, 0);
    });
  } finally {
    restore();
  }
});

test('MCA-045 auto mode: threshold, consent, compliance and disclosure gates all park', async () => {
  const restore = snapshotEnv();
  const { leadA, leadB } = await setup();
  try {
    await withServer(async (base) => {
      await call(base, 'PATCH', '/api/automation/ai-sms/settings', manager(), {
        mode: 'auto', autoConfidenceThresholdPercent: 85, qaSampleRatePercent: 0,
      });

      // Below threshold parks.
      mockAiProvider({
        draftText: 'Hi Ann. Sent by our AI assistant.',
        confidence: 0.5, intent: 'interest', model: 'm',
      });
      const low = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'Maybe',
      });
      assert.equal(low.body.draft.status, 'pending_approval');
      assert.equal(low.body.draft.parkReason, 'below_confidence_threshold');
      assert.equal((await smsJobs()).length, 0);

      // Missing disclosure parks even at high confidence.
      mockAiProvider({
        draftText: 'Hi Ann, no disclosure here.',
        confidence: 0.99, intent: 'interest', model: 'm',
      });
      const noDisclosure = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'Yes',
      });
      assert.equal(noDisclosure.body.draft.status, 'pending_approval');
      assert.equal(noDisclosure.body.draft.parkReason, 'ai_disclosure_missing');
      assert.equal((await smsJobs()).length, 0);

      // No consent (lead B) parks with the consent code.
      mockAiProvider({
        draftText: 'Hi Bob. Sent by our AI assistant.',
        confidence: 0.99, intent: 'interest', model: 'm',
      });
      const noConsent = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadB.id, inboundText: 'Yes',
      });
      assert.equal(noConsent.body.draft.status, 'pending_approval');
      assert.equal(noConsent.body.draft.gateCode, 'CONSENT_REQUIRED');
      assert.equal((await smsJobs()).length, 0);

      // Compliance: quiet hours always block auto (env flag off here).
      process.env.COMPLIANCE_QUIET_HOURS_START = '0';
      process.env.COMPLIANCE_QUIET_HOURS_END = '24';
      mockAiProvider({
        draftText: 'Hi Ann. Sent by our AI assistant.',
        confidence: 0.99, intent: 'interest', model: 'm',
      });
      const quiet = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'Yes please',
      });
      assert.equal(quiet.body.draft.status, 'pending_approval');
      assert.equal(quiet.body.draft.gateCode, 'QUIET_HOURS');
      assert.equal((await smsJobs()).length, 0, 'auto never bypasses quiet hours');
      // Manager approval also cannot bypass the compliance gate.
      const approveQuiet = await call(
        base, 'POST', `/api/automation/ai-sms/drafts/${quiet.body.draft.id}/decide`,
        manager(), { decision: 'approve' });
      assert.equal(approveQuiet.status, 403);
      assert.equal(approveQuiet.body.code, 'QUIET_HOURS');
      process.env.COMPLIANCE_QUIET_HOURS_START = '8';
      process.env.COMPLIANCE_QUIET_HOURS_END = '8';

      // Frequency cap blocks too.
      process.env.COMPLIANCE_MAX_PER_DAY = '0';
      const capped = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'Yes please',
      });
      assert.equal(capped.body.draft.gateCode, 'FREQUENCY_CAP_DAILY');
      assert.equal((await smsJobs()).length, 0);
      delete process.env.COMPLIANCE_MAX_PER_DAY;

      // All gates pass: auto queues exactly one gated SMS job.
      const auto = await call(base, 'POST', '/api/automation/ai-sms/drafts', sdr(), {
        leadId: leadA.id, inboundText: 'Yes please',
      });
      assert.equal(auto.body.draft.status, 'queued_auto', JSON.stringify(auto.body));
      const jobs = await smsJobs();
      assert.equal(jobs.length, 1);
      assert.equal((jobs[0].payload as any).automationSource, 'ai_sms_queued_auto');
    });
  } finally {
    restore();
  }
});

test('MCA-047 sequences: enrol segment+leads, step gates, reply stops, call-task', async () => {
  const restore = snapshotEnv();
  const { leadA, leadB } = await setup();
  try {
    await withServer(async (base) => {
      // SDR cannot build sequences.
      const sdrCreate = await call(base, 'POST', '/api/automation/sequences', sdr(), {
        name: 'Nope', steps: [{ stepType: 'sms', config: { template: 'Hi' } }],
      });
      assert.equal(sdrCreate.status, 403);

      const created = await call(base, 'POST', '/api/automation/sequences', manager(), {
        name: 'Roofing follow-up',
        exitOnReply: true, exitOnOptOut: true,
        steps: [
          { stepType: 'sms', delayMinutes: 0, config: { template: 'Hi {{contactName}} from {{businessName}}' } },
          { stepType: 'call_task', delayMinutes: 1440, config: { taskTitle: 'Call {{businessName}}' } },
        ],
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const sequenceId = created.body.sequence.id;
      assert.equal(created.body.sequence.steps.length, 2);

      // Enrol both leads; duplicate enrolment skipped.
      const enrolled = await call(
        base, 'POST', `/api/automation/sequences/${sequenceId}/enrol`, sdr(),
        { leadIds: [leadA.id, leadB.id] });
      assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
      assert.equal(enrolled.body.enrolled, 2);
      const again = await call(
        base, 'POST', `/api/automation/sequences/${sequenceId}/enrol`, sdr(),
        { leadIds: [leadA.id] });
      assert.equal(again.body.enrolled, 0);
      assert.equal(again.body.skipped[0].reason, 'already_active');
      const enrolA = enrolled.body.enrolments.find((e: any) => e.leadId === leadA.id);
      const enrolB = enrolled.body.enrolments.find((e: any) => e.leadId === leadB.id);
      // Durable jobs exist per enrolment.
      const { jobs } = await getJobStore().listJobs(1, { limit: 100 });
      assert.equal(jobs.filter((j) => j.jobType === 'sequence_step').length, 2);

      // Step 1: lead A (consented) queues SMS; lead B blocks on consent.
      const advA = await call(
        base, 'POST', `/api/automation/sequences/enrolments/${enrolA.id}/advance`, sdr(), {});
      assert.equal(advA.body.enrolment.status, 'active');
      assert.equal(advA.body.enrolment.currentStepIndex, 1);
      assert.equal((await smsJobs()).length, 1);
      const advB = await call(
        base, 'POST', `/api/automation/sequences/enrolments/${enrolB.id}/advance`, sdr(), {});
      assert.equal(advB.body.enrolment.status, 'blocked');
      assert.equal(advB.body.enrolment.exitReason, 'CONSENT_REQUIRED');
      assert.equal((await smsJobs()).length, 1, 'blocked step queues nothing');

      // Reply stops lead A's sequence before the call-task step.
      const reply = await call(base, 'POST', '/api/automation/inbound-reply', sdr(), {
        leadId: leadA.id, channel: 'sms', body: 'Thanks, call me Friday',
        externalRef: 'test-reply-1',
      });
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      assert.equal(reply.body.exitedEnrolments, 1);
      const detail = await call(
        base, 'GET', `/api/automation/sequences/enrolments/${enrolA.id}`, sdr());
      assert.equal(detail.body.enrolment.status, 'exited');
      assert.equal(detail.body.enrolment.exitReason, 'reply_received');
      assert.equal((await listCallFollowupTasks(1)).length, 0, 'no call task after reply');

      // Segment enrolment + call-task completion path.
      const segment = await call(base, 'POST', '/api/lead-management/segments', admin(), {
        name: 'Portland', matchType: 'all',
        rules: [{ field: 'city', operator: 'eq', value: 'Portland' }],
      });
      assert.equal(segment.status, 201, JSON.stringify(segment.body));
      const taskSeq = await call(base, 'POST', '/api/automation/sequences', manager(), {
        name: 'Call only',
        steps: [{ stepType: 'call_task', delayMinutes: 0, config: { taskTitle: 'Call {{businessName}}' } }],
      });
      const segEnrol = await call(
        base, 'POST', `/api/automation/sequences/${taskSeq.body.sequence.id}/enrol`,
        manager(), { segmentId: segment.body.segment.id });
      assert.equal(segEnrol.body.enrolled, 1, JSON.stringify(segEnrol.body));
      const adv = await call(
        base, 'POST',
        `/api/automation/sequences/enrolments/${segEnrol.body.enrolments[0].id}/advance`,
        sdr(), {});
      assert.equal(adv.body.enrolment.status, 'completed');
      const tasks = await listCallFollowupTasks(1);
      assert.equal(tasks.length, 1);
      assert.match(tasks[0].title, /Alpha Roofing/);

      // Cross-org enrolment detail 404.
      const cross = await call(
        base, 'GET', `/api/automation/sequences/enrolments/${enrolA.id}`, org2());
      assert.equal(cross.status, 404);
    });
  } finally {
    restore();
  }
});

test('MCA-047 unified inbox: threading across channels, unread server counts, assignment, gated reply', async () => {
  const restore = snapshotEnv();
  const { leadA, leadB } = await setup();
  try {
    // Seed call + voicemail records for lead A (metadata only).
    const inbound = await insertInboundCall({
      id: null, organizationId: 1, callControlId: 'cc-inbox-1',
      callSessionId: null, callLegId: null,
      fromNumber: '+15035550101', toNumber: '+15035550201',
      leadId: leadA.id, agentId: null, status: 'completed',
      routingDecision: 'voicemail', routingReason: 'agent offline',
      ivrChoice: null, disposition: null, summary: null,
      transcriptStatus: 'none', durationSeconds: 42,
      sophiaConfigVersion: null,
      startedAt: new Date(Date.now() - 3600_000), answeredAt: null,
      endedAt: null, sourceEventId: null, createdAt: null, updatedAt: null,
    });
    await insertVoicemailMessage({
      id: null, organizationId: 1, inboundCallId: inbound!.id,
      leadId: leadA.id, fromNumber: '+15035550101', toNumber: '+15035550201',
      telnyxRecordingId: 'rec-1', callControlId: 'cc-inbox-1',
      durationSeconds: 42, status: 'new', transcriptStatus: 'stored',
      transcriptText: 'Please call me back about the roof.',
      transcriptProvider: 'test', taskId: null, notificationId: null,
      receivedAt: new Date(Date.now() - 3500_000),
      listenedAt: null, listenedByUserId: null, createdAt: null, updatedAt: null,
    });

    await withServer(async (base) => {
      // Inbound SMS reply creates unread item.
      const reply = await call(base, 'POST', '/api/automation/inbound-reply', sdr(), {
        leadId: leadA.id, channel: 'sms', body: 'Interested!',
        externalRef: 'inbox-sms-1',
      });
      assert.equal(reply.body.recorded, true);
      // Duplicate external ref is idempotent.
      const dup = await call(base, 'POST', '/api/automation/inbound-reply', sdr(), {
        leadId: leadA.id, channel: 'sms', body: 'Interested!',
        externalRef: 'inbox-sms-1',
      });
      assert.equal(dup.body.duplicate, true);

      const thread = await call(base, 'GET', `/api/automation/inbox/lead/${leadA.id}`, sdr());
      assert.equal(thread.status, 200, JSON.stringify(thread.body));
      const channels = thread.body.items.map((i: any) => i.channel);
      assert.ok(channels.includes('sms'), channels.join(','));
      assert.ok(channels.includes('call'), channels.join(','));
      assert.ok(channels.includes('voicemail'), channels.join(','));
      const vm = thread.body.items.find((i: any) => i.channel === 'voicemail');
      assert.match(vm.body, /call me back/);
      assert.ok(thread.body.conversation.unreadCount >= 3,
        `unread ${thread.body.conversation.unreadCount}`);

      const list = await call(base, 'GET', '/api/automation/inbox', sdr());
      assert.ok(list.body.totalUnread >= 3);
      assert.match(list.body.note, /server counts/);

      const conversationId = thread.body.conversation.id;
      // Assignment validates org membership.
      const badAssign = await call(
        base, 'PATCH', `/api/automation/inbox/${conversationId}/assign`, sdr(),
        { assignedUserId: 9999 });
      assert.equal(badAssign.status, 400);
      const assigned = await call(
        base, 'PATCH', `/api/automation/inbox/${conversationId}/assign`, sdr(),
        { assignedUserId: 3 });
      assert.equal(assigned.body.conversation.assignedUserId, 3);

      // Mark read zeroes the server count for this conversation.
      const read = await call(
        base, 'POST', `/api/automation/inbox/${conversationId}/read`, sdr(), {});
      assert.ok(read.body.marked >= 3);
      const after = await call(base, 'GET', `/api/automation/inbox/${conversationId}`, sdr());
      assert.equal(after.body.conversation.unreadCount, 0);

      // SMS reply queues through the gated sender (consented lead).
      const smsReply = await call(
        base, 'POST', `/api/automation/inbox/${conversationId}/reply`, sdr(),
        { channel: 'sms', content: 'Thanks Ann, calling Friday.' });
      assert.equal(smsReply.status, 200, JSON.stringify(smsReply.body));
      assert.equal(smsReply.body.queued, true);
      assert.equal((await smsJobs()).length, 1);

      // Lead B has no consent and no prior inbound: reply blocked.
      const threadB = await call(base, 'GET', `/api/automation/inbox/lead/${leadB.id}`, sdr());
      const blockedReply = await call(
        base, 'POST', `/api/automation/inbox/${threadB.body.conversation.id}/reply`,
        sdr(), { channel: 'sms', content: 'Hello Bob' });
      assert.equal(blockedReply.status, 403);
      assert.equal(blockedReply.body.code, 'CONSENT_REQUIRED');
      assert.equal((await smsJobs()).length, 1);

      // Email reply fails closed without a provider.
      const emailReply = await call(
        base, 'POST', `/api/automation/inbox/${conversationId}/reply`, sdr(),
        {
          channel: 'email', content: 'Details attached soon.',
          subject: 'Your roof', fromEmail: 'team@alpha.test',
        });
      assert.equal(emailReply.status, 503);
      assert.equal(emailReply.body.code, 'EMAIL_PROVIDER_NOT_CONFIGURED');

      // Cross-org thread access 404.
      const cross = await call(base, 'GET', `/api/automation/inbox/${conversationId}`, org2());
      assert.equal(cross.status, 404);
      const crossLead = await call(base, 'GET', `/api/automation/inbox/lead/${leadA.id}`, org2());
      assert.equal(crossLead.status, 404);
    });
  } finally {
    restore();
  }
});

async function createPublishedWorkflow(base: string, definition: any, name = 'WF') {
  const created = await call(base, 'POST', '/api/automation/workflows', manager(), {
    name, definition,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const workflow = created.body.workflow;
  const published = await call(
    base, 'POST',
    `/api/automation/workflows/${workflow.id}/versions/${workflow.versions[0].id}/publish`,
    manager(), {});
  assert.equal(published.status, 200, JSON.stringify(published.body));
  return workflow;
}

test('MCA-048 workflows: versioning publish/rollback, dry-run no effects, idempotent trigger', async () => {
  const restore = snapshotEnv();
  const { leadA } = await setup();
  try {
    await withServer(async (base) => {
      const tag = await call(base, 'POST', '/api/lead-management/tags', manager(), {
        name: 'Workflow VIP',
      });
      assert.equal(tag.status, 201, JSON.stringify(tag.body));
      const tagId = tag.body.tag.id;

      const workflow = await createPublishedWorkflow(base, {
        trigger: { type: 'lead_created', config: {} },
        conditions: [{ field: 'city', operator: 'eq', value: 'Portland' }],
        actions: [
          { type: 'add_tag', config: { tagId } },
          { type: 'create_task', config: { taskTitle: 'Welcome {{businessName}}' } },
        ],
      }, 'New Portland lead');

      // Dry-run: evaluates + plans, zero effects.
      const dry = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'lead_created', leadId: leadA.id, dryRun: true,
        workflowId: workflow.id, idempotencyKey: 'dry-1', context: {},
      });
      assert.equal(dry.status, 201, JSON.stringify(dry.body));
      const dryRunId = dry.body.runs[0].run.id;
      const dryExec = await call(
        base, 'POST', `/api/automation/workflows/runs/${dryRunId}/execute`, sdr(), {});
      assert.equal(dryExec.body.run.status, 'dry_run_completed');
      assert.equal(dryExec.body.run.result.matched, true);
      assert.equal(dryExec.body.run.result.plannedActions.length, 2);
      assert.equal(dryExec.body.steps.every((s: any) => s.status === 'planned'), true);
      assert.equal((await listLeadTagAssignments(1)).length, 0, 'dry-run applied no tag');
      assert.equal((await listCallFollowupTasks(1)).length, 0, 'dry-run created no task');

      // Real run applies internal actions exactly once (idempotent emit).
      const emit = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'lead_created', leadId: leadA.id,
        workflowId: workflow.id, idempotencyKey: 'real-1', context: {},
      });
      const runId = emit.body.runs[0].run.id;
      const dupEmit = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'lead_created', leadId: leadA.id,
        workflowId: workflow.id, idempotencyKey: 'real-1', context: {},
      });
      assert.equal(dupEmit.body.runs[0].duplicate, true);
      assert.equal(dupEmit.body.runs[0].run.id, runId);
      const exec = await call(
        base, 'POST', `/api/automation/workflows/runs/${runId}/execute`, sdr(), {});
      assert.equal(exec.body.run.status, 'completed', JSON.stringify(exec.body));
      assert.equal((await listLeadTagAssignments(1)).length, 1);
      assert.equal((await listCallFollowupTasks(1)).length, 1);
      // Re-execute is a no-op.
      const reExec = await call(
        base, 'POST', `/api/automation/workflows/runs/${runId}/execute`, sdr(), {});
      assert.equal(reExec.body.run.status, 'completed');
      assert.equal((await listCallFollowupTasks(1)).length, 1);

      // Versioning: draft v2, publish supersedes v1, rollback re-publishes v1.
      const draft2 = await call(
        base, 'POST', `/api/automation/workflows/${workflow.id}/versions`, manager(), {
          definition: {
            trigger: { type: 'lead_created', config: {} },
            conditions: [],
            actions: [{ type: 'set_stage', config: { stage: 'Contacted' } }],
          },
        });
      assert.equal(draft2.status, 201);
      assert.equal(draft2.body.version.version, 2);
      // Published v1 is immutable.
      const view1 = await call(base, 'GET', '/api/automation/workflows', manager());
      const v1 = view1.body.workflows[0].versions.find((v: any) => v.version === 1);
      const mutatePublished = await call(
        base, 'PATCH', `/api/automation/workflows/${workflow.id}/versions/${v1.id}`,
        manager(), {
          definition: {
            trigger: { type: 'lead_created', config: {} }, conditions: [],
            actions: [{ type: 'create_task', config: {} }],
          },
        });
      assert.equal(mutatePublished.status, 409);
      assert.equal(mutatePublished.body.code, 'WORKFLOW_VERSION_IMMUTABLE');

      await call(
        base, 'POST',
        `/api/automation/workflows/${workflow.id}/versions/${draft2.body.version.id}/publish`,
        manager(), {});
      let view = await call(base, 'GET', '/api/automation/workflows', manager());
      assert.equal(view.body.workflows[0].publishedVersion, 2);
      assert.equal(
        view.body.workflows[0].versions.find((v: any) => v.version === 1).status,
        'superseded');
      await call(
        base, 'POST', `/api/automation/workflows/${workflow.id}/versions/${v1.id}/publish`,
        manager(), {});
      view = await call(base, 'GET', '/api/automation/workflows', manager());
      assert.equal(view.body.workflows[0].publishedVersion, 1, 'rollback restored v1');

      // Conditions not met: no actions.
      const noMatch = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'stage_changed', leadId: leadA.id,
        workflowId: workflow.id, idempotencyKey: 'wrong-trigger',
        context: { toStage: 'Contacted' },
      });
      assert.equal(noMatch.body.runs.length, 0);
      assert.match(noMatch.body.skipped[0].reason, /trigger is lead_created/);

      // Cross-org run detail 404.
      const cross = await call(base, 'GET', `/api/automation/workflows/runs/${runId}`, org2());
      assert.equal(cross.status, 404);
    });
  } finally {
    restore();
  }
});

test('MCA-048 external actions: approval parks + approve queues, gates mode blocks, webhook signed/fail-closed', async () => {
  const restore = snapshotEnv();
  const { leadA, leadB } = await setup();
  try {
    await withServer(async (base) => {
      // Approval-mode SMS: parks, SDR cannot decide, manager approve queues.
      const approvalWf = await createPublishedWorkflow(base, {
        trigger: { type: 'reply_received', config: {} },
        conditions: [{ field: 'reply_text', operator: 'contains', value: 'price' }],
        actions: [
          { type: 'send_sms', config: { template: 'Pricing soon {{contactName}}', approvalMode: 'approval' } },
        ],
      }, 'Price reply');
      const emit = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'reply_received', leadId: leadA.id, workflowId: approvalWf.id,
        idempotencyKey: 'price-1', context: { channel: 'sms', body: 'What is the price?' },
      });
      const runId = emit.body.runs[0].run.id;
      const exec = await call(
        base, 'POST', `/api/automation/workflows/runs/${runId}/execute`, sdr(), {});
      assert.equal(exec.body.run.status, 'awaiting_approval');
      assert.equal((await smsJobs()).length, 0, 'nothing queued before approval');
      const approvalId = exec.body.approvals[0].id;
      const sdrDecide = await call(
        base, 'POST', `/api/automation/workflows/approvals/${approvalId}/decide`,
        sdr(), { decision: 'approve' });
      assert.equal(sdrDecide.status, 403);
      const approved = await call(
        base, 'POST', `/api/automation/workflows/approvals/${approvalId}/decide`,
        manager(), { decision: 'approve' });
      assert.equal(approved.body.executed, true, JSON.stringify(approved.body));
      assert.equal((await smsJobs()).length, 1);
      // Resume completes the run.
      const resumed = await call(
        base, 'POST', `/api/automation/workflows/runs/${runId}/execute`, sdr(), {});
      assert.equal(resumed.body.run.status, 'completed');

      // Reject path fails the run, queues nothing.
      const emit2 = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'reply_received', leadId: leadA.id, workflowId: approvalWf.id,
        idempotencyKey: 'price-2', context: { channel: 'sms', body: 'price please' },
      });
      const run2 = emit2.body.runs[0].run.id;
      const exec2 = await call(
        base, 'POST', `/api/automation/workflows/runs/${run2}/execute`, sdr(), {});
      const rejected = await call(
        base, 'POST',
        `/api/automation/workflows/approvals/${exec2.body.approvals[0].id}/decide`,
        manager(), { decision: 'reject' });
      assert.equal(rejected.body.executed, false);
      const detail2 = await call(base, 'GET', `/api/automation/workflows/runs/${run2}`, sdr());
      assert.equal(detail2.body.run.status, 'failed');
      assert.equal((await smsJobs()).length, 1);

      // Gates-mode SMS to a non-consented lead blocks at execution.
      const gatesWf = await createPublishedWorkflow(base, {
        trigger: { type: 'lead_created', config: {} },
        conditions: [],
        actions: [
          { type: 'send_sms', config: { template: 'Hello', approvalMode: 'gates' } },
        ],
      }, 'Gates SMS');
      const emitB = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'lead_created', leadId: leadB.id, workflowId: gatesWf.id,
        idempotencyKey: 'gates-b', context: {},
      });
      const execB = await call(
        base, 'POST', `/api/automation/workflows/runs/${emitB.body.runs[0].run.id}/execute`,
        sdr(), {});
      assert.equal(execB.body.run.status, 'failed');
      assert.equal(execB.body.steps[0].status, 'blocked');
      assert.match(execB.body.run.error, /consent/i);
      assert.equal((await smsJobs()).length, 1, 'gates mode never bypasses consent');

      // Webhook-out: fail-closed without signing secret.
      const webhookWf = await createPublishedWorkflow(base, {
        trigger: { type: 'stage_changed', config: { toStage: 'Won' } },
        conditions: [],
        actions: [
          { type: 'webhook_out', config: { url: 'https://hooks.example.com/mca', approvalMode: 'gates' } },
        ],
      }, 'Won webhook');
      const emitW = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'stage_changed', leadId: leadA.id, workflowId: webhookWf.id,
        idempotencyKey: 'won-1', context: { toStage: 'Won' },
      });
      const execW = await call(
        base, 'POST', `/api/automation/workflows/runs/${emitW.body.runs[0].run.id}/execute`,
        sdr(), {});
      assert.equal(execW.body.run.status, 'failed');
      assert.match(execW.body.run.error, /signing secret/i);

      // With secret: signed delivery, verifiable HMAC.
      process.env.WORKFLOW_WEBHOOK_SIGNING_SECRET = 'test-signing-secret';
      const deliveries: any[] = [];
      __setWorkflowFetchForTest((async (url: string, init: any) => {
        deliveries.push({ url: String(url), headers: init.headers, body: init.body });
        return { ok: true, status: 200, json: async () => ({}) };
      }) as any);
      const emitW2 = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'stage_changed', leadId: leadA.id, workflowId: webhookWf.id,
        idempotencyKey: 'won-2', context: { toStage: 'Won' },
      });
      const execW2 = await call(
        base, 'POST', `/api/automation/workflows/runs/${emitW2.body.runs[0].run.id}/execute`,
        sdr(), {});
      assert.equal(execW2.body.run.status, 'completed', JSON.stringify(execW2.body));
      assert.equal(deliveries.length, 1);
      const expected = 'sha256=' + crypto
        .createHmac('sha256', 'test-signing-secret')
        .update(deliveries[0].body).digest('hex');
      assert.equal(deliveries[0].headers['X-MCA-Signature'], expected);
      assert.equal(JSON.parse(deliveries[0].body).leadId, leadA.id);

      // Private webhook URLs refused at definition time.
      const badWebhook = await call(base, 'POST', '/api/automation/workflows', manager(), {
        name: 'SSRF attempt',
        definition: {
          trigger: { type: 'lead_created', config: {} }, conditions: [],
          actions: [{ type: 'webhook_out', config: { url: 'https://127.0.0.1/hook' } }],
        },
      });
      assert.equal(badWebhook.status, 400);
      assert.equal(badWebhook.body.code, 'WORKFLOW_WEBHOOK_URL_INVALID');
    });
  } finally {
    restore();
  }
});

test('MCA-047/048 reply webhook seam: sequence exit + workflow trigger + audit trail', async () => {
  const restore = snapshotEnv();
  const { leadA } = await setup();
  try {
    await withServer(async (base) => {
      const workflow = await createPublishedWorkflow(base, {
        trigger: { type: 'reply_received', config: { channel: 'sms' } },
        conditions: [],
        actions: [{ type: 'create_task', config: { taskTitle: 'Reply from {{businessName}}' } }],
      }, 'Reply task');
      const sequence = await call(base, 'POST', '/api/automation/sequences', manager(), {
        name: 'Follow-up',
        steps: [{ stepType: 'sms', delayMinutes: 60, config: { template: 'Checking in' } }],
      });
      await call(
        base, 'POST', `/api/automation/sequences/${sequence.body.sequence.id}/enrol`,
        sdr(), { leadIds: [leadA.id] });

      const reply = await call(base, 'POST', '/api/automation/inbound-reply', sdr(), {
        leadId: leadA.id, channel: 'sms', body: 'STOP',
        externalRef: 'stop-1',
      });
      assert.equal(reply.body.optOut, true);
      assert.equal(reply.body.exitedEnrolments, 1);
      assert.equal(reply.body.workflowRuns, 1, 'reply workflow emitted');

      const view = await call(base, 'GET', '/api/automation/workflows', manager());
      const run = view.body.runs.find((r: any) => r.workflowId === workflow.id);
      assert.ok(run, 'workflow run recorded');
      const exec = await call(
        base, 'POST', `/api/automation/workflows/runs/${run.id}/execute`, sdr(), {});
      assert.equal(exec.body.run.status, 'completed');
      assert.equal((await listCallFollowupTasks(1)).length, 1);

      // Audit trail covers the batch C transitions.
      const audit = await getAuditStore().list(1, { limit: 200 });
      const actions = audit.entries.map((a: any) => a.action);
      for (const expected of [
        'sequence.create', 'sequence.enrol', 'sequence.enrolment.exit',
        'workflow.create', 'workflow.version.publish', 'workflow.run.emit',
        'workflow.run.completed',
      ]) {
        assert.ok(actions.includes(expected), `missing audit ${expected}: ${actions.join(',')}`);
      }

      // Lead stage action + assign action through internal workflow.
      const stageWf = await createPublishedWorkflow(base, {
        trigger: { type: 'tag_added', config: {} },
        conditions: [],
        actions: [
          { type: 'set_stage', config: { stage: 'Contacted' } },
          { type: 'assign_lead', config: { assignedUserId: 2 } },
        ],
      }, 'Tag triage');
      const emit = await call(base, 'POST', '/api/automation/workflows/trigger', sdr(), {
        triggerType: 'tag_added', leadId: leadA.id, workflowId: stageWf.id,
        idempotencyKey: 'tag-1', context: { tagId: 1 },
      });
      const execStage = await call(
        base, 'POST', `/api/automation/workflows/runs/${emit.body.runs[0].run.id}/execute`,
        sdr(), {});
      assert.equal(execStage.body.run.status, 'completed', JSON.stringify(execStage.body));
      const leadAfter: any = await getDbLeadById(leadA.id);
      assert.equal(leadAfter.leadStatus, 'Contacted');
      assert.equal(leadAfter.assignedUserId, 2);
    });
  } finally {
    restore();
  }
});
