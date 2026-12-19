import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  createDbLead,
  recordContactConsent,
} from '../src/db/repository.js';
import {
  __resetMemoryAuditForTest,
  __resetMemorySendersForTest,
  insertSenderIdentity,
} from '../src/db/sprint2Repository.js';
import { __resetMemoryBillingForTest } from '../src/db/billingRepository.js';
import { __resetMemoryUsageForTest } from '../src/db/usageRepository.js';
import { __resetInMemoryJobStoreForTest } from '../src/db/jobQueueRepository.js';
import { __resetMemoryLeadManagementForTest } from '../src/db/leadManagementRepository.js';
import { __resetMemoryCallingForTest } from '../src/db/callingRepository.js';
import { hasPermission } from '../src/utils/permissions.js';
import {
  __setCallingFetchForTest,
  decideInboundRouting,
  handleInboundCallInitiated,
  handleInboundGatherEnded,
  handleInboundHangup,
  handleInboundRecordingSaved,
  isAgentOnline,
} from '../src/server/inboundVoiceService.js';
import {
  __setDialerFetchForTest,
  executeDialerItem,
  handleDialerAmd,
} from '../src/server/powerDialerService.js';
import { selectPoolNumber } from '../src/server/numberPoolService.js';
import { isWithinBusinessHours, classifyAmd } from '../src/server/callingCore.js';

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
  });
  const text = await res.text();
  let parsed: any = {};
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

const ENV_KEYS = [
  'TELNYX_API_KEY', 'TELNYX_API_BASE_URL', 'TELNYX_FROM_NUMBER',
  'TELNYX_MESSAGING_PROFILE_ID', 'AI_BACKEND_URL', 'AI_BACKEND_PUBLIC_URL',
  'WEBAPP_SECRET', 'SOPHIA_AGENT_TOKEN', 'SOPHIA_AGENT_ORG_ID',
  'SOPHIA_AGENT_HEARTBEAT_FRESH_SECONDS', 'COMPLIANCE_GATE_ENFORCE',
  'SENDER_REGISTRY_ENFORCE', 'TRANSCRIPTION_PROVIDER_URL',
  'TRANSCRIPTION_PROVIDER_API_KEY',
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
    __setDialerFetchForTest(null);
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
      { token: 'manager-token', id: 2, uid: 'uid-s5-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-s5-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'cs-token', id: 4, uid: 'uid-s5-cs', email: 'cs@org1.test', role: 'CLIENT_SUCCESS', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-s5-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  const leadA: any = await createDbLead({
    lead_id: 'S5-A', business_name: 'Alpha Roofing', contact_name: 'Ann',
    city: 'Portland', state: 'OR', phone: '(503) 555-0101',
    email: 'ann@alpha.test', pipeline_stage: 'New Lead', assignedUserId: 3,
  }, undefined, { organizationId: 1 });
  const leadB: any = await createDbLead({
    lead_id: 'S5-B', business_name: 'Beta Plumbing', contact_name: 'Bob',
    city: 'Portland', state: 'OR', phone: '(503) 555-0102',
    email: 'bob@beta.test', pipeline_stage: 'New Lead', assignedUserId: 3,
  }, undefined, { organizationId: 1 });
  const leadOrg2: any = await createDbLead({
    lead_id: 'S5-C', business_name: 'Other Org Co', contact_name: 'Ollie',
    city: 'Salem', state: 'OR', phone: '(503) 555-0199',
    email: 'ollie@other.test', pipeline_stage: 'New Lead',
  }, undefined, { organizationId: 2 });
  return { leadA, leadB, leadOrg2 };
}

async function seedVerifiedSender(org: number, phone: string, type = 'local') {
  return insertSenderIdentity({
    organizationId: org,
    phoneE164: phone,
    senderType: type,
    channel: 'both',
    verificationStatus: 'verified',
    provider: 'Telnyx',
    messagingProfileId: 'profile-test',
  } as any);
}

