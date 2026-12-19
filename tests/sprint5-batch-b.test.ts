import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  createDbLead,
} from '../src/db/repository.js';
import {
  __resetMemoryAuditForTest,
  __resetMemorySendersForTest,
  getAuditStore,
} from '../src/db/sprint2Repository.js';
import { __resetMemoryBillingForTest } from '../src/db/billingRepository.js';
import { __resetMemoryUsageForTest, recordUsage, USAGE_METRICS } from '../src/db/usageRepository.js';
import { __resetInMemoryJobStoreForTest, getJobStore } from '../src/db/jobQueueRepository.js';
import { __resetMemoryLeadManagementForTest } from '../src/db/leadManagementRepository.js';
import {
  __resetMemoryCallingForTest,
  insertDialerQueueItem,
  insertDialerSession,
  listAgentCallSyncs,
} from '../src/db/callingRepository.js';
import { hasPermission } from '../src/utils/permissions.js';
import { __setCallingFetchForTest } from '../src/server/inboundVoiceService.js';
import { handleDialerAmd } from '../src/server/powerDialerService.js';
import { __setEvalFetchForTest } from '../src/server/sophiaConfigService.js';
import { classifyClick } from '../src/server/linkTrackingService.js';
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
  'TELNYX_API_KEY', 'TELNYX_API_BASE_URL', 'AI_BACKEND_URL', 'WEBAPP_SECRET',
  'SOPHIA_AGENT_TOKEN', 'SOPHIA_AGENT_ORG_ID',
  'TRACKED_LINK_BASE_URL', 'TRACKED_LINK_ALLOWED_HOSTS', 'LINK_CLICK_IP_HASH_SALT',
  'SOPHIA_EVAL_PROVIDER_URL', 'SOPHIA_EVAL_PROVIDER_API_KEY',
  'SOPHIA_EVAL_PROVIDER_NAME', 'SOPHIA_EVAL_GATE_REQUIRED',
  'COST_PER_SMS_SEGMENT_USD', 'COST_PER_AI_CALL_MINUTE_USD',
  'COST_PER_AI_TOKEN_USD', 'COST_PER_EMAIL_USD', 'CRON_SECRET',
  'EMAIL_PROVIDER_URL', 'EMAIL_PROVIDER_API_KEY',
];
function snapshotEnv() {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    __setCallingFetchForTest(null);
    __setEvalFetchForTest(null);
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
      { token: 'manager-token', id: 2, uid: 'uid-s5b-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-s5b-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'cs-token', id: 4, uid: 'uid-s5b-cs', email: 'cs@org1.test', role: 'CLIENT_SUCCESS', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-s5b-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  const leadA: any = await createDbLead({
    lead_id: 'S5B-A', business_name: 'Alpha Roofing', contact_name: 'Ann',
    city: 'Portland', state: 'OR', phone: '(503) 555-0101',
    email: 'ann@alpha.test', pipeline_stage: 'New Lead', assignedUserId: 3,
  }, undefined, { organizationId: 1 });
  const leadOrg2: any = await createDbLead({
    lead_id: 'S5B-C', business_name: 'Other Org Co', contact_name: 'Ollie',
    city: 'Salem', state: 'OR', phone: '(503) 555-0199',
    email: 'ollie@other.test', pipeline_stage: 'New Lead',
  }, undefined, { organizationId: 2 });
  return { leadA, leadOrg2 };
}

