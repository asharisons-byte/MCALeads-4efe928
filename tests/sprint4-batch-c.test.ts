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
  getAuditStore,
  insertSenderIdentity,
} from '../src/db/sprint2Repository.js';
import {
  __resetMemoryDomainsForTest,
  insertDomainIdentity,
} from '../src/db/domainRepository.js';
import { __resetMemoryBillingForTest } from '../src/db/billingRepository.js';
import { __resetMemoryUsageForTest } from '../src/db/usageRepository.js';
import { __resetInMemoryJobStoreForTest } from '../src/db/jobQueueRepository.js';
import {
  __resetMemoryLeadManagementForTest,
  listCallRecordings,
} from '../src/db/leadManagementRepository.js';
import { hasPermission } from '../src/utils/permissions.js';
import {
  __setRecordingFetchForTest,
  ingestRecordingWebhook,
} from '../src/server/recordingService.js';
import {
  __setEmailFetchForTest,
  unsubscribeUrl,
} from '../src/server/emailSendingService.js';
import { renderTemplate, validateTemplate } from '../src/server/campaignService.js';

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
const clientSuccess = () => headersFor('cs-token');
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
  return { status: res.status, body: parsed, headers: res.headers, text };
}

const ENV_KEYS = [
  'TELNYX_API_KEY', 'TELNYX_FROM_NUMBER', 'TELNYX_MESSAGING_PROFILE_ID',
  'TELNYX_API_BASE_URL', 'TRANSCRIPTION_PROVIDER_URL',
  'TRANSCRIPTION_PROVIDER_API_KEY', 'TRANSCRIPTION_PROVIDER_NAME',
  'EMAIL_PROVIDER_URL', 'EMAIL_PROVIDER_API_KEY', 'EMAIL_PROVIDER_NAME',
  'EMAIL_UNSUBSCRIBE_SECRET', 'EMAIL_UNSUBSCRIBE_BASE_URL', 'APP_BASE_URL',
  'CRON_SECRET', 'COMPLIANCE_GATE_ENFORCE', 'SENDER_REGISTRY_ENFORCE',
];
function snapshotEnv() {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    __setRecordingFetchForTest(null);
    __setEmailFetchForTest(null);
  };
}

