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
} from '../src/db/sprint2Repository.js';
import { __resetMemoryBillingForTest } from '../src/db/billingRepository.js';
import { __resetMemoryUsageForTest } from '../src/db/usageRepository.js';
import { __resetInMemoryJobStoreForTest } from '../src/db/jobQueueRepository.js';
import { __resetMemoryLeadManagementForTest } from '../src/db/leadManagementRepository.js';
import { __resetMemoryCallingForTest } from '../src/db/callingRepository.js';
import {
  __setCallingFetchForTest,
  decideInboundRouting,
  handleInboundCallInitiated,
  handleInboundHangup,
  handleInboundRecordingSaved,
} from '../src/server/inboundVoiceService.js';
import {
  classifySipHangup,
  extractSipResponseCode,
  extractSipSignal,
  validateSipDestination,
} from '../src/server/callingCore.js';
import {
  __clearInMemoryVoiceCallsForTest,
  processTelnyxVoiceWebhookPayload,
} from '../src/services/telnyxVoiceWebhook.js';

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
  });
  const text = await res.text();
  let parsed: any = {};
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

const ENV_KEYS = [
  'TELNYX_API_KEY', 'TELNYX_API_BASE_URL', 'TELNYX_FROM_NUMBER',
  'TELNYX_MESSAGING_PROFILE_ID', 'SOPHIA_AGENT_TOKEN', 'SOPHIA_AGENT_ORG_ID',
  'SOPHIA_AGENT_HEARTBEAT_FRESH_SECONDS',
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
  __clearInMemoryVoiceCallsForTest();
  setupTestAuth({
    extraUsers: [
      { token: 'manager-token', id: 2, uid: 'uid-s5d-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-s5d-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-s5d-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  const leadA: any = await createDbLead({
    lead_id: 'S5D-A', business_name: 'Alpha Roofing', contact_name: 'Ann',
    city: 'Portland', state: 'OR', phone: '(503) 555-0101',
    email: 'ann@alpha.test', pipeline_stage: 'New Lead', assignedUserId: 3,
  }, undefined, { organizationId: 1 });
  return { leadA };
}

const SIP_DEST = 'sip:sophia@home-pc.example.com';

async function createSipConfig(base: string, overrides: any = {}) {
  const res = await call(base, 'POST', '/api/calling/routing-configs', manager(), {
    name: 'Main line (SIP trunk)',
    calledNumberE164: '+15035550100',
    greeting: 'Thanks for calling Alpha.',
    timezone: 'America/Los_Angeles',
    sipDestination: SIP_DEST,
    sipTrunkId: 'trunk-ref-1',
    sipTrunkName: 'Home PC trunk',
    sipRingTimeoutSeconds: 30,
    sipFallbackMode: 'voicemail',
    sipNoAnswerAction: 'voicemail',
    ...overrides,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.config;
}

test('MCA-036 batch D migration: additive SIP columns, no credential columns, still 43 tables', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'drizzle/0013_sprint5_calling_ai.sql'),
    'utf8'
  );
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS "([a-z_]+)"/g)].map((m) => m[1]);
  assert.equal(tables.length, 43, 'batch D adds columns, not tables');
  for (const column of [
    'sip_destination', 'sip_trunk_id', 'sip_trunk_name',
    'sip_ring_timeout_seconds', 'sip_fallback_mode', 'sip_no_answer_action',
    'transport', 'agent_online_at_routing', 'hangup_cause', 'sip_response_code',
  ]) {
    assert.match(
      sql,
      new RegExp(`ADD COLUMN IF NOT EXISTS "${column}"`),
      `missing additive column ${column}`
    );
  }
  // No SIP credential storage anywhere in the schema.
  assert.equal(/sip[_a-z]*password|sip[_a-z]*credential/i.test(sql), false);
  assert.equal(/\bDROP TABLE\b/i.test(sql), false);
  assert.equal(/\bALTER TABLE "[a-z_]+" DROP\b/i.test(sql), false);
});