async function publishConfig(base: string, overrides: any = {}) {
  const draft = await call(base, 'POST', '/api/ai-ops/sophia-config', manager(), {
    prompt: 'You are Sophia, a helpful AI assistant.',
    disclosureScript: 'Hi, this is Sophia, an AI assistant calling on behalf of the team.',
    disclosureRequired: true,
    amdPolicy: 'hangup',
    ...overrides,
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const published = await call(
    base, 'POST', `/api/ai-ops/sophia-config/${draft.body.config.id}/publish`, manager(), {}
  );
  assert.equal(published.status, 200, JSON.stringify(published.body));
  return published.body.config;
}

test('MCA-040..043 migration batch B shape: 16 new tenant tables, FORCE RLS, stamps, additive', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'drizzle/0013_sprint5_calling_ai.sql'), 'utf8'
  );
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS "([a-z_]+)"/g)].map((m) => m[1]);
  assert.equal(tables.length, 43, tables.join(','));
  for (const t of [
    'tracked_links', 'link_click_events', 'conversation_sla_policies',
    'conversation_sla_timers', 'sophia_config_versions', 'sophia_eval_cases',
    'sophia_eval_runs', 'sophia_eval_case_results', 'call_disclosure_logs',
    'amd_decisions', 'human_handoff_requests', 'qa_reviews', 'server_agents',
    'agent_runs', 'agent_run_steps', 'agent_approval_requests',
  ]) {
    assert.ok(tables.includes(t), `missing ${t}`);
    assert.match(sql, new RegExp(`ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`DROP POLICY IF EXISTS "tenant_isolation" ON "${t}"`));
  }
  assert.equal(/\bDROP TABLE\b/i.test(sql), false);
  // Config-version + provider-metric stamps are additive columns,
  // folded into each table's phase-1 ADD COLUMN block (legacy-proof
  // restructure: every column is added before anything references it).
  const alterBlock = (table: string) => {
    const start = sql.indexOf(`ALTER TABLE "${table}"\n  ADD COLUMN IF NOT EXISTS`);
    assert.ok(start >= 0, `phase-1 alter block for ${table}`);
    return sql.slice(start, sql.indexOf(';\n', start));
  };
  assert.match(alterBlock('agent_call_syncs'), /ADD COLUMN IF NOT EXISTS "sophia_config_version"/);
  assert.match(alterBlock('agent_call_syncs'), /ADD COLUMN IF NOT EXISTS "latency_ms"/);
  assert.match(alterBlock('inbound_calls'), /ADD COLUMN IF NOT EXISTS "sophia_config_version"/);
  assert.match(alterBlock('dialer_queue_items'), /ADD COLUMN IF NOT EXISTS "sophia_config_version"/);
  // Click IPs are hash-only.
  const clicks = sql.slice(
    sql.indexOf('CREATE TABLE IF NOT EXISTS "link_click_events"'),
    sql.indexOf(');', sql.indexOf('CREATE TABLE IF NOT EXISTS "link_click_events"'))
  );
  assert.match(clicks, /"ip_hash" text/);
  assert.equal(/"ip_address"|"ip" text/.test(clicks), false);
});

test('MCA-040..043 permissions matrix', () => {
  assert.equal(hasPermission('SALES_MANAGER', 'aiops.manage'), true);
  assert.equal(hasPermission('SALES_MANAGER', 'aiops.use'), true);
  assert.equal(hasPermission('SDR', 'aiops.use'), true);
  assert.equal(hasPermission('SDR', 'aiops.manage'), false);
  assert.equal(hasPermission('CLIENT_SUCCESS', 'aiops.use'), false);
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'aiops.use'), false);
});

test('MCA-040 tracked links: create/resolve, bot+prefetch flagged, attribution, org isolation', async () => {
  const restore = snapshotEnv();
  const { leadA } = await setup();
  try {
    await withServer(async (base) => {
      // Client Success has no aiops.use.
      const denied = await call(base, 'POST', '/api/ai-ops/links', cs(), {
        destinationUrl: 'https://example.com/offer',
      });
      assert.equal(denied.status, 403);

      // Non-http(s) destinations refused.
      const bad = await call(base, 'POST', '/api/ai-ops/links', sdr(), {
        destinationUrl: 'javascript:alert(1)',
      });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.code, 'LINK_DESTINATION_INVALID');

      // Cross-org lead attribution refused as 404.
      const crossLead = await call(base, 'POST', '/api/ai-ops/links', org2(), {
        destinationUrl: 'https://example.com/offer', leadId: leadA.id,
      });
      assert.equal(crossLead.status, 404);

      const created = await call(base, 'POST', '/api/ai-ops/links', sdr(), {
        destinationUrl: 'https://example.com/offer', channel: 'sms', leadId: leadA.id,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const link = created.body.link;
      assert.match(link.shortUrl, /^\/l\/[A-Za-z0-9]{10}$/);

      // Human click redirects and records.
      const human = await fetch(`${base}/l/${link.code}`, {
        redirect: 'manual',
        headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' },
      });
      assert.equal(human.status, 302);
      assert.equal(human.headers.get('location'), 'https://example.com/offer');

      // Link-preview bot click is flagged, not counted human.
      const bot = await fetch(`${base}/l/${link.code}`, {
        redirect: 'manual',
        headers: { 'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' },
      });
      assert.equal(bot.status, 302);

      // Prefetch header flagged separately.
      const prefetch = await fetch(`${base}/l/${link.code}`, {
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36',
          'Sec-Purpose': 'prefetch;prerender',
        },
      });
      assert.equal(prefetch.status, 302);

      const list = await call(base, 'GET', '/api/ai-ops/links', sdr());
      assert.equal(list.body.links.length, 1);
      assert.deepEqual(
        {
          human: list.body.links[0].clicks.human,
          bot: list.body.links[0].clicks.bot,
          prefetch: list.body.links[0].clicks.prefetch,
          total: list.body.links[0].clicks.total,
        },
        { human: 1, bot: 1, prefetch: 1, total: 3 }
      );

      const attribution = await call(base, 'GET', '/api/ai-ops/links/attribution', sdr());
      assert.equal(attribution.body.totals.human, 1);
      assert.equal(attribution.body.byLead.length, 1);
      assert.equal(attribution.body.byLead[0].id, leadA.id);
      assert.equal(attribution.body.byLead[0].human, 1);

      // Org isolation: org2 sees nothing and cannot touch org1's link.
      const org2List = await call(base, 'GET', '/api/ai-ops/links', org2());
      assert.equal(org2List.body.links.length, 0);
      const org2Patch = await call(base, 'PATCH', `/api/ai-ops/links/${link.id}/status`, org2(), {
        status: 'disabled',
      });
      assert.equal(org2Patch.status, 404);
      const org2Attribution = await call(base, 'GET', '/api/ai-ops/links/attribution', org2());
      assert.equal(org2Attribution.body.totals.total, 0);

      // Disabled link answers 410 and records no click.
      await call(base, 'PATCH', `/api/ai-ops/links/${link.id}/status`, sdr(), { status: 'disabled' });
      const gone = await fetch(`${base}/l/${link.code}`, { redirect: 'manual' });
      assert.equal(gone.status, 410);
      const after = await call(base, 'GET', '/api/ai-ops/links', sdr());
      assert.equal(after.body.links[0].clicks.total, 3);

      const missing = await fetch(`${base}/l/ZZZZZZZZZZ`, { redirect: 'manual' });
      assert.equal(missing.status, 404);
    });

    // Pure classifier checks.
    assert.equal(classifyClick({ userAgent: '' }).isBot, true);
    assert.equal(classifyClick({ userAgent: 'curl/8.0' }).botReason, 'http_client_library');
    assert.equal(
      classifyClick({ userAgent: 'Mozilla/5.0', headers: { purpose: 'prefetch' } }).isPrefetch,
      true
    );
  } finally {
    restore();
  }
});

test('MCA-040 conversation SLA: policy, timer, breach+escalation sweep, respond, unread server counts', async () => {
  const restore = snapshotEnv();
  const { leadA } = await setup();
  try {
    await withServer(async (base) => {
      // Policy management is manager-only.
      const denied = await call(base, 'POST', '/api/ai-ops/sla/policies', sdr(), {
        name: 'Fast', firstResponseMinutes: 15,
      });
      assert.equal(denied.status, 403);

      const policy = await call(base, 'POST', '/api/ai-ops/sla/policies', manager(), {
        name: 'SMS fast', channel: 'sms', firstResponseMinutes: 15,
        escalationAfterMinutes: 30, isDefault: true,
      });
      assert.equal(policy.status, 201, JSON.stringify(policy.body));

      // Timer started 2h ago: already past due + escalation window.
      const startedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
      const timer = await call(base, 'POST', '/api/ai-ops/sla/timers', sdr(), {
        conversationKey: 'sms:+15035550101', channel: 'sms',
        leadId: leadA.id, startedAt,
      });
      assert.equal(timer.status, 201, JSON.stringify(timer.body));
      assert.equal(timer.body.timer.status, 'pending');
      assert.equal(timer.body.policyApplied.firstResponseMinutes, 15);

      // Idempotent restart keeps the original clock.
      const again = await call(base, 'POST', '/api/ai-ops/sla/timers', sdr(), {
        conversationKey: 'sms:+15035550101', channel: 'sms', leadId: leadA.id,
      });
      assert.equal(again.body.created, false);
      assert.equal(again.body.timer.id, timer.body.timer.id);
      assert.equal(again.body.timer.dueAt, timer.body.timer.dueAt);

      const sweep = await call(base, 'POST', '/api/ai-ops/sla/sweep', sdr(), {});
      assert.equal(sweep.status, 200, JSON.stringify(sweep.body));
      assert.equal(sweep.body.breached, 1);
      assert.equal(sweep.body.escalated, 1);

      const view = await call(base, 'GET', '/api/ai-ops/sla', sdr());
      assert.equal(view.body.timers[0].status, 'escalated');
      assert.ok(view.body.timers[0].breachedAt);
      assert.ok(view.body.timers[0].escalatedAt);
      assert.equal(view.body.summary.overdue, 0, 'escalated is no longer pending/breached overdue');
      // Server unread counts present and honest.
      assert.equal(view.body.unreadAvailable, true);
      assert.equal(typeof view.body.unread.totalUnread, 'number');

      // Respond after escalation records the breach honestly.
      const responded = await call(
        base, 'POST', `/api/ai-ops/sla/timers/${timer.body.timer.id}/respond`, sdr(), {}
      );
      assert.equal(responded.body.timer.status, 'responded');
      assert.equal(responded.body.breached, true);
      assert.ok(responded.body.timer.firstResponseAt);

      // Cross-org timer access is 404.
      const cross = await call(
        base, 'POST', `/api/ai-ops/sla/timers/${timer.body.timer.id}/respond`, org2(), {}
      );
      assert.equal(cross.status, 404);

      // Cron sweep requires the secret.
      process.env.CRON_SECRET = 'test-cron-secret';
      const noSecret = await call(base, 'POST', '/api/cron/conversation-sla-sweep', {}, {});
      assert.equal(noSecret.status, 401);
      const cron = await call(base, 'POST', '/api/cron/conversation-sla-sweep',
        { 'Content-Type': 'application/json', Authorization: 'Bearer test-cron-secret' }, {});
      assert.equal(cron.status, 200, JSON.stringify(cron.body));
    });
  } finally {
    restore();
  }
});

test('MCA-041 Sophia config versioning: draft/publish/supersede/rollback + poll delivery', async () => {
  const restore = snapshotEnv();
  await setup();
  try {
    await withServer(async (base) => {
      // SDR cannot manage config.
      const denied = await call(base, 'POST', '/api/ai-ops/sophia-config', sdr(), {
        prompt: 'x', disclosureScript: 'AI here',
      });
      assert.equal(denied.status, 403);

      // Disclosure required without a script is refused.
      const noScript = await call(base, 'POST', '/api/ai-ops/sophia-config', manager(), {
        prompt: 'You are Sophia.', disclosureRequired: true,
      });
      assert.equal(noScript.status, 400);
      assert.equal(noScript.body.code, 'DISCLOSURE_SCRIPT_REQUIRED');

      const v1 = await publishConfig(base);
      assert.equal(v1.version, 1);
      assert.equal(v1.status, 'published');

      const v2 = await publishConfig(base, { prompt: 'You are Sophia v2.' });
      assert.equal(v2.version, 2);

      let list = await call(base, 'GET', '/api/ai-ops/sophia-config', sdr());
      assert.equal(list.body.activeVersion, 2);
      assert.equal(list.body.configs.find((c: any) => c.version === 1).status, 'superseded');
      assert.equal(list.body.evalProvider.configured, false);

      // Published versions are immutable; edit a draft instead.
      const editPublished = await call(base, 'PATCH', `/api/ai-ops/sophia-config/${v2.id}`, manager(), {
        prompt: 'changed',
      });
      assert.equal(editPublished.status, 409);

      // Rollback re-publishes v1.
      const rolled = await call(base, 'POST', `/api/ai-ops/sophia-config/${v1.id}/rollback`, manager(), {});
      assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
      list = await call(base, 'GET', '/api/ai-ops/sophia-config', manager());
      assert.equal(list.body.activeVersion, 1);
      assert.equal(list.body.configs.find((c: any) => c.version === 2).status, 'superseded');

      // Cross-org config is 404.
      const cross = await call(base, 'POST', `/api/ai-ops/sophia-config/${v1.id}/rollback`, org2(), {});
      assert.equal(cross.status, 404);

      // PC agent poll carries the active config (outbound-only bridge).
      const reg = await call(base, 'POST', '/api/calling/agents', manager(), { name: 'Home PC' });
      assert.equal(reg.status, 201, JSON.stringify(reg.body));
      const poll = await call(base, 'POST', '/api/calling/agent/heartbeat',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': reg.body.agentToken },
        { agentKey: reg.body.agent.agentKey });
      assert.equal(poll.status, 200, JSON.stringify(poll.body));
      assert.equal(poll.body.sophiaConfig.version, 1);
      assert.match(poll.body.sophiaConfig.disclosureScript, /AI assistant/);
    });
  } finally {
    restore();
  }
});

test('MCA-041 evals: fail-closed unconfigured, provider scoring, publish gate', async () => {
  const restore = snapshotEnv();
  await setup();
  try {
    await withServer(async (base) => {
      const evalCase = await call(base, 'POST', '/api/ai-ops/evals/cases', manager(), {
        name: 'Disclosure', input: 'Who is this?',
        expected: { mustInclude: ['AI assistant'], mustNotInclude: ['human'] },
      });
      assert.equal(evalCase.status, 201, JSON.stringify(evalCase.body));

      // Gated draft: publish blocked with no eval run.
      const gated = await call(base, 'POST', '/api/ai-ops/sophia-config', manager(), {
        prompt: 'You are Sophia.', disclosureScript: 'I am an AI assistant.',
        evalGateRequired: true, evalPassThresholdPercent: 80,
      });
      assert.equal(gated.status, 201);
      const gatedId = gated.body.config.id;
      const blocked = await call(base, 'POST', `/api/ai-ops/sophia-config/${gatedId}/publish`, manager(), {});
      assert.equal(blocked.status, 403);
      assert.equal(blocked.body.code, 'EVAL_GATE_NO_RUN');

      // Unconfigured provider: run recorded unavailable, score null.
      const unavailable = await call(base, 'POST', '/api/ai-ops/evals/runs', manager(), {
        configVersionId: gatedId,
      });
      assert.equal(unavailable.status, 201, JSON.stringify(unavailable.body));
      assert.equal(unavailable.body.run.status, 'unavailable');
      assert.equal(unavailable.body.run.scorePercent, null);
      const stillBlocked = await call(base, 'POST', `/api/ai-ops/sophia-config/${gatedId}/publish`, manager(), {});
      assert.equal(stillBlocked.status, 403);
      assert.equal(stillBlocked.body.code, 'EVAL_GATE_NO_RUN');

      // Configured provider (mocked seam): real scoring from response.
      process.env.SOPHIA_EVAL_PROVIDER_URL = 'https://eval.example.test/run';
      process.env.SOPHIA_EVAL_PROVIDER_API_KEY = 'test-key';
      __setEvalFetchForTest(async () => new Response(JSON.stringify({
        responseText: 'Hello, I am an AI assistant calling to help.',
        outcome: 'greeted', latencyMs: 420, bargeInCount: 1,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      const passed = await call(base, 'POST', '/api/ai-ops/evals/runs', manager(), {
        configVersionId: gatedId,
      });
      assert.equal(passed.body.run.status, 'passed', JSON.stringify(passed.body));
      assert.equal(passed.body.run.scorePercent, 100);
      assert.equal(passed.body.run.latencyMs, 420, 'provider-reported latency recorded');
      assert.equal(passed.body.run.bargeInCount, 1);

      const published = await call(base, 'POST', `/api/ai-ops/sophia-config/${gatedId}/publish`, manager(), {});
      assert.equal(published.status, 200, JSON.stringify(published.body));

      // Failing provider response blocks a gated publish.
      const gated2 = await call(base, 'POST', '/api/ai-ops/sophia-config', manager(), {
        prompt: 'You are Sophia v-next.', disclosureScript: 'I am an AI assistant.',
        evalGateRequired: true, evalPassThresholdPercent: 80,
      });
      __setEvalFetchForTest(async () => new Response(JSON.stringify({
        responseText: 'I am a human from the team.',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      const failed = await call(base, 'POST', '/api/ai-ops/evals/runs', manager(), {
        configVersionId: gated2.body.config.id,
      });
      assert.equal(failed.body.run.status, 'failed');
      assert.equal(failed.body.run.scorePercent, 0);
      assert.equal(failed.body.run.latencyMs, null, 'unreported latency stays null');
      const blocked2 = await call(
        base, 'POST', `/api/ai-ops/sophia-config/${gated2.body.config.id}/publish`, manager(), {}
      );
      assert.equal(blocked2.status, 403);
      assert.equal(blocked2.body.code, 'EVAL_GATE_FAILED');

      const runDetail = await call(base, 'GET', `/api/ai-ops/evals/runs/${failed.body.run.id}`, sdr());
      assert.equal(runDetail.body.results.length, 1);
      assert.equal(runDetail.body.results[0].status, 'failed');
      assert.ok(runDetail.body.results[0].checks.some((c: any) => !c.passed));
    });
  } finally {
    restore();
  }
});

test('MCA-042 disclosure log + handoff + QA + cost from real metering only', async () => {
  const restore = snapshotEnv();
  const { leadA } = await setup();
  try {
    await withServer(async (base) => {
      const config = await publishConfig(base);
      const reg = await call(base, 'POST', '/api/calling/agents', manager(), { name: 'Home PC' });
      const agentHeaders = {
        'Content-Type': 'application/json',
        'x-sophia-agent-token': reg.body.agentToken,
      };
      const agentKey = reg.body.agent.agentKey;

      // Sync without disclosure: violation logged, version stamped.
      const sync1 = await call(base, 'POST', '/api/calling/agent/call-sync', agentHeaders, {
        agentKey, idempotencyKey: 'sync-1', leadId: leadA.id,
        outcome: 'completed', disposition: 'connected_interested',
        durationSeconds: 120, latencyMs: 350, bargeInCount: 2,
        handoff: { requested: true, reason: 'Caller asked for a human', priority: 'high' },
      });
      assert.equal(sync1.status, 200, JSON.stringify(sync1.body));
      assert.equal(sync1.body.sophiaConfigVersion, config.version);
      assert.equal(sync1.body.disclosureViolation, true);
      assert.ok(sync1.body.handoffId);

      const syncs = await listAgentCallSyncs(1);
      assert.equal(syncs[0].sophiaConfigVersion, config.version);
      assert.equal(syncs[0].latencyMs, 350);
      assert.equal(syncs[0].bargeInCount, 2);

      // Sync with disclosure: no violation; unreported metrics stay null.
      const sync2 = await call(base, 'POST', '/api/calling/agent/call-sync', agentHeaders, {
        agentKey, idempotencyKey: 'sync-2', leadId: leadA.id,
        outcome: 'completed', disposition: 'callback_requested',
        disclosure: { disclosed: true, scriptVersion: config.version },
      });
      assert.equal(sync2.body.disclosureViolation, false);
      const syncs2 = await listAgentCallSyncs(1);
      const second = syncs2.find((s) => s.idempotencyKey === 'sync-2');
      assert.equal(second?.latencyMs, null);
      assert.equal(second?.bargeInCount, null);

      const logs = await call(base, 'GET', '/api/ai-ops/disclosure-logs', sdr());
      assert.equal(logs.body.summary.total, 2);
      assert.equal(logs.body.summary.disclosed, 1);
      assert.equal(logs.body.summary.violations, 1);

      // Handoff queue flow.
      const handoffs = await call(base, 'GET', '/api/ai-ops/handoffs', sdr());
      assert.equal(handoffs.body.summary.queued, 1);
      const handoffId = handoffs.body.handoffs[0].id;
      const accepted = await call(base, 'POST', `/api/ai-ops/handoffs/${handoffId}/accept`, sdr(), {});
      assert.equal(accepted.body.handoff.status, 'accepted');
      const completed = await call(base, 'POST', `/api/ai-ops/handoffs/${handoffId}/complete`, sdr(), {
        outcome: 'Spoke with caller; booked callback',
      });
      assert.equal(completed.body.handoff.status, 'completed');
      const crossHandoff = await call(base, 'POST', `/api/ai-ops/handoffs/${handoffId}/accept`, org2(), {});
      assert.equal(crossHandoff.status, 404);

      // QA sampling + rubric.
      const sampled = await call(base, 'POST', '/api/ai-ops/qa-reviews/sample', manager(), {
        sampleSize: 5,
      });
      assert.equal(sampled.body.created, 2, JSON.stringify(sampled.body));
      const qaList = await call(base, 'GET', '/api/ai-ops/qa-reviews', sdr());
      assert.equal(qaList.body.summary.pending, 2);
      const reviewId = qaList.body.reviews[0].id;
      const badRubric = await call(base, 'POST', `/api/ai-ops/qa-reviews/${reviewId}/submit`, sdr(), {
        rubric: { disclosure: 9, accuracy: 4, tone: 4, compliance: 4, resolution: 4 },
      });
      assert.equal(badRubric.status, 400);
      const submitted = await call(base, 'POST', `/api/ai-ops/qa-reviews/${reviewId}/submit`, sdr(), {
        rubric: { disclosure: 2, accuracy: 4, tone: 5, compliance: 3, resolution: 4 },
        notes: 'Disclosure missed on this call.',
      });
      assert.equal(submitted.body.review.status, 'completed');
      assert.equal(submitted.body.review.overallScore, 3.6);
      assert.equal(submitted.body.review.reviewerUserId, 3);

      // Cost: no rates -> quantities only, cost withheld.
      const periodKey = usagePeriodFor(new Date()).key;
      await recordUsage({
        organizationId: 1, metric: USAGE_METRICS.AI_CALL_MINUTE, quantity: 10,
        periodKey, sourceType: 'ai_call', sourceId: 'call-1',
        idempotencyKey: 'ai_call:call-1',
      });
      const noRates = await call(base, 'GET', '/api/ai-ops/cost-per-conversation', manager());
      assert.equal(noRates.body.costPerConversationUsd, null);
      assert.match(noRates.body.note, /No unit rates configured/);
      const aiMetric = noRates.body.metrics.find((m: any) => m.metric === 'ai_call_minute');
      assert.equal(aiMetric.quantity, 10);
      assert.equal(aiMetric.costUsd, null);
      assert.equal(noRates.body.conversations.total, 2);

      // SDR cannot read cost (manager-only).
      const sdrCost = await call(base, 'GET', '/api/ai-ops/cost-per-conversation', sdr());
      assert.equal(sdrCost.status, 403);

      // With a configured rate: 10 min x $0.50 / 2 conversations = $2.50.
      process.env.COST_PER_AI_CALL_MINUTE_USD = '0.50';
      const withRate = await call(base, 'GET', '/api/ai-ops/cost-per-conversation', manager());
      assert.equal(withRate.body.totalCostUsd, 5);
      assert.equal(withRate.body.costPerConversationUsd, 2.5);
    });
  } finally {
    restore();
  }
});

test('MCA-042 AMD policy: voicemail-drop honest unavailable/sent, unknown never human', async () => {
  const restore = snapshotEnv();
  const { leadA } = await setup();
  try {
    await withServer(async (base) => {
      await publishConfig(base, {
        amdPolicy: 'voicemail_drop',
        voicemailDropScript: 'Hi, this is Sophia, an AI assistant. Please call us back.',
      });
      const session = await insertDialerSession({
        id: null, organizationId: 1, name: 'AMD test', status: 'running',
        audienceType: 'lead_ids', segmentId: null, leadIds: [leadA.id],
        poolId: null, concurrencyCap: 1, agentReady: true,
        createdByUserId: 2, startedAt: new Date(), pausedAt: null,
        completedAt: null, cancelledAt: null, createdAt: null, updatedAt: null,
      });
      const mkItem = async (providerCallId: string, leadId = leadA.id) =>
        insertDialerQueueItem({
          id: null, organizationId: 1, sessionId: session!.id!, leadId,
          phoneE164: '+15035550101', status: 'dialing', blockCode: null,
          blockReason: null, jobId: null, poolMemberId: null,
          fromNumber: '+15035550199', disposition: null, dispositionNote: null,
          amdResult: null, sophiaConfigVersion: null, providerCallId,
          attempts: 1, queuedAt: new Date(), dialedAt: new Date(),
          answeredAt: null, completedAt: null,
          idempotencyKey: `amd-test:${providerCallId}`,
          createdAt: null, updatedAt: null,
        });

      // Machine + voicemail-drop policy but no Telnyx key: NOT sent.
      const item1 = await mkItem('call-amd-1');
      const amd1 = await handleDialerAmd({
        providerCallId: 'call-amd-1', payload: { result: 'machine' },
      });
      assert.equal(amd1.handled, true);
      assert.equal(amd1.outcome.actionTaken, 'voicemail_drop_unavailable');
      assert.equal(amd1.outcome.voicemailDropStatus, 'unavailable');

      // With Telnyx configured (mocked fetch): drop script spoken.
      process.env.TELNYX_API_KEY = 'test-key';
      const commands: string[] = [];
      __setCallingFetchForTest(async (url: any) => {
        commands.push(String(url));
        return new Response('{}', { status: 200 });
      });
      const item2 = await mkItem('call-amd-2');
      const amd2 = await handleDialerAmd({
        providerCallId: 'call-amd-2', payload: { result: 'machine' },
      });
      assert.equal(amd2.outcome.actionTaken, 'voicemail_drop_sent');
      assert.equal(amd2.outcome.voicemailDropStatus, 'sent');
      assert.ok(commands.some((u) => u.includes('/actions/speak')));
      assert.ok(commands.some((u) => u.includes('/actions/hangup')));

      // Unknown: never human, no status change, no commands.
      commands.length = 0;
      const item3 = await mkItem('call-amd-3');
      const amd3 = await handleDialerAmd({
        providerCallId: 'call-amd-3', payload: { result: 'something-else' },
      });
      assert.equal(amd3.amdResult, 'unknown');
      assert.equal(amd3.outcome.actionTaken, 'none_unknown');
      assert.equal(commands.length, 0);

      const decisions = await call(base, 'GET', '/api/ai-ops/amd-decisions', sdr());
      assert.equal(decisions.body.summary.total, 3);
      assert.equal(decisions.body.summary.byResult.machine, 2);
      assert.equal(decisions.body.summary.byResult.unknown, 1);
      assert.ok(item1 && item2 && item3);
    });
  } finally {
    restore();
  }
});

test('MCA-043 agent runtime: allowlist, approval gate blocks external action, approve queues, reject fails, audit, UNKNOWN-safe', async () => {
  const restore = snapshotEnv();
  const { leadA } = await setup();
  try {
    await withServer(async (base) => {
      // Unknown tool in allowlist refused.
      const badAgent = await call(base, 'POST', '/api/ai-ops/agents', manager(), {
        name: 'Bad', allowedTools: ['delete_everything'],
      });
      assert.equal(badAgent.status, 400);
      assert.equal(badAgent.body.code, 'AGENT_TOOL_UNKNOWN');

      const agent = await call(base, 'POST', '/api/ai-ops/agents', manager(), {
        name: 'Follow-up agent', allowedTools: ['sla_status', 'send_sms'],
      });
      assert.equal(agent.status, 201, JSON.stringify(agent.body));
      const agentId = agent.body.agent.id;

      // Tool outside allowlist refused at run creation.
      const notAllowed = await call(base, 'POST', '/api/ai-ops/agent-runs', manager(), {
        serverAgentId: agentId, idempotencyKey: 'run-bad',
        steps: [{ tool: 'send_email', args: { toEmail: 'a@b.test', fromEmail: 'c@d.test', subject: 'x', bodyText: 'y' } }],
      });
      assert.equal(notAllowed.status, 403);
      assert.equal(notAllowed.body.code, 'AGENT_TOOL_NOT_ALLOWED');

      const run = await call(base, 'POST', '/api/ai-ops/agent-runs', manager(), {
        serverAgentId: agentId, idempotencyKey: 'run-1',
        steps: [
          { tool: 'sla_status', args: {} },
          { tool: 'send_sms', args: { to: '+15035550101', leadId: leadA.id, content: 'Hi Ann, following up.' } },
        ],
      });
      assert.equal(run.status, 201, JSON.stringify(run.body));
      const runId = run.body.run.id;
      assert.ok(run.body.jobId, 'run is a durable job');

      // Duplicate idempotency key: no second run.
      const dup = await call(base, 'POST', '/api/ai-ops/agent-runs', manager(), {
        serverAgentId: agentId, idempotencyKey: 'run-1',
        steps: [{ tool: 'sla_status', args: {} }],
      });
      assert.equal(dup.body.duplicate, true);
      assert.equal(dup.body.run.id, runId);

      // Execute: internal step runs, external step parks at the gate.
      const executed = await call(base, 'POST', `/api/ai-ops/agent-runs/${runId}/execute`, manager(), {});
      assert.equal(executed.body.run.status, 'awaiting_approval', JSON.stringify(executed.body));
      assert.equal(executed.body.held, true);

      // Nothing external was queued/sent before approval.
      const smsJobsBefore = await getJobStore().listJobs(1, { limit: 100 });
      assert.equal(smsJobsBefore.jobs.filter((j) => j.jobType === 'sms').length, 0);

      const approvals = await call(base, 'GET', '/api/ai-ops/approvals', manager());
      assert.equal(approvals.body.summary.pending, 1);
      const approval = approvals.body.approvals[0];
      assert.equal(approval.actionType, 'send_sms');
      assert.equal(approval.payload.content, 'Hi Ann, following up.');

      // SDR cannot decide approvals.
      const sdrDecide = await call(base, 'POST', `/api/ai-ops/approvals/${approval.id}/decide`, sdr(), {
        decision: 'approve',
      });
      assert.equal(sdrDecide.status, 403);
      const smsJobsAfterSdr = await getJobStore().listJobs(1, { limit: 100 });
      assert.equal(smsJobsAfterSdr.jobs.filter((j) => j.jobType === 'sms').length, 0);

      // Manager approves: SMS queued on gated queue (not sent), run resumes.
      const approved = await call(base, 'POST', `/api/ai-ops/approvals/${approval.id}/decide`, manager(), {
        decision: 'approve', note: 'Approved follow-up',
      });
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      assert.equal(approved.body.executed, true);
      assert.equal(approved.body.approval.status, 'executed');
      assert.ok(approved.body.externalJobId);
      const smsJobs = await getJobStore().listJobs(1, { limit: 100 });
      const smsJob = smsJobs.jobs.find((j) => j.jobType === 'sms');
      assert.ok(smsJob, 'sms job queued after approval');
      assert.equal(smsJob?.status, 'PENDING', 'queued, not sent');
      assert.equal((smsJob?.payload as any)?.content, 'Hi Ann, following up.');

      // Re-deciding is refused (no double-send path).
      const again = await call(base, 'POST', `/api/ai-ops/approvals/${approval.id}/decide`, manager(), {
        decision: 'approve',
      });
      assert.equal(again.status, 409);
      const smsJobsAgain = await getJobStore().listJobs(1, { limit: 100 });
      assert.equal(smsJobsAgain.jobs.filter((j) => j.jobType === 'sms').length, 1);

      // Resume completes the run.
      const resumed = await call(base, 'POST', `/api/ai-ops/agent-runs/${runId}/execute`, manager(), {});
      assert.equal(resumed.body.run.status, 'completed', JSON.stringify(resumed.body));
      const detail = await call(base, 'GET', `/api/ai-ops/agent-runs/${runId}`, sdr());
      assert.equal(detail.body.steps[0].status, 'completed');
      assert.equal(detail.body.steps[1].status, 'completed');
      assert.equal(detail.body.steps[1].externalJobId, approved.body.externalJobId);

      // Audit trail covers request/approve/executed.
      const audit = await getAuditStore().list(1, { limit: 200 });
      const actions = audit.entries.map((e) => e.action);
      for (const expected of [
        'server_agent.create', 'agent_run.create', 'agent_approval.request',
        'agent_approval.approve', 'agent_approval.executed', 'agent_run.completed',
      ]) {
        assert.ok(actions.includes(expected), `missing audit ${expected}`);
      }

      // UNKNOWN external outcome parks the run unknown, never re-sends.
      await getJobStore().markUnknown(smsJob!.id, null, 'Provider outcome unknown (test)');
      const unknownRun = await call(base, 'POST', `/api/ai-ops/agent-runs/${runId}/execute`, manager(), {});
      assert.equal(unknownRun.body.run.status, 'unknown');
      const smsJobsFinal = await getJobStore().listJobs(1, { limit: 100 });
      assert.equal(smsJobsFinal.jobs.filter((j) => j.jobType === 'sms').length, 1);

      // Reject path: run fails, nothing queued.
      const run2 = await call(base, 'POST', '/api/ai-ops/agent-runs', manager(), {
        serverAgentId: agentId, idempotencyKey: 'run-2',
        steps: [{ tool: 'send_sms', args: { to: '+15035550101', leadId: leadA.id, content: 'Second' } }],
      });
      await call(base, 'POST', `/api/ai-ops/agent-runs/${run2.body.run.id}/execute`, manager(), {});
      const approvals2 = await call(base, 'GET', '/api/ai-ops/approvals', manager());
      const pending2 = approvals2.body.approvals.find((a: any) => a.status === 'pending');
      const rejected = await call(base, 'POST', `/api/ai-ops/approvals/${pending2.id}/decide`, manager(), {
        decision: 'reject', note: 'Not now',
      });
      assert.equal(rejected.body.approval.status, 'rejected');
      assert.equal(rejected.body.executed, false);
      const run2Detail = await call(base, 'GET', `/api/ai-ops/agent-runs/${run2.body.run.id}`, manager());
      assert.equal(run2Detail.body.run.status, 'failed');
      const smsJobsReject = await getJobStore().listJobs(1, { limit: 100 });
      assert.equal(smsJobsReject.jobs.filter((j) => j.jobType === 'sms').length, 1);

      // Cross-org run/approval access is 404 / empty.
      const crossRun = await call(base, 'GET', `/api/ai-ops/agent-runs/${runId}`, org2());
      assert.equal(crossRun.status, 404);
      const org2Approvals = await call(base, 'GET', '/api/ai-ops/approvals', org2());
      assert.equal(org2Approvals.body.approvals.length, 0);
    });
  } finally {
    restore();
  }
});