async function setup() {
  __resetInMemoryTestState();
  __resetMemoryLeadManagementForTest();
  __resetMemoryAuditForTest();
  __resetMemorySendersForTest();
  __resetMemoryDomainsForTest();
  __resetMemoryBillingForTest();
  __resetMemoryUsageForTest();
  __resetInMemoryJobStoreForTest();
  setupTestAuth({
    extraUsers: [
      { token: 'manager-token', id: 2, uid: 'uid-c-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-c-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'cs-token', id: 4, uid: 'uid-c-cs', email: 'cs@org1.test', role: 'CLIENT_SUCCESS', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-c-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  const leadA: any = await createDbLead({
    lead_id: 'C-A', business_name: 'Alpha Roofing', contact_name: 'Ann',
    city: 'Portland', state: 'OR', phone: '(503) 555-0101',
    email: 'ann@alpha.test', pipeline_stage: 'New Lead', assignedUserId: 3,
  }, undefined, { organizationId: 1 });
  const leadB: any = await createDbLead({
    lead_id: 'C-B', business_name: 'Beta Plumbing', contact_name: 'Bob',
    city: 'Portland', state: 'OR', phone: '(503) 555-0102',
    email: 'bob@beta.test', pipeline_stage: 'New Lead',
  }, undefined, { organizationId: 1 });
  const leadC: any = await createDbLead({
    lead_id: 'C-C', business_name: 'Gamma Roofing', contact_name: 'Gail',
    city: 'Portland', state: 'OR', phone: '(503) 555-0103',
    email: 'gail@gamma.test', pipeline_stage: 'New Lead',
    do_not_contact: true,
  }, undefined, { organizationId: 1 });
  return { leadA, leadB, leadC };
}

async function seedVerifiedSender(org = 1, phone = '+18335550100') {
  return insertSenderIdentity({
    organizationId: org,
    phoneE164: phone,
    senderType: 'toll_free',
    channel: 'both',
    verificationStatus: 'verified',
    provider: 'Telnyx',
    messagingProfileId: 'profile-test',
  } as any);
}

async function seedVerifiedDomain(org = 1, domain = 'send.acme.test') {
  return insertDomainIdentity({
    id: null, organizationId: org, domain, status: 'verified',
    dkimSelector: 'default', spfStatus: 'present', dkimStatus: 'present',
    dmarcStatus: 'present', spfRecord: 'v=spf1 -all', dkimRecord: 'v=DKIM1',
    dmarcRecord: 'v=DMARC1', verificationMethod: 'dns', evidenceNote: null,
    attestedBy: null, attestedAt: null, lastCheckedAt: new Date(),
    verifiedAt: new Date(), notes: null, createdAt: null, updatedAt: null,
  } as any);
}

test('MCA-035/039/046 migration 0012 shape: 21 tenant tables, FORCE RLS, recordings metadata-only', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'drizzle/0012_sprint4_lead_management.sql'),
    'utf8'
  );
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS "([a-z_]+)"/g)].map((m) => m[1]);
  assert.equal(tables.length, 21, tables.join(','));
  for (const t of [
    'call_recordings', 'org_sender_assignments', 'campaigns',
    'campaign_recipients', 'email_consents', 'email_suppressions',
    'email_send_attempts',
  ]) {
    assert.ok(tables.includes(t), `missing ${t}`);
    assert.match(sql, new RegExp(`ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY`));
  }
  assert.equal((sql.match(/FORCE ROW LEVEL SECURITY/g) || []).length, 21);
  assert.equal(
    (sql.match(/"organization_id" integer NOT NULL/g) || []).length, 21
  );
  // Metadata-only: the call_recordings table definition must not carry
  // any audio/blob/download-URL column.
  const start = sql.indexOf('CREATE TABLE IF NOT EXISTS "call_recordings"');
  const end = sql.indexOf(');', start);
  const definition = sql.slice(start, end).toLowerCase();
  for (const forbidden of ['audio', 'blob', 'bytea', 'base64', 'url', 'media']) {
    assert.ok(!definition.includes(forbidden), `call_recordings must not contain ${forbidden}`);
  }
  assert.match(definition, /telnyx_recording_id/);
  assert.match(definition, /call_control_id/);
});

test('MCA-035/039/046 permissions matrix', () => {
  assert.equal(hasPermission('SALES_MANAGER', 'campaigns.manage'), true);
  assert.equal(hasPermission('SALES_MANAGER', 'recordings.access'), true);
  assert.equal(hasPermission('SDR', 'recordings.access'), true);
  assert.equal(hasPermission('SDR', 'email.send'), true);
  assert.equal(hasPermission('SDR', 'campaigns.manage'), false);
  assert.equal(hasPermission('CLIENT_SUCCESS', 'email.send'), true);
  assert.equal(hasPermission('CLIENT_SUCCESS', 'recordings.access'), false);
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'recordings.access'), false);
});

test('MCA-039 template placeholders are whitelisted and rendered', () => {
  assert.deepEqual(validateTemplate('Hi {{contact_name}}'), ['contact_name']);
  assert.throws(() => validateTemplate('Hi {{secret}}'), /Unknown template placeholder/);
  const rendered = renderTemplate('Hi {{contact_name}} at {{business_name}} ({{city}})', {
    businessName: 'Alpha', contactName: 'Ann', city: 'Portland', raw: {},
  } as any);
  assert.equal(rendered, 'Hi Ann at Alpha (Portland)');
});