test('MCA-036 batch D SIP destination validation + no credential storage', () => {
  assert.equal(validateSipDestination('sip:sophia@Home-PC.Example.com:5060'),
    'sip:sophia@home-pc.example.com:5060');
  assert.equal(validateSipDestination('sophia@sip.example.com'),
    'sophia@sip.example.com');
  assert.equal(validateSipDestination('sophia-home-pc'), 'sophia-home-pc');
  assert.equal(validateSipDestination(''), null);
  assert.equal(validateSipDestination(null), null);
  const codeOf = (value: string) => {
    try {
      validateSipDestination(value);
      return null;
    } catch (err: any) {
      return err.code;
    }
  };
  assert.equal(codeOf('sip:sophia:secret@home-pc.example.com'),
    'SIP_CREDENTIALS_NOT_STORED', 'embedded password refused');
  assert.equal(codeOf('sip:sophia@home-pc.example.com;auth=secret'),
    'SIP_CREDENTIALS_NOT_STORED');
  assert.equal(codeOf('https://home-pc.example.com'), 'SIP_DESTINATION_INVALID');
  assert.equal(codeOf('sip:sophia@'), 'SIP_DESTINATION_INVALID');
  assert.equal(codeOf('sip:sophia@bad host'), 'SIP_DESTINATION_INVALID');
  assert.equal(codeOf('sip:sophia@home-pc.example.com:99999'),
    'SIP_DESTINATION_INVALID');
  assert.equal(codeOf('sip:@home-pc.example.com'), 'SIP_DESTINATION_INVALID');
});

test('MCA-036 batch D hangup classification + defensive signal extraction', () => {
  assert.deepEqual(
    (({ kind, isNoAnswerLike, disposition }) => ({ kind, isNoAnswerLike, disposition }))(
      classifySipHangup({ hangupCause: 'NO_ANSWER', sipResponseCode: 480 })
    ),
    { kind: 'no_answer', isNoAnswerLike: true, disposition: 'no_answer' }
  );
  assert.equal(classifySipHangup({ sipResponseCode: 486 }).kind, 'busy');
  assert.equal(classifySipHangup({ sipResponseCode: 486 }).disposition, 'busy');
  assert.equal(classifySipHangup({ sipResponseCode: 408 }).kind, 'timeout');
  assert.equal(classifySipHangup({ sipResponseCode: 503 }).kind, 'unreachable');
  assert.equal(classifySipHangup({ sipResponseCode: 503 }).disposition, 'failed');
  assert.equal(classifySipHangup({ hangupCause: 'USER_BUSY' }).kind, 'busy');
  assert.equal(classifySipHangup({ hangupCause: 'NORMAL_CLEARING' }).isNoAnswerLike, false);
  assert.equal(classifySipHangup({ hangupCause: 'SOMETHING_ELSE' }).kind, 'other');
  assert.equal(extractSipResponseCode({ sip_code: '480' }), 480);
  assert.equal(extractSipResponseCode({ headers: [{ name: 'X-SIP-Response-Code', value: '503' }] }), 503);
  assert.equal(extractSipResponseCode({}), null);

  const signal = extractSipSignal({
    to: '+15035550100',
    sip_destination: SIP_DEST,
    sip_trunk_id: 'trunk-ref-1',
    headers: [{ name: 'To', value: `<${SIP_DEST}>` }],
  });
  assert.equal(signal.viaSipTrunk, true);
  assert.equal(signal.sipDestination, SIP_DEST);
  assert.equal(signal.sipTrunkId, 'trunk-ref-1');
  assert.equal(signal.mediaControl, 'sip_pc');
  const failover = extractSipSignal({ failover: true, connection_type: 'voice_api' });
  assert.equal(failover.mediaControl, 'call_control');
  const plain = extractSipSignal({ to: '+15035550100', direction: 'incoming' });
  assert.equal(plain.viaSipTrunk, false);
  // Credential-bearing values are never extracted/stored.
  const poisoned = extractSipSignal({ sip_destination: 'sip:sophia:secret@host.example.com' });
  assert.equal(poisoned.sipDestination, null);
});