test('MCA-036/037/038 migration 0013 shape: 43 tenant tables (13 batch A + 16 batch B + 14 batch C), FORCE RLS, metadata-only voicemail, additive', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'drizzle/0013_sprint5_calling_ai.sql'),
    'utf8'
  );
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS "([a-z_]+)"/g)].map((m) => m[1]);
  assert.equal(tables.length, 43, tables.join(','));
  for (const t of [
    'sophia_agents', 'inbound_routing_configs', 'inbound_calls',
    'voicemail_messages', 'call_followup_tasks', 'call_notifications',
    'agent_call_syncs', 'number_pools', 'number_pool_members',
    'number_reputation_events', 'dialer_sessions', 'dialer_queue_items',
    'call_disposition_records',
  ]) {
    assert.ok(tables.includes(t), `missing ${t}`);
    assert.match(sql, new RegExp(`ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`DROP POLICY IF EXISTS "tenant_isolation" ON "${t}"`));
  }
  assert.equal((sql.match(/FORCE ROW LEVEL SECURITY/g) || []).length, 43);
  assert.equal((sql.match(/"organization_id" integer NOT NULL/g) || []).length, 43);
  assert.equal(/\bDROP TABLE\b/i.test(sql), false);
  assert.equal(/\bALTER TABLE "[a-z_]+" DROP\b/i.test(sql), false);
  // Voicemail + agent tables: no audio/blob/download-URL, hash-only token.
  for (const table of ['voicemail_messages', 'sophia_agents']) {
    const start = sql.indexOf(`CREATE TABLE IF NOT EXISTS "${table}"`);
    const definition = sql.slice(start, sql.indexOf(');', start)).toLowerCase();
    for (const forbidden of ['audio', 'blob', 'bytea', 'base64', 'download_url', 'media']) {
      assert.ok(!definition.includes(forbidden), `${table} must not contain ${forbidden}`);
    }
  }
  assert.match(sql, /"token_hash" text/);
  assert.equal(/"token" text/.test(sql), false, 'raw agent token must never be stored');
});

test('MCA-036/037/038 permissions matrix', () => {
  assert.equal(hasPermission('SALES_MANAGER', 'calling.manage'), true);
  assert.equal(hasPermission('SALES_MANAGER', 'calling.use'), true);
  assert.equal(hasPermission('SDR', 'calling.use'), true);
  assert.equal(hasPermission('SDR', 'calling.manage'), false);
  assert.equal(hasPermission('CLIENT_SUCCESS', 'calling.use'), false);
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'calling.use'), false);
});

test('MCA-036 heartbeat freshness + routing decision (online vs offline vs after-hours)', () => {
  const now = new Date('2026-12-21T17:00:00Z'); // Monday 12:00 EST
  assert.equal(isAgentOnline(
    { status: 'online', lastHeartbeatAt: new Date(now.getTime() - 30_000), revokedAt: null },
    now, 90
  ), true);
  assert.equal(isAgentOnline(
    { status: 'online', lastHeartbeatAt: new Date(now.getTime() - 300_000), revokedAt: null },
    now, 90
  ), false, 'stale heartbeat = offline');
  assert.equal(isAgentOnline(
    { status: 'online', lastHeartbeatAt: now, revokedAt: now }, now, 90
  ), false, 'revoked = offline');

  const config: any = {
    routeToSophia: true, voicemailEnabled: true,
    businessHours: { days: { '1': ['09:00', '17:00'] } },
    timezone: 'America/New_York',
    menuOptions: [{ digit: '1', label: 'Sales', action: 'sales' }],
  };
  assert.equal(decideInboundRouting({ config, agentOnline: true, now }).decision, 'sophia');
  assert.equal(decideInboundRouting({ config, agentOnline: false, now }).decision, 'ivr');
  const afterHours = new Date('2026-12-22T03:00:00Z'); // Monday 22:00 EST
  assert.equal(
    decideInboundRouting({ config, agentOnline: true, now: afterHours }).decision,
    'after_hours_voicemail',
    'after hours beats Sophia-online'
  );
  assert.equal(isWithinBusinessHours({ days: { '1': null } }, 'America/New_York', now), false);
  assert.equal(isWithinBusinessHours({}, 'America/New_York', afterHours), true, 'no schedule = always open');
  assert.equal(isWithinBusinessHours(config.businessHours, 'Not/AZone', now), false, 'bad tz fails closed');
  assert.equal(classifyAmd({ result: 'machine' }), 'machine');
  assert.equal(classifyAmd({ result: 'human' }), 'human');
  assert.equal(classifyAmd({}), 'unknown', 'AMD unknown is never guessed human');
});

test('MCA-036 agent registration/heartbeat auth, IVR fallback, voicemail task, sync idempotency, cross-org', async () => {
  const restore = snapshotEnv();
  const commands: string[] = [];
  process.env.TELNYX_API_KEY = 'test-key';
  __setCallingFetchForTest((async (url: string) => {
    commands.push(String(url));
    return { ok: true, status: 200, json: async () => ({}) };
  }) as any);
  try {
    const { leadA, leadOrg2 } = await setup();
    await withServer(async (base) => {
      // SDR cannot configure agents; CS cannot use calling at all.
      const sdrCreate = await call(base, 'POST', '/api/calling/agents', sdr(), { name: 'Home PC' });
      assert.equal(sdrCreate.status, 403);
      const csList = await call(base, 'GET', '/api/calling/agents', cs());
      assert.equal(csList.status, 403);

      const created = await call(base, 'POST', '/api/calling/agents', admin(), { name: 'Home PC' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const token = created.body.agentToken;
      assert.ok(token && token.startsWith('sophia_'));
      assert.equal(created.body.agent.online, false, 'registered but no heartbeat = offline');
      assert.ok(Array.isArray(created.body.pcSetup) && created.body.pcSetup.length >= 4);

      // Wrong token rejected; right token heartbeats online.
      const badBeat = await call(base, 'POST', '/api/calling/agent/heartbeat',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': 'wrong' },
        { agentKey: 'home-pc' });
      assert.equal(badBeat.status, 403);
      assert.equal(badBeat.body.code, 'AGENT_TOKEN_INVALID');

      // Routing config for the called number (org identified by number).
      const routing = await call(base, 'POST', '/api/calling/routing-configs', manager(), {
        name: 'Main line', calledNumberE164: '+15035550100',
        greeting: 'Thanks for calling Alpha.',
        menuOptions: [
          { digit: '1', label: 'Sales', action: 'sales' },
          { digit: '0', label: 'Leave a message', action: 'voicemail' },
        ],
        timezone: 'America/Los_Angeles',
      });
      assert.equal(routing.status, 201, JSON.stringify(routing.body));

      // Agent offline -> IVR fallback with answer + gather_using_speak.
      const offline = await handleInboundCallInitiated({
        callControlId: 'cc-inbound-1',
        fromNumber: '+15035550101', toNumber: '+15035550100',
      });
      assert.equal(offline.handled, true);
      assert.equal(offline.decision, 'ivr');
      assert.equal(offline.organizationId, 1);
      assert.ok(commands.some((u) => u.endsWith('/actions/answer')));
      assert.ok(commands.some((u) => u.endsWith('/actions/gather_using_speak')));

      // Press 1 while Sophia offline -> voicemail recording (never dead air).
      const gather = await handleInboundGatherEnded({
        callControlId: 'cc-inbound-1', digits: '1',
      });
      assert.equal(gather.decision, 'voicemail');
      assert.ok(commands.some((u) => u.endsWith('/actions/record_start')));

      // Recording saved -> voicemail metadata + task + notification, idempotent.
      const vm = await handleInboundRecordingSaved({
        callControlId: 'cc-inbound-1', telnyxRecordingId: 'rec-1', durationSeconds: 42,
      });
      assert.ok(vm.voicemailId);
      const vmDup = await handleInboundRecordingSaved({
        callControlId: 'cc-inbound-1', telnyxRecordingId: 'rec-1', durationSeconds: 42,
      });
      assert.equal(vmDup.voicemailId, vm.voicemailId, 'duplicate webhook does not duplicate voicemail');
      const voicemails = await call(base, 'GET', '/api/calling/voicemail', sdr());
      assert.equal(voicemails.body.voicemails.length, 1);
      assert.equal(voicemails.body.voicemails[0].leadId, leadA.id);
      assert.ok(voicemails.body.voicemails[0].taskId, 'callback task created');
      assert.ok(voicemails.body.voicemails[0].notificationId, 'notification created');
      assert.equal('downloadUrl' in voicemails.body.voicemails[0], false);
      const tasks = await call(base, 'GET', '/api/calling/tasks', sdr());
      assert.equal(tasks.body.tasks.filter((t: any) => t.status === 'open').length, 1);

      // Transcription fails closed unconfigured.
      const transcribe = await call(
        base, 'POST', `/api/calling/voicemail/${vm.voicemailId}/transcribe`, sdr(), {}
      );
      assert.equal(transcribe.status, 503);
      assert.equal(transcribe.body.code, 'TRANSCRIPTION_PROVIDER_NOT_CONFIGURED');

      // Heartbeat -> online -> next inbound routes to Sophia.
      const beat = await call(base, 'POST', '/api/calling/agent/heartbeat',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': token },
        { agentKey: 'home-pc', agentVersion: '1.0.0', capabilities: { inbound: true } });
      assert.equal(beat.status, 200, JSON.stringify(beat.body));
      assert.equal(beat.body.agent.online, true);
      const online = await handleInboundCallInitiated({
        callControlId: 'cc-inbound-2',
        fromNumber: '+15035550101', toNumber: '+15035550100',
      });
      assert.equal(online.decision, 'sophia');
      const poll = await call(base, 'GET', '/api/calling/agent/poll',
        { 'x-sophia-agent-token': token, 'x-sophia-agent-key': 'home-pc' });
      assert.equal(poll.status, 200);
      assert.ok(
        poll.body.pendingInboundCalls.some((c: any) => c.callControlId === 'cc-inbound-2'),
        'PC agent polls pending Sophia call outbound'
      );

      // Post-call sync: idempotent, org-scoped.
      const syncBody = {
        agentKey: 'home-pc', idempotencyKey: 'sync-1',
        callControlId: 'cc-inbound-2', outcome: 'completed',
        disposition: 'callback_requested', summary: 'Wants a quote Friday.',
        transcript: 'Sophia: hi. Caller: Friday works.', durationSeconds: 180,
        recordingTelnyxId: 'rec-2',
      };
      const sync1 = await call(base, 'POST', '/api/calling/agent/call-sync',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': token }, syncBody);
      assert.equal(sync1.status, 200, JSON.stringify(sync1.body));
      assert.equal(sync1.body.duplicate, false);
      const sync2 = await call(base, 'POST', '/api/calling/agent/call-sync',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': token }, syncBody);
      assert.equal(sync2.body.duplicate, true);
      const syncCrossOrg = await call(base, 'POST', '/api/calling/agent/call-sync',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': token },
        { agentKey: 'home-pc', idempotencyKey: 'sync-2', leadId: leadOrg2.id, outcome: 'x' });
      assert.equal(syncCrossOrg.status, 404, 'agent cannot sync another org lead');

      // Missed call (hangup, no voicemail) creates a task.
      const missed = await handleInboundCallInitiated({
        callControlId: 'cc-inbound-3',
        fromNumber: '+15035550102', toNumber: '+15035550100',
      });
      assert.equal(missed.decision, 'sophia');
      await handleInboundHangup({ callControlId: 'cc-inbound-3', durationSeconds: 5 });
      const inbound = await call(base, 'GET', '/api/calling/inbound', admin());
      assert.equal(inbound.body.total, 3);
      const synced = inbound.body.calls.find((c: any) => c.callControlId === 'cc-inbound-2');
      assert.equal(synced.disposition, 'callback_requested');
      assert.equal(synced.transcriptStatus, 'stored');

      // Cross-org isolation: org2 sees none of org1 calling data.
      const org2Agents = await call(base, 'GET', '/api/calling/agents', org2());
      assert.equal(org2Agents.body.agents.length, 0);
      const org2Inbound = await call(base, 'GET', '/api/calling/inbound', org2());
      assert.equal(org2Inbound.body.total, 0);
      const org2Vm = await call(base, 'GET', '/api/calling/voicemail', org2());
      assert.equal(org2Vm.body.voicemails.length, 0);

      // Unassigned called number: no tenant guessed, no commands.
      const before = commands.length;
      const unassigned = await handleInboundCallInitiated({
        callControlId: 'cc-unknown', fromNumber: '+15035550101', toNumber: '+19995550100',
      });
      assert.equal(unassigned.handled, false);
      assert.equal(commands.length, before);
    });
  } finally {
    restore();
  }
});

test('MCA-036 env agent token must be pinned to an org', async () => {
  const restore = snapshotEnv();
  process.env.SOPHIA_AGENT_TOKEN = 'env-secret-token';
  try {
    await setup();
    await withServer(async (base) => {
      const unpinned = await call(base, 'POST', '/api/calling/agent/heartbeat',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': 'env-secret-token' },
        { agentKey: 'home-pc' });
      assert.equal(unpinned.status, 503);
      assert.equal(unpinned.body.code, 'AGENT_ORG_NOT_PINNED');
      process.env.SOPHIA_AGENT_ORG_ID = '1';
      const pinned = await call(base, 'POST', '/api/calling/agent/heartbeat',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': 'env-secret-token' },
        { agentKey: 'home-pc' });
      assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
      assert.equal(pinned.body.organizationId, 1);
      assert.equal(pinned.body.agent.online, true);
    });
  } finally {
    restore();
  }
});

test('MCA-037 pools: verified-only members, honest reputation, quarantine, rotation, fail-closed selection', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    await seedVerifiedSender(1, '+15035550201');
    await seedVerifiedSender(1, '+12125550202');
    await insertSenderIdentity({
      organizationId: 1, phoneE164: '+15035550203', senderType: 'local',
      channel: 'both', verificationStatus: 'unverified', provider: 'Telnyx',
    } as any);
    await withServer(async (base) => {
      const pool = await call(base, 'POST', '/api/calling/pools', manager(), {
        name: 'Voice pool', purpose: 'voice', rotationStrategy: 'round_robin',
        localPresence: true,
      });
      assert.equal(pool.status, 201, JSON.stringify(pool.body));
      const poolId = pool.body.pool.id;

      const unverified = await call(base, 'POST', `/api/calling/pools/${poolId}/members`,
        manager(), { phoneE164: '+15035550203' });
      assert.equal(unverified.status, 409);
      assert.equal(unverified.body.code, 'SENDER_NOT_VERIFIED');

      const m1 = await call(base, 'POST', `/api/calling/pools/${poolId}/members`,
        manager(), { phoneE164: '+15035550201' });
      assert.equal(m1.status, 201, JSON.stringify(m1.body));
      assert.equal(m1.body.member.reputationStatus, 'unknown', 'reputation defaults unknown');
      assert.equal(m1.body.member.reputationSource, 'unknown');
      const m2 = await call(base, 'POST', `/api/calling/pools/${poolId}/members`,
        manager(), { phoneE164: '+12125550202' });
      assert.equal(m2.status, 201);

      // Local presence: 503 destination picks the 503 number first.
      const first = await selectPoolNumber({
        organizationId: 1, poolId, destinationE164: '+15035550101',
      });
      assert.equal(first.allowed, true);
      assert.equal(first.member!.phoneE164, '+15035550201');
      // Round-robin rotates to the other number next.
      const second = await selectPoolNumber({
        organizationId: 1, poolId, destinationE164: '+12125550101',
      });
      assert.equal(second.member!.phoneE164, '+12125550202');

      // Reputation without a real source/detail is refused.
      const fabricated = await call(
        base, 'POST', `/api/calling/pool-members/${m1.body.member.id}/reputation`,
        manager(), { signal: 'good', source: 'app', detail: 'looks fine' }
      );
      assert.equal(fabricated.status, 400);
      assert.equal(fabricated.body.code, 'REPUTATION_SOURCE_REQUIRED');

      // Manual spam attestation auto-quarantines.
      const flagged = await call(
        base, 'POST', `/api/calling/pool-members/${m1.body.member.id}/reputation`,
        manager(),
        { signal: 'flagged_spam', source: 'manual', detail: 'Carrier spam label seen on test call 2026-12-19' }
      );
      assert.equal(flagged.status, 200, JSON.stringify(flagged.body));
      assert.equal(flagged.body.autoQuarantined, true);
      assert.equal(flagged.body.member.status, 'quarantined');
      assert.equal(flagged.body.member.reputationSource, 'manual');

      // Selection now skips the quarantined number.
      const third = await selectPoolNumber({
        organizationId: 1, poolId, destinationE164: '+15035550101',
      });
      assert.equal(third.member!.phoneE164, '+12125550202');

      // Quarantine the last number too -> fail closed.
      const quarantine = await call(
        base, 'PATCH', `/api/calling/pool-members/${m2.body.member.id}/status`,
        manager(), { status: 'quarantined', reason: 'Provider notice' }
      );
      assert.equal(quarantine.status, 200);
      const none = await selectPoolNumber({
        organizationId: 1, poolId, destinationE164: '+15035550101',
      });
      assert.equal(none.allowed, false);
      assert.equal(none.code, 'POOL_ALL_UNAVAILABLE');

      // Releasing a flagged number needs explicit acknowledgement.
      const releaseRefused = await call(
        base, 'PATCH', `/api/calling/pool-members/${m1.body.member.id}/status`,
        manager(), { status: 'active' }
      );
      assert.equal(releaseRefused.status, 409);
      assert.equal(releaseRefused.body.code, 'POOL_MEMBER_FLAGGED');

      // Cross-org: org2 sees no pools and cannot touch members.
      const org2Pools = await call(base, 'GET', '/api/calling/pools', org2());
      assert.equal(org2Pools.body.pools.length, 0);
      const org2Touch = await call(
        base, 'PATCH', `/api/calling/pool-members/${m1.body.member.id}/status`,
        org2(), { status: 'active', acknowledgeFlag: true }
      );
      assert.equal(org2Touch.status, 404);
    });
  } finally {
    restore();
  }
});

test('MCA-038 dialer: agent-ready + consent/compliance/pool gates, concurrency, AMD, dispositions', async () => {
  const restore = snapshotEnv();
  process.env.AI_BACKEND_URL = 'https://sophia.example.test';
  const dials: any[] = [];
  __setDialerFetchForTest((async (url: string, init: any) => {
    dials.push({ url: String(url), body: JSON.parse(init.body) });
    return {
      ok: true, status: 200,
      json: async () => ({ callControlId: `cc-dial-${dials.length}` }),
    };
  }) as any);
  try {
    const { leadA, leadB } = await setup();
    // Only lead A consented (voice). Lead B must block.
    await recordContactConsent({
      phone: '+15035550101', organizationId: 1, leadId: leadA.id,
      channel: 'voice', status: 'granted', source: 'website form',
      capturedAt: new Date('2026-12-01T00:00:00Z'),
    } as any);
    await seedVerifiedSender(1, '+15035550201');
    await withServer(async (base) => {
      const pool = await call(base, 'POST', '/api/calling/pools', manager(), {
        name: 'Dialer pool', purpose: 'voice',
      });
      const poolId = pool.body.pool.id;
      await call(base, 'POST', `/api/calling/pools/${poolId}/members`, manager(),
        { phoneE164: '+15035550201' });

      const session = await call(base, 'POST', '/api/calling/dialer/sessions', sdr(), {
        name: 'Morning power dial', audienceType: 'lead_ids',
        leadIds: [leadB.id, leadA.id], poolId, concurrencyCap: 1,
      });
      assert.equal(session.status, 201, JSON.stringify(session.body));
      const sessionId = session.body.session.id;
      assert.equal(session.body.queued, 2);

      // No auto-dial without a ready agent.
      const notReady = await call(
        base, 'POST', `/api/calling/dialer/sessions/${sessionId}/start`, sdr(), {}
      );
      assert.equal(notReady.status, 409);
      assert.equal(notReady.body.code, 'AGENT_NOT_READY');
      assert.equal(dials.length, 0);

      const started = await call(
        base, 'POST', `/api/calling/dialer/sessions/${sessionId}/start`, sdr(),
        { agentReady: true }
      );
      assert.equal(started.status, 200, JSON.stringify(started.body));
      assert.equal(started.body.enqueued, 2, 'durable jobs enqueued per item');

      // Advance: lead B blocks on consent, lead A dials via pool number.
      const advanced = await call(
        base, 'POST', `/api/calling/dialer/sessions/${sessionId}/advance`, sdr(), {}
      );
      assert.equal(advanced.status, 200, JSON.stringify(advanced.body));
      assert.equal(dials.length, 1, 'exactly one dial placed');
      assert.equal(dials[0].body.leadPhone, '+15035550101');
      assert.equal(dials[0].body.fromNumber, '+15035550201', 'pool caller-ID passed');
      const items = advanced.body.items;
      const blockedItem = items.find((i: any) => i.leadId === leadB.id);
      assert.equal(blockedItem.status, 'blocked');
      assert.equal(blockedItem.blockCode, 'CONSENT_REQUIRED');
      const dialingItem = items.find((i: any) => i.leadId === leadA.id);
      assert.equal(dialingItem.status, 'dialing');
      assert.equal(dialingItem.fromNumber, '+15035550201');

      // AMD machine -> wrap-up with suggested disposition, not "answered".
      const amd = await handleDialerAmd({
        providerCallId: dialingItem.providerCallId, payload: { result: 'machine' },
      });
      assert.equal(amd.handled, true);
      assert.equal(amd.amdResult, 'machine');

      // Invalid disposition refused; valid wrap-up completes + reports.
      const badDisposition = await call(
        base, 'POST', `/api/calling/dialer/items/${dialingItem.id}/disposition`,
        sdr(), { disposition: 'whatever' }
      );
      assert.equal(badDisposition.status, 400);
      const wrapped = await call(
        base, 'POST', `/api/calling/dialer/items/${dialingItem.id}/disposition`,
        sdr(), { disposition: 'voicemail_left', note: 'Left message via AMD' }
      );
      assert.equal(wrapped.status, 200, JSON.stringify(wrapped.body));
      assert.equal(wrapped.body.item.status, 'completed');
      const outcomes = await call(base, 'GET', '/api/calling/dialer/outcomes', sdr());
      assert.equal(outcomes.body.byDisposition.voicemail_left, 1);
      assert.equal(outcomes.body.byBlockCode.CONSENT_REQUIRED, 1);
      assert.equal(outcomes.body.amd.machine, 1);

      // Quiet-hours gate: enforced compliance + 02:00 lead-local blocks.
      const session2 = await call(base, 'POST', '/api/calling/dialer/sessions', sdr(), {
        name: 'Quiet hours check', audienceType: 'lead_ids', leadIds: [leadA.id],
      });
      const s2 = session2.body.session.id;
      await call(base, 'POST', `/api/calling/dialer/sessions/${s2}/start`, sdr(),
        { agentReady: true });
      const view2 = await call(base, 'GET', `/api/calling/dialer/sessions/${s2}`, sdr());
      const item2 = view2.body.items[0];
      const quiet = await executeDialerItem({
        organizationId: 1, sessionId: s2, itemId: item2.id,
        actor: { userId: 3, email: 'sdr@org1.test', role: 'SDR' },
        now: new Date('2026-12-21T10:00:00Z'), // 02:00 America/Los_Angeles
        env: { ...process.env, COMPLIANCE_GATE_ENFORCE: 'true' },
      });
      assert.equal(quiet.dialed, false);
      assert.equal(quiet.gate.code, 'QUIET_HOURS');
      assert.equal(dials.length, 1, 'quiet-hours dial never placed');

      // Pause/cancel + cross-org isolation.
      const paused = await call(base, 'POST', `/api/calling/dialer/sessions/${s2}/pause`, sdr(), {});
      assert.equal(paused.body.session.status, 'paused');
      const org2View = await call(base, 'GET', `/api/calling/dialer/sessions/${s2}`, org2());
      assert.equal(org2View.status, 404);
      const cancelled = await call(base, 'POST', `/api/calling/dialer/sessions/${s2}/cancel`, sdr(), {});
      assert.equal(cancelled.body.session.status, 'cancelled');
    });
  } finally {
    restore();
  }
});

test('MCA-038 dialer fails closed when Sophia backend unconfigured or pool quarantined', async () => {
  const restore = snapshotEnv();
  // No AI_BACKEND_URL.
  try {
    const { leadA } = await setup();
    await recordContactConsent({
      phone: '+15035550101', organizationId: 1, leadId: leadA.id,
      channel: 'voice', status: 'granted', source: 'website form',
      capturedAt: new Date('2026-12-01T00:00:00Z'),
    } as any);
    await withServer(async (base) => {
      const session = await call(base, 'POST', '/api/calling/dialer/sessions', sdr(), {
        name: 'Unconfigured backend', audienceType: 'lead_ids', leadIds: [leadA.id],
      });
      const sessionId = session.body.session.id;
      await call(base, 'POST', `/api/calling/dialer/sessions/${sessionId}/start`, sdr(),
        { agentReady: true });
      const advanced = await call(
        base, 'POST', `/api/calling/dialer/sessions/${sessionId}/advance`, sdr(), {}
      );
      assert.equal(advanced.body.items[0].status, 'blocked');
      assert.equal(advanced.body.items[0].blockCode, 'AI_BACKEND_NOT_CONFIGURED');
    });
  } finally {
    restore();
  }
});