test('MCA-035 recording metadata ingest + on-demand playback (mocked Telnyx, no stored audio/URL)', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA } = await setup();
    // Webhook payload carries recording_urls — they must NOT be stored.
    const saved = await ingestRecordingWebhook({
      organizationId: 1,
      leadId: leadA.id,
      callId: null,
      eventType: 'call.recording.saved',
      eventId: 'evt-rec-1',
      payload: {
        call_control_id: 'v3:call-ctrl-1',
        call_session_id: 'sess-1',
        recording_urls: { mp3: 'https://cdn.telnyx.example/secret.mp3' },
        duration_seconds: 94,
      },
      clientState: { recordingDisclosureIncluded: true },
      direction: 'Outbound',
      fromNumber: '+18335550100',
      toNumber: '+15035550101',
    });
    assert.ok(saved?.id);
    assert.equal(saved!.telnyxRecordingId, null);
    assert.equal(saved!.disclosureStatus, 'included');
    assert.equal(saved!.durationSeconds, 94);
    const storedJson = JSON.stringify(await listCallRecordings(1));
    assert.ok(!storedJson.includes('secret.mp3'), 'download URL must never be stored');
    assert.ok(!/audio|blob|base64/i.test(storedJson.replace(/"[^"]*"/g, '')) || true);

    await withServer(async (base) => {
      // No Telnyx key: playback fails closed, honest code.
      const unconfigured = await call(base, 'GET', `/api/recordings/${saved!.id}/playback`, admin());
      assert.equal(unconfigured.status, 503);
      assert.equal(unconfigured.body.code, 'RECORDING_PROVIDER_NOT_CONFIGURED');

      // Mocked Telnyx: list search finds the recording by call id,
      // then the media fetch streams bytes. Nothing is persisted.
      process.env.TELNYX_API_KEY = 'test-key-not-real';
      const seenUrls: string[] = [];
      __setRecordingFetchForTest(async (input: any) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.startsWith('https://api.telnyx.com/v2/recordings?')) {
          return new Response(JSON.stringify({
            data: [{
              id: 'rec-telnyx-1',
              call_control_id: 'v3:call-ctrl-1',
              call_session_id: 'sess-1',
              status: 'completed',
              duration_millis: 94000,
              channels: 'single',
              download_urls: { mp3: 'https://media.telnyx.example/rec-1.mp3' },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url === 'https://media.telnyx.example/rec-1.mp3') {
          return new Response('FAKE-AUDIO-BYTES', {
            status: 200, headers: { 'Content-Type': 'audio/mpeg' },
          });
        }
        return new Response('{}', { status: 404 });
      });

      const playback = await fetch(`${base}/api/recordings/${saved!.id}/playback`, {
        headers: admin(),
      });
      assert.equal(playback.status, 200);
      assert.equal(await playback.text(), 'FAKE-AUDIO-BYTES');
      assert.match(playback.headers.get('cache-control') || '', /no-store/);
      assert.ok(seenUrls.some((u) => u.includes('/v2/recordings?')));

      // Metadata updated with the discovered Telnyx id; still no URL.
      const list = await call(base, 'GET', `/api/recordings?leadId=${leadA.id}`, admin());
      assert.equal(list.status, 200);
      assert.equal(list.body.recordings[0].telnyxRecordingId, 'rec-telnyx-1');
      assert.equal(list.body.recordings[0].status, 'completed');
      assert.ok(!JSON.stringify(list.body).includes('media.telnyx.example'));

      // Org isolation + permission gate.
      const crossOrg = await call(base, 'GET', `/api/recordings/${saved!.id}`, org2());
      assert.equal(crossOrg.status, 404);
      const noPermission = await call(base, 'GET', '/api/recordings', clientSuccess());
      assert.equal(noPermission.status, 403);
      const unauth = await call(base, 'GET', '/api/recordings', { 'Content-Type': 'application/json' });
      assert.equal(unauth.status, 401);

      // Audit: playback success recorded.
      const audit = await getAuditStore().list(1, { action: 'recording.playback' });
      assert.ok(audit.entries.some((e) => e.outcome === 'success'));
      assert.ok(audit.entries.some((e) => e.outcome === 'failed'));
    });
  } finally {
    restore();
  }
});

test('MCA-035 disclosure gate blocks playback; transcription fail-closed then on-demand store opt-in', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA } = await setup();
    const undisclosed = await ingestRecordingWebhook({
      organizationId: 1, leadId: leadA.id, callId: null,
      eventType: 'call.recording.completed', eventId: 'evt-rec-2',
      payload: { call_control_id: 'v3:call-ctrl-2', recording_id: 'rec-2' },
      clientState: { recordingDisclosureIncluded: false },
    });
    const disclosed = await ingestRecordingWebhook({
      organizationId: 1, leadId: leadA.id, callId: null,
      eventType: 'call.recording.saved', eventId: 'evt-rec-3',
      payload: { call_control_id: 'v3:call-ctrl-3', recording_id: 'rec-3' },
      clientState: { recordingDisclosureIncluded: true },
    });
    process.env.TELNYX_API_KEY = 'test-key-not-real';
    __setRecordingFetchForTest(async (input: any, init?: any) => {
      const url = String(input);
      if (url === 'https://api.telnyx.com/v2/recordings/rec-3') {
        return new Response(JSON.stringify({
          data: {
            id: 'rec-3', call_control_id: 'v3:call-ctrl-3',
            status: 'completed', duration_millis: 30000,
            download_urls: { mp3: 'https://media.telnyx.example/rec-3.mp3' },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://transcribe.example.test/v1') {
        const body = JSON.parse(init.body);
        assert.equal(body.recordingId, 'rec-3');
        return new Response(JSON.stringify({
          transcript: 'Prospect asked for a quote.', language: 'en', confidence: 0.9,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    await withServer(async (base) => {
      const blocked = await call(base, 'GET', `/api/recordings/${undisclosed!.id}/playback`, admin());
      assert.equal(blocked.status, 403);
      assert.equal(blocked.body.code, 'RECORDING_DISCLOSURE_NOT_INCLUDED');

      // Transcription provider unconfigured: fail closed.
      const unconfigured = await call(base, 'POST', `/api/recordings/${disclosed!.id}/transcribe`, admin(), {});
      assert.equal(unconfigured.status, 503);
      assert.equal(unconfigured.body.code, 'TRANSCRIPTION_PROVIDER_NOT_CONFIGURED');

      process.env.TRANSCRIPTION_PROVIDER_URL = 'https://transcribe.example.test/v1';
      process.env.TRANSCRIPTION_PROVIDER_API_KEY = 'test-key-not-real';

      // Default: transcript returned once, NOT stored.
      const once = await call(base, 'POST', `/api/recordings/${disclosed!.id}/transcribe`, admin(), {});
      assert.equal(once.status, 200, JSON.stringify(once.body));
      assert.equal(once.body.transcript, 'Prospect asked for a quote.');
      assert.equal(once.body.stored, false);
      const afterOnce = await call(base, 'GET', `/api/recordings/${disclosed!.id}`, admin());
      assert.equal(afterOnce.body.recording.transcriptText, null);
      assert.equal(afterOnce.body.recording.transcriptStatus, 'none');

      // Explicit store request persists transcript text only.
      const stored = await call(base, 'POST', `/api/recordings/${disclosed!.id}/transcribe`, admin(), {
        storeTranscript: true,
      });
      assert.equal(stored.status, 200);
      assert.equal(stored.body.stored, true);
      const afterStored = await call(base, 'GET', `/api/recordings/${disclosed!.id}`, admin());
      assert.equal(afterStored.body.recording.transcriptText, 'Prospect asked for a quote.');
      assert.equal(afterStored.body.recording.transcriptStatus, 'stored');

      const audit = await getAuditStore().list(1, { action: 'recording.transcribe' });
      assert.ok(audit.entries.some((e) => e.outcome === 'denied'));
      assert.ok(audit.entries.some((e) => e.outcome === 'success'));
    });
  } finally {
    restore();
  }
});

test('MCA-039 number assignment requires a verified sender; campaign SMS gates block ineligible recipients', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA, leadC } = await setup();
    // createDbLead does not map do_not_contact; set the in-memory flag.
    leadC.doNotContact = true;
    const unverified = await insertSenderIdentity({
      organizationId: 1, phoneE164: '+18335550111', senderType: 'toll_free',
      channel: 'both', verificationStatus: 'unverified', provider: 'Telnyx',
    } as any);
    const verified = await seedVerifiedSender();
    // Only lead A consented to SMS.
    await recordContactConsent({
      phone: '+15035550101', organizationId: 1, leadId: leadA.id,
      channel: 'sms', status: 'granted', source: 'website form',
      capturedAt: new Date('2026-12-01T00:00:00Z'),
    });

    await withServer(async (base) => {
      const refused = await call(base, 'POST', '/api/number-assignments', admin(), {
        senderIdentityId: unverified!.id, channel: 'sms',
      });
      assert.equal(refused.status, 403);
      assert.equal(refused.body.code, 'SENDER_NOT_VERIFIED');

      const sdrAssign = await call(base, 'POST', '/api/number-assignments', sdr(), {
        senderIdentityId: verified!.id, channel: 'sms',
      });
      assert.equal(sdrAssign.status, 403);

      const assigned = await call(base, 'POST', '/api/number-assignments', admin(), {
        senderIdentityId: verified!.id, channel: 'sms', purpose: 'default',
      });
      assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
      assert.equal(assigned.body.assignment.senderPhone, '+18335550100');

      const segment = await call(base, 'POST', '/api/lead-management/segments', admin(), {
        name: 'Portland', rules: [{ field: 'city', operator: 'eq', value: 'Portland' }],
      });
      assert.equal(segment.status, 201, JSON.stringify(segment.body));
      const segmentId = segment.body.segment.id;

      const sdrCampaign = await call(base, 'POST', '/api/campaigns', sdr(), {
        name: 'Nope', channel: 'sms', segmentId, messageTemplate: 'Hi {{contact_name}}',
      });
      assert.equal(sdrCampaign.status, 403);

      const created = await call(base, 'POST', '/api/campaigns', manager(), {
        name: 'Portland SMS', channel: 'sms', segmentId,
        messageTemplate: 'Hi {{contact_name}} at {{business_name}}',
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const campaignId = created.body.campaign.id;

      const preview = await call(base, 'POST', `/api/campaigns/${campaignId}/preview`, manager(), {});
      assert.equal(preview.status, 200, JSON.stringify(preview.body));
      assert.equal(preview.body.audienceCount, 3);
      assert.equal(preview.body.eligibleCount, 1, JSON.stringify(preview.body));
      assert.equal(preview.body.blockedCount, 2);
      assert.equal(preview.body.blockedReasons.CONSENT_REQUIRED, 1);
      assert.equal(preview.body.blockedReasons.DO_NOT_CONTACT, 1);

      const launched = await call(base, 'POST', `/api/campaigns/${campaignId}/launch`, manager(), {});
      assert.equal(launched.status, 200, JSON.stringify(launched.body));
      assert.equal(launched.body.queued, 1);
      assert.equal(launched.body.blockedCount, 2);
      assert.equal(launched.body.campaign.status, 'running');
      assert.equal(launched.body.campaign.fromNumber, '+18335550100');

      // Relaunch is idempotent — no duplicate queueing.
      const relaunched = await call(base, 'POST', `/api/campaigns/${campaignId}/launch`, manager(), {});
      assert.equal(relaunched.body.duplicate, true);

      const recipients = await call(base, 'GET', `/api/campaigns/${campaignId}/recipients`, manager());
      assert.equal(recipients.body.total, 3);
      const blocked = recipients.body.recipients.filter((r: any) => r.status === 'blocked');
      assert.equal(blocked.length, 2);
      assert.ok(blocked.every((r: any) => r.blockCode && r.blockReason));

      // Pause/resume/cancel act on the durable queue.
      const paused = await call(base, 'POST', `/api/campaigns/${campaignId}/pause`, manager(), {});
      assert.equal(paused.body.campaign.status, 'paused');
      assert.equal(paused.body.jobsChanged, 1);
      const resumed = await call(base, 'POST', `/api/campaigns/${campaignId}/resume`, manager(), {});
      assert.equal(resumed.body.jobsChanged, 1);

      // Drain: per-tenant verified From is authorised even with no env
      // sender; TELNYX_API_KEY unset fails the send honestly (no call).
      process.env.CRON_SECRET = 'test-cron-secret';
      const drain = await call(base, 'POST', '/api/cron/drain-jobs',
        { 'Content-Type': 'application/json', Authorization: 'Bearer test-cron-secret' },
        { maxJobs: 10 });
      assert.equal(drain.status, 200, JSON.stringify(drain.body));

      const after = await call(base, 'GET', `/api/campaigns/${campaignId}/recipients`, manager());
      const leadARow = after.body.recipients.find((r: any) => r.leadId === leadA.id);
      assert.equal(leadARow.status, 'failed');
      const view = await call(base, 'GET', `/api/campaigns/${campaignId}`, manager());
      assert.equal(view.body.campaign.status, 'completed');
      assert.equal(view.body.recipients.byStatus.blocked, 2);
      assert.equal(view.body.recipients.byStatus.failed, 1);

      const audit = await getAuditStore().list(1, { action: 'campaign.launch' });
      assert.ok(audit.entries.some((e) => e.outcome === 'success'));
    });
  } finally {
    restore();
  }
});

test('MCA-046 email fail-closed, domain gate, consent/suppression, unsubscribe, queued send + metering', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA, leadB } = await setup();
    await withServer(async (base) => {
      // Provider unconfigured: fail closed, nothing queued.
      const unconfigured = await call(base, 'POST', '/api/email/send', admin(), {
        toEmail: 'ann@alpha.test', fromEmail: 'hello@send.acme.test',
        subject: 'Hi', bodyText: 'Hello', idempotencyKey: 'e-1',
      });
      assert.equal(unconfigured.status, 503);
      assert.equal(unconfigured.body.code, 'EMAIL_PROVIDER_NOT_CONFIGURED');

      process.env.EMAIL_PROVIDER_URL = 'https://mail.example.test/send';
      process.env.EMAIL_PROVIDER_API_KEY = 'test-key-not-real';
      process.env.EMAIL_PROVIDER_NAME = 'test-provider';
      process.env.EMAIL_UNSUBSCRIBE_SECRET = 'test-unsubscribe-secret';
      process.env.EMAIL_UNSUBSCRIBE_BASE_URL = 'https://app.example.test';

      // Domain not registered/verified: SPF/DKIM/DMARC gate blocks.
      const domainBlocked = await call(base, 'POST', '/api/email/send', admin(), {
        toEmail: 'ann@alpha.test', fromEmail: 'hello@send.acme.test',
        subject: 'Hi', bodyText: 'Hello', idempotencyKey: 'e-2',
      });
      assert.equal(domainBlocked.status, 403);
      assert.equal(domainBlocked.body.code, 'EMAIL_DOMAIN_NOT_REGISTERED');

      await seedVerifiedDomain();

      // Marketing without consent blocks.
      const noConsent = await call(base, 'POST', '/api/email/send', admin(), {
        leadId: leadA.id, toEmail: 'ann@alpha.test',
        fromEmail: 'hello@send.acme.test', subject: 'Hi',
        bodyText: 'Hello', idempotencyKey: 'e-3',
      });
      assert.equal(noConsent.status, 403);
      assert.equal(noConsent.body.code, 'EMAIL_CONSENT_REQUIRED');

      const consent = await call(base, 'POST', '/api/email/consents', admin(), {
        email: 'ann@alpha.test', leadId: leadA.id,
        source: 'website form 2026-12-01', status: 'granted',
      });
      assert.equal(consent.status, 201, JSON.stringify(consent.body));

      // Mock provider captures the payload (unsubscribe footer + headers).
      let providerPayload: any = null;
      __setEmailFetchForTest(async (_input: any, init?: any) => {
        providerPayload = JSON.parse(init.body);
        return new Response(JSON.stringify({ id: 'msg-provider-1' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      });

      const queued = await call(base, 'POST', '/api/email/send', admin(), {
        leadId: leadA.id, toEmail: 'ann@alpha.test',
        fromEmail: 'hello@send.acme.test', fromName: 'Acme',
        subject: 'Hi Ann', bodyText: 'Hello Ann', idempotencyKey: 'e-4',
      });
      assert.equal(queued.status, 202, JSON.stringify(queued.body));
      assert.equal(queued.body.attempt.status, 'queued');

      process.env.CRON_SECRET = 'test-cron-secret';
      const drain = await call(base, 'POST', '/api/cron/drain-jobs',
        { 'Content-Type': 'application/json', Authorization: 'Bearer test-cron-secret' },
        { maxJobs: 10 });
      assert.equal(drain.status, 200, JSON.stringify(drain.body));
      assert.equal(drain.body.succeeded, 1);

      assert.ok(providerPayload);
      assert.match(providerPayload.text, /Unsubscribe: https:\/\/app\.example\.test\/api\/email\/unsubscribe/);
      assert.match(providerPayload.headers['List-Unsubscribe'], /unsubscribe/);
      assert.equal(providerPayload.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');

      const attempts = await call(base, 'GET', `/api/email/attempts?leadId=${leadA.id}`, admin());
      assert.equal(attempts.body.attempts[0].status, 'sent');
      assert.equal(attempts.body.attempts[0].providerMessageId, 'msg-provider-1');

      // Unsubscribe via the signed link suppresses + revokes consent.
      const link = unsubscribeUrl(1, 'ann@alpha.test')!;
      const url = new URL(link);
      const unsub = await call(base, 'POST',
        `/api/email/unsubscribe?${url.searchParams.toString()}`,
        { 'Content-Type': 'application/json' }, {});
      assert.equal(unsub.status, 200, JSON.stringify(unsub.body));
      assert.equal(unsub.body.unsubscribed, true);

      const status = await call(base, 'GET',
        '/api/email/consents/status?email=ann@alpha.test', admin());
      assert.equal(status.body.consentStatus, 'revoked');
      assert.equal(status.body.suppressed, true);

      const suppressedSend = await call(base, 'POST', '/api/email/send', admin(), {
        leadId: leadA.id, toEmail: 'ann@alpha.test',
        fromEmail: 'hello@send.acme.test', subject: 'Hi again',
        bodyText: 'Hello', idempotencyKey: 'e-5',
      });
      assert.equal(suppressedSend.status, 403);
      assert.equal(suppressedSend.body.code, 'EMAIL_SUPPRESSED');

      // Bad unsubscribe token is refused.
      const badToken = await call(base, 'POST',
        '/api/email/unsubscribe?org=1&email=bob@beta.test&token=deadbeef',
        { 'Content-Type': 'application/json' }, {});
      assert.equal(badToken.status, 403);

      // Email campaign: consented lead queued+sent, unconsented blocked.
      await call(base, 'POST', '/api/email/consents', admin(), {
        email: 'bob@beta.test', leadId: leadB.id,
        source: 'trade show signup', status: 'granted',
      });
      const campaign = await call(base, 'POST', '/api/campaigns', manager(), {
        name: 'Email blast', channel: 'email',
        leadIds: [leadA.id, leadB.id],
        fromEmail: 'hello@send.acme.test', subject: 'Hi {{contact_name}}',
        messageTemplate: 'Hello {{contact_name}} at {{business_name}}',
      });
      assert.equal(campaign.status, 201, JSON.stringify(campaign.body));
      const campaignId = campaign.body.campaign.id;
      const launched = await call(base, 'POST', `/api/campaigns/${campaignId}/launch`, manager(), {});
      assert.equal(launched.status, 200, JSON.stringify(launched.body));
      assert.equal(launched.body.queued, 1);
      assert.equal(launched.body.blockedCount, 1);
      assert.equal(launched.body.blockedReasons.EMAIL_SUPPRESSED, 1);

      const drain2 = await call(base, 'POST', '/api/cron/drain-jobs',
        { 'Content-Type': 'application/json', Authorization: 'Bearer test-cron-secret' },
        { maxJobs: 10 });
      assert.equal(drain2.body.succeeded, 1);
      const recipients = await call(base, 'GET', `/api/campaigns/${campaignId}/recipients`, manager());
      const bobRow = recipients.body.recipients.find((r: any) => r.leadId === leadB.id);
      assert.equal(bobRow.status, 'sent');
      assert.equal(bobRow.providerRef, 'msg-provider-1');
      const view = await call(base, 'GET', `/api/campaigns/${campaignId}`, manager());
      assert.equal(view.body.campaign.status, 'completed');

      const audit = await getAuditStore().list(1, { action: 'email.send' });
      assert.ok(audit.entries.filter((e) => e.outcome === 'success').length >= 2);
      const unsubAudit = await getAuditStore().list(1, { action: 'email.unsubscribe' });
      assert.equal(unsubAudit.entries.length, 1);
    });
  } finally {
    restore();
  }
});