test('MCA-036 batch D routing decision: SIP online vs offline fallback modes', () => {
  const now = new Date('2026-12-21T20:00:00Z'); // Monday 12:00 PST
  const base: any = {
    routeToSophia: true, voicemailEnabled: true, businessHours: {},
    timezone: 'America/Los_Angeles',
    menuOptions: [{ digit: '1', label: 'Sales', action: 'sales' }],
    sipDestination: SIP_DEST, sipRingTimeoutSeconds: 30,
  };
  const online = decideInboundRouting({
    config: { ...base, sipFallbackMode: 'voicemail' }, agentOnline: true, now,
  });
  assert.equal(online.decision, 'sophia');
  assert.match(online.reason, /SIP-trunk leg/);
  assert.match(online.reason, /30s ring timeout/);
  assert.equal(online.sipDestination, SIP_DEST);

  const offlineVm = decideInboundRouting({
    config: { ...base, sipFallbackMode: 'voicemail' }, agentOnline: false, now,
  });
  assert.equal(offlineVm.decision, 'voicemail');
  assert.match(offlineVm.reason, /cannot reroute/);
  assert.match(offlineVm.reason, /heartbeat stale\/absent/);

  const offlineIvr = decideInboundRouting({
    config: { ...base, sipFallbackMode: 'ivr' }, agentOnline: false, now,
  });
  assert.equal(offlineIvr.decision, 'ivr');

  // No SIP destination: batch A behaviour unchanged.
  const legacy = decideInboundRouting({
    config: { ...base, sipDestination: null }, agentOnline: false, now,
  });
  assert.equal(legacy.decision, 'ivr');
  assert.equal(legacy.sipDestination, null);
});

test('MCA-036 batch D SIP config API: validation, credential refusal, cross-org, status view', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    await withServer(async (base) => {
      const config = await createSipConfig(base);
      assert.equal(config.sipDestination, SIP_DEST);
      assert.equal(config.sipDestinationConfigured, true);
      assert.equal(config.sipRingTimeoutSeconds, 30);
      assert.equal(config.sipFallbackMode, 'voicemail');
      assert.equal(config.sipNoAnswerAction, 'voicemail');

      // Credentials refused, never stored/echoed.
      const withPassword = await call(base, 'POST', '/api/calling/routing-configs', manager(), {
        name: 'Bad', sipDestination: 'sip:sophia@host.example.com',
        sipPassword: 'do-not-store-me',
      });
      assert.equal(withPassword.status, 400);
      assert.equal(withPassword.body.code, 'SIP_CREDENTIALS_NOT_STORED');
      assert.equal(JSON.stringify(withPassword.body).includes('do-not-store-me'), false);

      const embedded = await call(base, 'PATCH',
        `/api/calling/routing-configs/${config.id}`, manager(),
        { sipDestination: 'sip:sophia:secret@host.example.com' });
      assert.equal(embedded.status, 400);
      assert.equal(embedded.body.code, 'SIP_CREDENTIALS_NOT_STORED');

      const badMode = await call(base, 'PATCH',
        `/api/calling/routing-configs/${config.id}`, manager(),
        { sipFallbackMode: 'ring_everyone' });
      assert.equal(badMode.status, 400);
      assert.equal(badMode.body.code, 'SIP_FALLBACK_MODE_INVALID');

      const badTimeout = await call(base, 'PATCH',
        `/api/calling/routing-configs/${config.id}`, manager(),
        { sipRingTimeoutSeconds: 2 });
      assert.equal(badTimeout.status, 400);
      assert.equal(badTimeout.body.code, 'SIP_RING_TIMEOUT_INVALID');

      // SDR cannot configure; org2 cannot see or patch org1 config.
      const sdrPatch = await call(base, 'PATCH',
        `/api/calling/routing-configs/${config.id}`, sdr(), { sipTrunkName: 'x' });
      assert.equal(sdrPatch.status, 403);
      const org2List = await call(base, 'GET', '/api/calling/routing-configs', org2());
      assert.equal(org2List.body.configs.length, 0);
      assert.equal(org2List.body.sipTrunkStatus.destinationConfigured, false);
      const org2Patch = await call(base, 'PATCH',
        `/api/calling/routing-configs/${config.id}`, org2(), { sipTrunkName: 'x' });
      assert.equal(org2Patch.status, 404, 'cross-org config is 404');

      const list = await call(base, 'GET', '/api/calling/routing-configs', sdr());
      assert.equal(list.body.sipTrunkStatus.destinationConfigured, true);
      assert.equal(list.body.sipTrunkStatus.agentOnline, false);
      assert.equal(list.body.sipTrunkStatus.lastInboundViaSip, null);
      assert.match(list.body.sipTrunkStatus.note, /cannot reroute/);
    });
  } finally {
    restore();
  }
});

test('MCA-036 batch D SIP inbound online/offline, no-answer task idempotent, voicemail recording, sync stamp', async () => {
  const restore = snapshotEnv();
  const commands: string[] = [];
  process.env.TELNYX_API_KEY = 'test-key';
  __setCallingFetchForTest((async (url: string) => {
    commands.push(String(url));
    return { ok: true, status: 200, json: async () => ({}) };
  }) as any);
  try {
    const { leadA } = await setup();
    await withServer(async (base) => {
      await createSipConfig(base);
      const created = await call(base, 'POST', '/api/calling/agents', admin(), { name: 'Home PC' });
      const token = created.body.agentToken;

      // Agent offline: SIP leg logged, fallback decision recorded, and
      // NO Call Control media commands sent on the PC-owned leg.
      const offline = await handleInboundCallInitiated({
        callControlId: 'cc-sip-offline',
        fromNumber: '+15035550101', toNumber: '+15035550100',
        sip: extractSipSignal({ sip_destination: SIP_DEST, sip_trunk_id: 'trunk-ref-1' }),
      });
      assert.equal(offline.handled, true);
      assert.equal(offline.decision, 'voicemail', 'fallback mode governs offline decision');
      assert.equal(offline.transport, 'sip_trunk');
      assert.equal(offline.sipDestination, SIP_DEST);
      assert.equal(offline.agentOnline, false);
      assert.deepEqual(offline.commands, [], 'no media commands on a SIP leg');
      assert.equal(commands.length, 0);

      // No-answer hangup (480) -> missed status + task + notification,
      // idempotent on duplicate webhook.
      const hangup = await handleInboundHangup({
        callControlId: 'cc-sip-offline', durationSeconds: 30,
        hangupCause: 'NO_ANSWER', sipResponseCode: 480,
      });
      assert.ok(hangup.taskId, 'callback task created');
      assert.ok(hangup.notificationId, 'notification created');
      const hangupDup = await handleInboundHangup({
        callControlId: 'cc-sip-offline', durationSeconds: 30,
        hangupCause: 'NO_ANSWER', sipResponseCode: 480,
      });
      assert.equal(hangupDup.taskId, hangup.taskId, 'duplicate hangup reuses task');
      let tasks = await call(base, 'GET', '/api/calling/tasks', sdr());
      assert.equal(tasks.body.tasks.length, 1, 'exactly one callback task');
      let notifications = await call(base, 'GET', '/api/calling/notifications', sdr());
      assert.equal(notifications.body.notifications.length, 1);
      let inbound = await call(base, 'GET', '/api/calling/inbound', admin());
      const missed = inbound.body.calls.find((c: any) => c.callControlId === 'cc-sip-offline');
      assert.equal(missed.status, 'missed_no_answer');
      assert.equal(missed.transport, 'sip_trunk');
      assert.equal(missed.sipDestination, SIP_DEST);
      assert.equal(missed.sipResponseCode, 480);
      assert.equal(missed.hangupCause, 'NO_ANSWER');
      assert.equal(missed.agentOnlineAtRouting, false);
      assert.equal(missed.disposition, 'no_answer');
      assert.equal(missed.leadId, leadA.id);

      // A recording arriving after the no-answer becomes the voicemail
      // and reuses the existing callback task (no second task).
      const vm = await handleInboundRecordingSaved({
        callControlId: 'cc-sip-offline', telnyxRecordingId: 'rec-sip-1',
        durationSeconds: 25,
      });
      assert.ok(vm.voicemailId, 'voicemail recorded from recording webhook');
      const vmDup = await handleInboundRecordingSaved({
        callControlId: 'cc-sip-offline', telnyxRecordingId: 'rec-sip-1',
        durationSeconds: 25,
      });
      assert.equal(vmDup.voicemailId, vm.voicemailId);
      tasks = await call(base, 'GET', '/api/calling/tasks', sdr());
      assert.equal(tasks.body.tasks.length, 1, 'voicemail reuses missed-call task');
      const voicemails = await call(base, 'GET', '/api/calling/voicemail', sdr());
      assert.equal(voicemails.body.voicemails.length, 1);
      assert.equal(voicemails.body.voicemails[0].taskId, hangup.taskId);

      // Agent online: SIP leg expected at the PC, still no media
      // commands from MCA; heartbeat state recorded on the call.
      const beat = await call(base, 'POST', '/api/calling/agent/heartbeat',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': token },
        { agentKey: 'home-pc' });
      assert.equal(beat.body.agent.online, true);
      const online = await handleInboundCallInitiated({
        callControlId: 'cc-sip-online',
        fromNumber: '+15035550101', toNumber: '+15035550100',
        payload: {
          sip_destination: SIP_DEST,
          headers: [{ name: 'To', value: `<${SIP_DEST}>` }],
        },
      });
      assert.equal(online.decision, 'sophia');
      assert.equal(online.transport, 'sip_trunk');
      assert.equal(online.agentOnline, true);
      assert.deepEqual(online.commands, []);
      assert.equal(commands.length, 0, 'MCA never answers/speaks on the SIP leg');

      // Status view now reports agent online + last inbound via SIP.
      const list = await call(base, 'GET', '/api/calling/routing-configs', sdr());
      assert.equal(list.body.sipTrunkStatus.agentOnline, true);
      assert.equal(list.body.sipTrunkStatus.destinationConfigured, true);
      assert.equal(list.body.sipTrunkStatus.lastInboundViaSip.routingDecision, 'sophia');

      // Post-call sync stamps transport=sip_trunk + destination,
      // inherited from the inbound leg; duplicate sync keeps the stamp.
      const syncBody = {
        agentKey: 'home-pc', idempotencyKey: 'sync-sip-1',
        callControlId: 'cc-sip-online', outcome: 'completed',
        disposition: 'callback_requested', summary: 'Wants a quote.',
        durationSeconds: 120,
      };
      const sync1 = await call(base, 'POST', '/api/calling/agent/call-sync',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': token }, syncBody);
      assert.equal(sync1.status, 200, JSON.stringify(sync1.body));
      assert.equal(sync1.body.transport, 'sip_trunk');
      assert.equal(sync1.body.sipDestination, SIP_DEST);
      const sync2 = await call(base, 'POST', '/api/calling/agent/call-sync',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': token }, syncBody);
      assert.equal(sync2.body.duplicate, true);
      assert.equal(sync2.body.transport, 'sip_trunk');

      // Sync carrying a SIP credential is refused outright.
      const syncBad = await call(base, 'POST', '/api/calling/agent/call-sync',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': token },
        { agentKey: 'home-pc', idempotencyKey: 'sync-sip-2',
          callControlId: 'cc-sip-online', sipPassword: 'nope' });
      assert.equal(syncBad.status, 400);
      assert.equal(syncBad.body.code, 'SIP_CREDENTIALS_NOT_STORED');

      // Busy (486) and unreachable (503) classifications land too.
      await handleInboundCallInitiated({
        callControlId: 'cc-sip-busy',
        fromNumber: '+15035550101', toNumber: '+15035550100',
        sip: extractSipSignal({ sip_destination: SIP_DEST }),
      });
      await handleInboundHangup({
        callControlId: 'cc-sip-busy', hangupCause: 'USER_BUSY', sipResponseCode: 486,
      });
      await handleInboundCallInitiated({
        callControlId: 'cc-sip-unreachable',
        fromNumber: '+15035550101', toNumber: '+15035550100',
        sip: extractSipSignal({ sip_destination: SIP_DEST }),
      });
      await handleInboundHangup({
        callControlId: 'cc-sip-unreachable',
        hangupCause: 'SERVICE_UNAVAILABLE', sipResponseCode: 503,
      });
      inbound = await call(base, 'GET', '/api/calling/inbound', admin());
      const busy = inbound.body.calls.find((c: any) => c.callControlId === 'cc-sip-busy');
      assert.equal(busy.status, 'missed_busy');
      assert.equal(busy.disposition, 'busy');
      const unreachable = inbound.body.calls.find(
        (c: any) => c.callControlId === 'cc-sip-unreachable'
      );
      assert.equal(unreachable.status, 'sip_unreachable');
      assert.equal(unreachable.disposition, 'failed');

      // Cross-org: org2 sees none of it.
      const org2Inbound = await call(base, 'GET', '/api/calling/inbound', org2());
      assert.equal(org2Inbound.body.total, 0);
      const org2Tasks = await call(base, 'GET', '/api/calling/tasks', org2());
      assert.equal(org2Tasks.body.tasks.length, 0);
    });
  } finally {
    restore();
  }
});

test('MCA-036 batch D failover leg runs voicemail media; webhook payload wiring (initiated/hangup/gather)', async () => {
  const restore = snapshotEnv();
  const commands: string[] = [];
  process.env.TELNYX_API_KEY = 'test-key';
  __setCallingFetchForTest((async (url: string) => {
    commands.push(String(url));
    return { ok: true, status: 200, json: async () => ({}) };
  }) as any);
  try {
    await setup();
    await withServer(async (base) => {
      await createSipConfig(base);

      // Explicit failover/Voice-API leg while agent offline: MCA may
      // drive media, so voicemail answer+speak+record_start runs.
      const failover = await handleInboundCallInitiated({
        callControlId: 'cc-failover-1',
        fromNumber: '+15035550101', toNumber: '+15035550100',
        payload: { failover: true, connection_type: 'voice_api' },
      });
      assert.equal(failover.decision, 'voicemail');
      assert.ok(commands.some((u) => u.endsWith('/actions/answer')));
      assert.ok(commands.some((u) => u.endsWith('/actions/record_start')));

      // Full webhook payload path: SIP initiated then 480 hangup.
      const initiated = await processTelnyxVoiceWebhookPayload({
        data: {
          id: 'evt-sip-1', event_type: 'call.initiated',
          payload: {
            call_control_id: 'cc-webhook-sip',
            call_session_id: 'sess-1', call_leg_id: 'leg-1',
            direction: 'incoming',
            from: '+15035550101', to: '+15035550100',
            sip_destination: SIP_DEST, sip_trunk_id: 'trunk-ref-1',
          },
        },
      });
      assert.equal(initiated.statusCode, 200);
      const hangup = await processTelnyxVoiceWebhookPayload({
        data: {
          id: 'evt-sip-2', event_type: 'call.hangup',
          payload: {
            call_control_id: 'cc-webhook-sip',
            direction: 'incoming',
            from: '+15035550101', to: '+15035550100',
            hangup_cause: 'NO_ANSWER', sip_code: 480,
            duration_seconds: 30,
          },
        },
      });
      assert.equal(hangup.statusCode, 200);
      const inbound = await call(base, 'GET', '/api/calling/inbound', admin());
      const viaWebhook = inbound.body.calls.find(
        (c: any) => c.callControlId === 'cc-webhook-sip'
      );
      assert.ok(viaWebhook, 'webhook SIP call logged');
      assert.equal(viaWebhook.transport, 'sip_trunk');
      assert.equal(viaWebhook.sipDestination, SIP_DEST);
      assert.equal(viaWebhook.status, 'missed_no_answer');
      assert.equal(viaWebhook.sipResponseCode, 480);
      const tasks = await call(base, 'GET', '/api/calling/tasks', sdr());
      assert.ok(
        tasks.body.tasks.some((t: any) => t.inboundCallId === viaWebhook.id),
        'missed-call task created via webhook path'
      );

      // Gather webhook is wired to the IVR handler (was imported but
      // never called before batch D).
      const gather = await processTelnyxVoiceWebhookPayload({
        data: {
          id: 'evt-gather-1', event_type: 'call.gather.ended',
          payload: {
            call_control_id: 'cc-failover-1', direction: 'incoming',
            from: '+15035550101', to: '+15035550100', digits: '0',
          },
        },
      });
      assert.equal(gather.statusCode, 200);
      const after = await call(base, 'GET', '/api/calling/inbound', admin());
      const gathered = after.body.calls.find((c: any) => c.callControlId === 'cc-failover-1');
      assert.equal(gathered.ivrChoice, '0');
    });
  } finally {
    restore();
  }
});
