/**
 * Sprint 6 batch B (MCA-049 public API + API keys/OAuth + webhooks,
 * MCA-050 calendar/CRM connectors).
 *
 * Honesty under test: secrets shown once and stored hashed/encrypted
 * only, scope + revocation + expiry + rate-limit enforcement, absolute
 * tenant isolation (cross-org 404), OAuth fail-closed unconfigured,
 * campaign/conversation writes cannot bypass consent/compliance/
 * sender gates, webhook signing + durable delivery + UNKNOWN parking,
 * connector not-configured states recorded (never faked syncs),
 * last-write-wins conflicts recorded, OpenAPI served.
 * No real keys, sends, calls or provider requests: fetch is mocked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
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
  __resetInMemoryJobStoreForTest,
  getJobStore,
} from '../src/db/jobQueueRepository.js';
import { __resetMemoryLeadManagementForTest } from '../src/db/leadManagementRepository.js';
import {
  __resetMemoryCallingForTest,
  insertDialerQueueItem,
} from '../src/db/callingRepository.js';
import {
  __resetMemoryPublicApiForTest,
  listCalendarEvents,
  listConnectorSyncLogs,
  listWebhookDeliveries,
  updateApiKey,
} from '../src/db/publicApiRepository.js';
import { drainJobQueue } from '../src/server/jobQueue.js';
import {
  __resetApiRateLimitsForTest,
  __setWebhookFetchForTest,
  deliverWebhookDelivery,
  webhookDeliveryJobHandler,
} from '../src/server/publicApiService.js';
import {
  __setConnectorFetchForTest,
  connectorSyncJobHandler,
  onMeetingBooked,
} from '../src/server/connectorService.js';
import { createSegment } from '../src/server/leadManagementService.js';
import { handleInboundReply } from '../src/server/sequenceInboxService.js';
import { recordDialerDisposition } from '../src/server/powerDialerService.js';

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
const apiKeyHeaders = (key: string) => ({
  'Content-Type': 'application/json',
  'X-Api-Key': key,
});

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
  return { status: res.status, body: parsed, headers: res.headers, text };
}

const ENV_KEYS = [
  'MCA_OAUTH_SIGNING_SECRET', 'MCA_OAUTH_TOKEN_TTL_SECONDS',
  'MCA_ENCRYPTION_MASTER_KEY', 'MCA_WEBHOOK_TIMEOUT_MS',
  'GOOGLE_CALENDAR_CLIENT_ID', 'GOOGLE_CALENDAR_CLIENT_SECRET',
  'GOOGLE_CALENDAR_REDIRECT_URI',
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
    __setWebhookFetchForTest(null);
    __setConnectorFetchForTest(null);
  };
}
const MASTER_KEY = 'test-master-key-at-least-16-chars';
const OAUTH_SECRET = 'test-oauth-signing-secret-at-least-32-chars!!';

async function setup() {
  __resetInMemoryTestState();
  __resetMemoryLeadManagementForTest();
  __resetMemoryCallingForTest();
  __resetMemoryPublicApiForTest();
  __resetApiRateLimitsForTest();
  __resetMemoryAuditForTest();
  __resetMemorySendersForTest();
  __resetMemoryBillingForTest();
  __resetInMemoryJobStoreForTest();
  setupTestAuth({
    extraUsers: [
      { token: 'manager-token', id: 2, uid: 'uid-s6b-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-s6b-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-s6b-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  const leadA: any = await createDbLead({
    lead_id: 'S6B-A', business_name: 'Alpha Roofing', contact_name: 'Ann Example',
    city: 'Portland', state: 'OR', niche: 'Roofing',
    phone: '(503) 555-0101', email: 'ann@alpha.test',
    pipeline_stage: 'Contacted', lead_source: 'Website',
  }, undefined, { organizationId: 1 });
  const leadOrg2: any = await createDbLead({
    lead_id: 'S6B-C', business_name: 'Other Org Co', contact_name: 'Ollie',
    city: 'Salem', state: 'OR', phone: '(503) 555-0199',
    email: 'ollie@other.test', pipeline_stage: 'New Lead',
  }, undefined, { organizationId: 2 });
  return { leadA, leadOrg2 };
}

async function drainAll() {
  return drainJobQueue(getJobStore(), {
    webhook_delivery: webhookDeliveryJobHandler,
    connector_sync: connectorSyncJobHandler,
  }, { workerId: 'test-worker', maxJobs: 50 });
}

test('MCA-049 API key lifecycle: shown once, scope + isolation + rate limit + revoke/expire', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA, leadOrg2 } = await setup();
    await withServer(async (base) => {
      // SDR lacks integrations.manage.
      const denied = await call(base, 'POST', '/api/integrations/api/keys', sdr(),
        { name: 'Nope', scopes: ['leads:read'] });
      assert.equal(denied.status, 403);

      const created = await call(base, 'POST', '/api/integrations/api/keys', manager(),
        { name: 'Read key', scopes: ['leads:read'] });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const readKey = created.body.key;
      assert.match(readKey, /^mca_live_/);
      assert.equal(created.body.shownOnce, true);
      assert.ok(!JSON.stringify(created.body.apiKey).includes(readKey));

      // Overview never re-shows the key or its hash.
      const overview = await call(base, 'GET', '/api/integrations/api/overview', manager());
      assert.equal(overview.status, 200);
      assert.ok(!JSON.stringify(overview.body).includes(readKey));
      assert.ok(!JSON.stringify(overview.body).includes('keyHash'));
      assert.equal(overview.body.apiKeys[0].keyPrefix, readKey.slice(0, 17));

      // Read works, org-scoped; cross-org lead is 404.
      const leads = await call(base, 'GET', '/api/v1/leads', apiKeyHeaders(readKey));
      assert.equal(leads.status, 200, JSON.stringify(leads.body));
      assert.equal(leads.body.total, 1);
      assert.equal(leads.body.leads[0].id, leadA.id);
      const crossOrg = await call(base, 'GET', `/api/v1/leads/${leadOrg2.id}`, apiKeyHeaders(readKey));
      assert.equal(crossOrg.status, 404);
      const own = await call(base, 'GET', `/api/v1/leads/${leadA.id}`, apiKeyHeaders(readKey));
      assert.equal(own.status, 200);

      // Scope enforcement + invalid/missing credentials.
      const writeDenied = await call(base, 'POST', '/api/v1/leads', apiKeyHeaders(readKey),
        { businessName: 'Nope Co' });
      assert.equal(writeDenied.status, 403);
      assert.equal(writeDenied.body.code, 'API_SCOPE_DENIED');
      const invalid = await call(base, 'GET', '/api/v1/leads', apiKeyHeaders('mca_live_invalidinvalidinvalid'));
      assert.equal(invalid.status, 401);
      const missing = await call(base, 'GET', '/api/v1/leads', { 'Content-Type': 'application/json' });
      assert.equal(missing.status, 401);
      assert.equal(missing.body.code, 'API_CREDENTIAL_MISSING');

      // Write key with a 2/minute rate limit.
      const writeCreated = await call(base, 'POST', '/api/integrations/api/keys', manager(),
        { name: 'Write key', scopes: ['leads:read', 'leads:write'], rateLimitPerMinute: 2 });
      const writeKey = writeCreated.body.key;
      const made = await call(base, 'POST', '/api/v1/leads', apiKeyHeaders(writeKey),
        { businessName: 'Gamma HVAC', email: 'g@gamma.test', city: 'Bend' });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const patched = await call(base, 'PATCH', `/api/v1/leads/${made.body.lead.id}`,
        apiKeyHeaders(writeKey), { city: 'Eugene' });
      assert.equal(patched.status, 200);
      assert.equal(patched.body.lead.city, 'Eugene');
      const limited = await call(base, 'GET', '/api/v1/leads', apiKeyHeaders(writeKey));
      assert.equal(limited.status, 429);
      assert.equal(limited.body.code, 'RATE_LIMITED');

      // Duplicate create is a 409, not a silent second lead.
      const dupeKey = await call(base, 'POST', '/api/integrations/api/keys', manager(),
        { name: 'Dupe key', scopes: ['leads:write'] });
      const dupe = await call(base, 'POST', '/api/v1/leads', apiKeyHeaders(dupeKey.body.key),
        { businessName: 'Alpha Roofing', email: 'ann@alpha.test', phone: '(503) 555-0101' });
      assert.equal(dupe.status, 409, JSON.stringify(dupe.body));
      assert.equal(dupe.body.code, 'LEAD_DUPLICATE');

      // Cross-org management revoke is 404; own revoke then denies auth.
      const readKeyId = created.body.apiKey.id;
      const crossRevoke = await call(base, 'POST',
        `/api/integrations/api/keys/${readKeyId}/revoke`, org2());
      assert.equal(crossRevoke.status, 404);
      const revoked = await call(base, 'POST',
        `/api/integrations/api/keys/${readKeyId}/revoke`, manager());
      assert.equal(revoked.status, 200);
      const afterRevoke = await call(base, 'GET', '/api/v1/leads', apiKeyHeaders(readKey));
      assert.equal(afterRevoke.status, 401);
      assert.equal(afterRevoke.body.code, 'API_CREDENTIAL_REVOKED');

      // Expired key denied.
      const expCreated = await call(base, 'POST', '/api/integrations/api/keys', manager(), {
        name: 'Expiring', scopes: ['leads:read'],
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      await updateApiKey(1, expCreated.body.apiKey.id, { expiresAt: new Date(Date.now() - 1000) });
      const expired = await call(base, 'GET', '/api/v1/leads', apiKeyHeaders(expCreated.body.key));
      assert.equal(expired.status, 401);
      assert.equal(expired.body.code, 'API_CREDENTIAL_EXPIRED');

      // Audit trail for create/revoke + API mutations.
      const creates = await getAuditStore().list(1, { action: 'api_key.create' });
      assert.ok(creates.total >= 3);
      const revokes = await getAuditStore().list(1, { action: 'api_key.revoke' });
      assert.equal(revokes.total, 1);
      const mutations = await getAuditStore().list(1, { action: 'api.lead.create' });
      assert.equal(mutations.total, 1);
    });
  } finally {
    restore();
  }
});

test('MCA-049 OAuth client-credentials: fail-closed unconfigured, token flow, revoke', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    await withServer(async (base) => {
      // No signing secret: client stored, token issuance honestly 503.
      const client = await call(base, 'POST', '/api/integrations/api/oauth-clients', manager(),
        { name: 'Partner app', scopes: ['leads:read', 'segments:read'] });
      assert.equal(client.status, 201, JSON.stringify(client.body));
      assert.equal(client.body.oauthConfigured, false);
      assert.match(client.body.note, /not configured/);
      const { clientId, clientSecret } = client.body;
      assert.ok(clientId && clientSecret);
      const overview = await call(base, 'GET', '/api/integrations/api/overview', manager());
      assert.ok(!JSON.stringify(overview.body).includes(clientSecret));
      assert.ok(!JSON.stringify(overview.body).includes('clientSecretHash'));

      const unconfigured = await call(base, 'POST', '/api/v1/oauth/token',
        { 'Content-Type': 'application/json' },
        { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret });
      assert.equal(unconfigured.status, 503);
      assert.equal(unconfigured.body.code, 'OAUTH_NOT_CONFIGURED');

      // API keys still work while OAuth is unconfigured.
      const key = await call(base, 'POST', '/api/integrations/api/keys', manager(),
        { name: 'Fallback', scopes: ['leads:read'] });
      const viaKey = await call(base, 'GET', '/api/v1/leads', apiKeyHeaders(key.body.key));
      assert.equal(viaKey.status, 200);

      // Configure signing: wrong secret 401, excess scope 403, good flow 200.
      process.env.MCA_OAUTH_SIGNING_SECRET = OAUTH_SECRET;
      const wrong = await call(base, 'POST', '/api/v1/oauth/token',
        { 'Content-Type': 'application/json' },
        { grant_type: 'client_credentials', client_id: clientId, client_secret: 'mca_secret_wrong' });
      assert.equal(wrong.status, 401);
      const excess = await call(base, 'POST', '/api/v1/oauth/token',
        { 'Content-Type': 'application/json' },
        { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: 'leads:write' });
      assert.equal(excess.status, 403);
      assert.equal(excess.body.code, 'OAUTH_SCOPE_DENIED');

      const tokenRes = await call(base, 'POST', '/api/v1/oauth/token',
        { 'Content-Type': 'application/json' },
        { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: 'leads:read' });
      assert.equal(tokenRes.status, 200, JSON.stringify(tokenRes.body));
      assert.equal(tokenRes.body.token_type, 'Bearer');
      assert.ok(tokenRes.body.expires_in >= 60 && tokenRes.body.expires_in <= 3600);
      const token = tokenRes.body.access_token;

      const leads = await call(base, 'GET', '/api/v1/leads', headersFor(token));
      assert.equal(leads.status, 200);
      assert.equal(leads.body.total, 1);
      const writeDenied = await call(base, 'POST', '/api/v1/leads', headersFor(token),
        { businessName: 'Nope' });
      assert.equal(writeDenied.status, 403);
      assert.equal(writeDenied.body.code, 'API_SCOPE_DENIED');

      const tampered = await call(base, 'GET', '/api/v1/leads',
        headersFor(`${token.slice(0, -2)}xx`));
      assert.equal(tampered.status, 401);

      // Revoking the client kills already-issued tokens.
      await call(base, 'POST',
        `/api/integrations/api/oauth-clients/${client.body.oauthClient.id}/revoke`, manager());
      const afterRevoke = await call(base, 'GET', '/api/v1/leads', headersFor(token));
      assert.equal(afterRevoke.status, 401);
      assert.equal(afterRevoke.body.code, 'API_CREDENTIAL_REVOKED');
    });
  } finally {
    restore();
  }
});

test('MCA-049 segments/campaigns/conversations via API; sends stay gated', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA } = await setup();
    // Org-2 segment for cross-org checks.
    const org2Segment: any = await createSegment(2,
      { userId: 10, email: 'director@org2.test', role: 'AGENCY_DIRECTOR' },
      { ip: null, userAgent: null },
      { name: 'Org2 segment', rules: [{ field: 'city', operator: 'eq', value: 'Salem' }] });

    await withServer(async (base) => {
      const keyRes = await call(base, 'POST', '/api/integrations/api/keys', manager(), {
        name: 'Full', scopes: [
          'leads:read', 'leads:write', 'segments:read', 'segments:write',
          'campaigns:read', 'campaigns:write',
          'conversations:read', 'conversations:write',
        ],
      });
      const key = apiKeyHeaders(keyRes.body.key);

      const segment = await call(base, 'POST', '/api/v1/segments', key, {
        name: 'Portland leads',
        rules: [{ field: 'city', operator: 'eq', value: 'Portland' }],
      });
      assert.equal(segment.status, 201, JSON.stringify(segment.body));
      const evaluated = await call(base, 'GET',
        `/api/v1/segments/${segment.body.segment.id}/evaluate`, key);
      assert.equal(evaluated.status, 200);
      assert.equal(evaluated.body.count, 1);
      const crossSegment = await call(base, 'PATCH',
        `/api/v1/segments/${org2Segment.segment.id}`, key, { name: 'Hijack' });
      assert.equal(crossSegment.status, 404);

      // Campaign creation is a draft and queues nothing.
      const campaign = await call(base, 'POST', '/api/v1/campaigns', key, {
        name: 'API campaign', channel: 'sms',
        messageTemplate: 'Hi {{business_name}}', leadIds: [leadA.id],
      });
      assert.equal(campaign.status, 201, JSON.stringify(campaign.body));
      assert.equal(campaign.body.campaign.status, 'draft');
      assert.match(campaign.body.note, /nothing was sent/);
      let jobs = await getJobStore().listJobs(1, {});
      assert.equal(jobs.jobs.filter((j) => j.jobType === 'sms').length, 0);

      // Launch cannot bypass gates: no consent + no verified sender.
      const launch = await call(base, 'POST',
        `/api/v1/campaigns/${campaign.body.campaign.id}/launch`, key);
      assert.ok(launch.status >= 400, JSON.stringify(launch.body));
      jobs = await getJobStore().listJobs(1, {});
      assert.equal(jobs.jobs.filter((j) => j.jobType === 'sms').length, 0,
        'no SMS job may be queued for an unconsented lead / unverified sender');

      // Conversation: inbound reply creates thread; API reply is consent-gated.
      await handleInboundReply({
        organizationId: 1, leadId: leadA.id, channel: 'sms',
        body: 'Interested, tell me more', externalRef: 'test-inbound-1',
      });
      const conversations = await call(base, 'GET', '/api/v1/conversations', key);
      assert.equal(conversations.status, 200, JSON.stringify(conversations.body));
      assert.equal(conversations.body.conversations.length, 1);
      const conversationId = conversations.body.conversations[0].id;
      const thread = await call(base, 'GET', `/api/v1/conversations/${conversationId}`, key);
      assert.equal(thread.status, 200);
      assert.ok(thread.body.items.some((i: any) => i.direction === 'inbound'));

      const reply = await call(base, 'POST', `/api/v1/conversations/${conversationId}/reply`,
        key, { channel: 'sms', content: 'Thanks for replying' });
      assert.equal(reply.status, 403, JSON.stringify(reply.body));
      assert.match(String(reply.body.code), /CONSENT|DO_NOT_CONTACT|NO_PHONE/);
      jobs = await getJobStore().listJobs(1, {});
      assert.equal(jobs.jobs.filter((j) => j.jobType === 'sms').length, 0);

      // Org-2 credential cannot see org-1 conversation/campaign.
      const org2Key = await call(base, 'POST', '/api/integrations/api/keys', org2(), {
        name: 'Org2', scopes: ['conversations:read', 'campaigns:read'],
      });
      const crossConv = await call(base, 'GET', `/api/v1/conversations/${conversationId}`,
        apiKeyHeaders(org2Key.body.key));
      assert.equal(crossConv.status, 404);
      const crossCampaign = await call(base, 'GET',
        `/api/v1/campaigns/${campaign.body.campaign.id}`, apiKeyHeaders(org2Key.body.key));
      assert.equal(crossCampaign.status, 404);
    });
  } finally {
    restore();
  }
});

test('MCA-049 webhooks: encryption fail-closed, signed delivery, retry/UNKNOWN/redeliver', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    await withServer(async (base) => {
      // No master key: subscription creation refused, nothing stored plain.
      const refused = await call(base, 'POST', '/api/integrations/api/webhooks', manager(), {
        name: 'Hook', url: 'https://hooks.example.com/mca', events: ['lead.created'],
      });
      assert.equal(refused.status, 503);
      assert.equal(refused.body.code, 'ENCRYPTION_NOT_CONFIGURED');

      process.env.MCA_ENCRYPTION_MASTER_KEY = MASTER_KEY;
      const badUrl = await call(base, 'POST', '/api/integrations/api/webhooks', manager(), {
        name: 'Hook', url: 'https://127.0.0.1/hook', events: ['lead.created'],
      });
      assert.equal(badUrl.status, 400);
      const badEvent = await call(base, 'POST', '/api/integrations/api/webhooks', manager(), {
        name: 'Hook', url: 'https://hooks.example.com/mca', events: ['lead.exploded'],
      });
      assert.equal(badEvent.status, 400);

      const sub = await call(base, 'POST', '/api/integrations/api/webhooks', manager(), {
        name: 'Hook', url: 'https://hooks.example.com/mca', events: ['lead.created'],
      });
      assert.equal(sub.status, 201, JSON.stringify(sub.body));
      const secret = sub.body.signingSecret;
      assert.match(secret, /^whsec_/);
      const overview = await call(base, 'GET', '/api/integrations/api/overview', manager());
      assert.ok(!JSON.stringify(overview.body).includes(secret));
      assert.ok(!JSON.stringify(overview.body).includes('secretEncrypted'));

      // Lead creation via API queues a signed delivery on the durable queue.
      const captured: Array<{ url: string; headers: any; body: string }> = [];
      __setWebhookFetchForTest((async (url: string, init: any) => {
        captured.push({ url, headers: init.headers, body: init.body });
        return new Response('ok', { status: 200 });
      }) as any);
      const keyRes = await call(base, 'POST', '/api/integrations/api/keys', manager(),
        { name: 'Writer', scopes: ['leads:write'] });
      const made = await call(base, 'POST', '/api/v1/leads', apiKeyHeaders(keyRes.body.key),
        { businessName: 'Delta Solar', email: 'd@delta.test' });
      assert.equal(made.status, 201);
      assert.equal(made.body.webhooksQueued, 1);
      let deliveries = await listWebhookDeliveries(1);
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0].status, 'pending');
      assert.ok(deliveries[0].jobId);

      const stats = await drainAll();
      assert.equal(stats.succeeded, 1);
      deliveries = await listWebhookDeliveries(1);
      assert.equal(deliveries[0].status, 'delivered');
      assert.equal(deliveries[0].responseStatus, 200);
      assert.equal(captured.length, 1);
      const ts = captured[0].headers['X-MCA-Timestamp'];
      const expected = `sha256=${createHmac('sha256', secret).update(`${ts}.${captured[0].body}`).digest('hex')}`;
      assert.equal(captured[0].headers['X-MCA-Signature'], expected);
      assert.equal(captured[0].headers['X-MCA-Event'], 'lead.created');
      assert.ok(captured[0].headers['X-MCA-Event-Id']);

      // 5xx -> failed (retryable); timeout -> UNKNOWN parked; redeliver -> delivered.
      __setWebhookFetchForTest((async () => new Response('err', { status: 500 })) as any);
      const made2 = await call(base, 'POST', '/api/v1/leads', apiKeyHeaders(keyRes.body.key),
        { businessName: 'Echo Plumbing', email: 'e@echo.test' });
      assert.equal(made2.body.webhooksQueued, 1);
      await drainAll();
      deliveries = await listWebhookDeliveries(1);
      const second = deliveries.find((d) => d.id !== deliveries[0].id)!;
      assert.equal(second.status, 'failed');
      assert.equal(second.attempts, 1);

      __setWebhookFetchForTest((async () => {
        const err: any = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }) as any);
      await assert.rejects(
        deliverWebhookDelivery({ organizationId: 1, deliveryId: second.id! }),
        /outcome unknown/i
      );
      deliveries = await listWebhookDeliveries(1);
      assert.equal(deliveries.find((d) => d.id === second.id)!.status, 'unknown');

      __setWebhookFetchForTest((async () => new Response('ok', { status: 200 })) as any);
      const redelivered = await call(base, 'POST',
        `/api/integrations/api/webhook-deliveries/${second.id}/redeliver`, manager());
      assert.equal(redelivered.status, 200, JSON.stringify(redelivered.body));
      await drainAll();
      deliveries = await listWebhookDeliveries(1);
      assert.equal(deliveries.find((d) => d.id === second.id)!.status, 'delivered');
    });
  } finally {
    restore();
  }
});

test('MCA-050 connectors: honest not-configured, meeting hook, Google sync (mocked)', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA } = await setup();
    await withServer(async (base) => {
      const overview = await call(base, 'GET', '/api/integrations/connectors/overview', manager());
      assert.equal(overview.status, 200, JSON.stringify(overview.body));
      const byType = Object.fromEntries(
        overview.body.connectors.map((c: any) => [c.connectorType, c]));
      assert.equal(byType.google_calendar.status, 'not_configured');
      assert.equal(byType.hubspot.status, 'not_configured');
      assert.equal(byType.hubspot.extensionPoint, true);
      assert.match(byType.salesforce.reason, /No Salesforce adapter/);

      // No invented provider integration.
      const hubspot = await call(base, 'PUT', '/api/integrations/connectors/hubspot',
        manager(), { name: 'HubSpot' });
      assert.equal(hubspot.status, 501);
      assert.equal(hubspot.body.code, 'CONNECTOR_NOT_AVAILABLE');

      // Meeting booked while unconfigured: event + job + honest log.
      const booked = await onMeetingBooked({
        organizationId: 1, leadId: leadA.id, sourceRef: 'test-meeting-1',
        note: 'Discovery call',
      });
      assert.ok(booked.calendarEventId && booked.jobId);
      const duplicate = await onMeetingBooked({
        organizationId: 1, leadId: leadA.id, sourceRef: 'test-meeting-1',
      });
      assert.equal(duplicate.calendarEventId, booked.calendarEventId);
      assert.equal(duplicate.jobId, null);
      await drainAll();
      let events = await listCalendarEvents(1);
      assert.equal(events.length, 1);
      assert.equal(events[0].status, 'not_configured');
      assert.equal(events[0].externalEventId, null);
      let logs = await listConnectorSyncLogs(1);
      assert.ok(logs.some((l) => l.status === 'skipped_unconfigured'));

      // Configure Google (env client + encrypted refresh token), mock API.
      process.env.MCA_ENCRYPTION_MASTER_KEY = MASTER_KEY;
      process.env.GOOGLE_CALENDAR_CLIENT_ID = 'test-client-id';
      process.env.GOOGLE_CALENDAR_CLIENT_SECRET = 'test-client-secret';
      process.env.GOOGLE_CALENDAR_REDIRECT_URI = 'https://example.com/oauth/callback';
      const saved = await call(base, 'PUT', '/api/integrations/connectors/google_calendar',
        manager(), { calendarId: 'primary', refreshToken: 'test-refresh-token-value' });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.connector.status, 'configured');
      assert.ok(!JSON.stringify(saved.body).includes('test-refresh-token-value'));

      const googleCalls: Array<{ url: string; init: any }> = [];
      __setConnectorFetchForTest((async (url: string, init: any = {}) => {
        googleCalls.push({ url: String(url), init });
        if (String(url).includes('oauth2.googleapis.com/token')) {
          assert.match(String(init.body), /grant_type=refresh_token/);
          return new Response(JSON.stringify({ access_token: 'test-access-token' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (init.method === 'POST') {
          const body = JSON.parse(init.body);
          assert.match(body.summary, /Alpha Roofing/);
          assert.ok(body.start.dateTime && body.end.dateTime);
          return new Response(JSON.stringify({ id: 'gcal-event-1' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          items: [{ id: 'gcal-event-1', summary: 'Meeting', start: { dateTime: '2026-12-21T10:00:00Z' }, end: { dateTime: '2026-12-21T10:30:00Z' }, status: 'confirmed' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as any);

      const resync = await call(base, 'POST',
        `/api/integrations/connectors/calendar-events/${booked.calendarEventId}/resync`, manager());
      assert.equal(resync.status, 200, JSON.stringify(resync.body));
      await drainAll();
      events = await listCalendarEvents(1);
      assert.equal(events[0].status, 'synced');
      assert.equal(events[0].externalEventId, 'gcal-event-1');
      logs = await listConnectorSyncLogs(1);
      assert.ok(logs.some((l) => l.connectorType === 'google_calendar' && l.status === 'success'));

      const listed = await call(base, 'GET',
        '/api/integrations/connectors/google-calendar/events', manager());
      assert.equal(listed.status, 200);
      assert.equal(listed.body.configured, true);
      assert.equal(listed.body.events[0].externalEventId, 'gcal-event-1');
    });
  } finally {
    restore();
  }
});

test('MCA-050 disposition hook: appointment_booked queues connector sync', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA } = await setup();
    const item = await insertDialerQueueItem({
      id: null, organizationId: 1, sessionId: 999, leadId: leadA.id,
      phoneE164: '+15035550101', status: 'wrap_up' as any,
      blockCode: null, blockReason: null, jobId: null, poolMemberId: null,
      fromNumber: null, disposition: null, dispositionNote: null,
      amdResult: null, sophiaConfigVersion: null, providerCallId: null,
      attempts: 1, queuedAt: null, dialedAt: new Date(), answeredAt: new Date(),
      completedAt: null, idempotencyKey: 'test-dialer-item-1',
      createdAt: null, updatedAt: null,
    });
    const result: any = await recordDialerDisposition(
      1, { userId: 2, email: 'manager@org1.test', role: 'SALES_MANAGER' } as any,
      { ip: null, userAgent: null }, item!.id!,
      { disposition: 'appointment_booked', note: 'Booked for tomorrow' }
    );
    assert.ok(result.meetingSync?.calendarEventId);
    assert.ok(result.meetingSync?.jobId);
    const events = await listCalendarEvents(1);
    assert.equal(events.length, 1);
    assert.equal(events[0].sourceType, 'appointment_booked_disposition');
    await drainAll();
    const after = await listCalendarEvents(1);
    assert.equal(after[0].status, 'not_configured'); // honest, not faked
  } finally {
    restore();
  }
});

test('MCA-050 generic CRM: CSV mapping/conflict, inbound signature, outbound sync', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA } = await setup();
    process.env.MCA_ENCRYPTION_MASTER_KEY = MASTER_KEY;
    await withServer(async (base) => {
      const saved = await call(base, 'PUT', '/api/integrations/connectors/generic_crm',
        manager(), {
          outboundUrl: 'https://crm.example.com/hooks/mca',
          fieldMapping: {
            company: 'businessName', email_address: 'email',
            phone_number: 'phone', city_name: 'city',
          },
        });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.connector.status, 'configured');
      const inboundSecret = saved.body.inboundSigningSecret;
      assert.match(inboundSecret, /^whsec_/);
      const overview = await call(base, 'GET', '/api/integrations/connectors/overview', manager());
      assert.ok(!JSON.stringify(overview.body).includes(inboundSecret));

      // CSV import: one new lead + one last-write-wins conflict on leadA city.
      const csv = [
        'company,email_address,phone_number,city_name',
        'Foxtrot Solar,fox@foxtrot.test,(503) 555-0144,Bend',
        'Alpha Roofing,ann@alpha.test,(503) 555-0101,Eugene',
      ].join('\n');
      const imported = await call(base, 'POST',
        '/api/integrations/connectors/generic-crm/import', manager(), { csv });
      assert.equal(imported.status, 200, JSON.stringify(imported.body));
      assert.equal(imported.body.created, 1);
      assert.equal(imported.body.updated, 1);
      assert.equal(imported.body.conflicts, 1);
      const updatedLead: any = await getDbLeadById(leadA.id);
      assert.equal(updatedLead.city, 'Eugene'); // incoming wins
      let logs = await listConnectorSyncLogs(1);
      const conflict = logs.find((l) => l.status === 'conflict');
      assert.ok(conflict, 'conflict recorded in sync log');
      assert.equal((conflict!.conflict as any).resolution, 'last_write_wins');
      assert.equal((conflict!.conflict as any).overwritten.city_name?.to ?? 
        (conflict!.conflict as any).overwritten.city?.to, 'Eugene');

      // CSV export uses mapped headers.
      const exported = await call(base, 'GET',
        '/api/integrations/connectors/generic-crm/export.csv', manager());
      assert.equal(exported.status, 200);
      assert.match(exported.text, /^company,email_address,phone_number,city_name/m);
      assert.match(exported.text, /Alpha Roofing/);

      // Inbound webhook: bad signature 401, good signature creates lead.
      const payload = JSON.stringify({
        lead: { company: 'Inbound Co', email_address: 'in@inbound.test', city_name: 'Salem' },
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const badSig = await fetch(`${base}/api/integrations/connectors/generic-crm/inbound/1`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MCA-Timestamp': ts, 'X-MCA-Signature': 'sha256=deadbeef',
        },
        body: payload,
      });
      assert.equal(badSig.status, 401);
      const signature = `sha256=${createHmac('sha256', inboundSecret).update(`${ts}.${payload}`).digest('hex')}`;
      const good = await fetch(`${base}/api/integrations/connectors/generic-crm/inbound/1`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MCA-Timestamp': ts, 'X-MCA-Signature': signature,
        },
        body: payload,
      });
      assert.equal(good.status, 200);
      const goodBody: any = await good.json();
      assert.equal(goodBody.action, 'created');

      // Org without a connector secret: inbound fails closed 503.
      const unconfigured = await fetch(`${base}/api/integrations/connectors/generic-crm/inbound/2`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MCA-Timestamp': ts, 'X-MCA-Signature': signature,
        },
        body: payload,
      });
      assert.equal(unconfigured.status, 503);

      // Outbound sync: signed POST to the CRM endpoint (mocked).
      const captured: Array<{ headers: any; body: string }> = [];
      __setConnectorFetchForTest((async (_url: string, init: any) => {
        captured.push({ headers: init.headers, body: init.body });
        return new Response('ok', { status: 200 });
      }) as any);
      const queued = await call(base, 'POST',
        '/api/integrations/connectors/generic-crm/sync-lead', manager(), { leadId: leadA.id });
      assert.equal(queued.status, 200, JSON.stringify(queued.body));
      await drainAll();
      assert.equal(captured.length, 1);
      const outTs = captured[0].headers['X-MCA-Timestamp'];
      const expected = `sha256=${createHmac('sha256', inboundSecret).update(`${outTs}.${captured[0].body}`).digest('hex')}`;
      assert.equal(captured[0].headers['X-MCA-Signature'], expected);
      assert.match(captured[0].body, /Alpha Roofing/);
      logs = await listConnectorSyncLogs(1);
      assert.ok(logs.some((l) => l.direction === 'outbound' && l.status === 'success'));
    });
  } finally {
    restore();
  }
});

test('MCA-049 OpenAPI served + management authorisation', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    await withServer(async (base) => {
      const spec = await call(base, 'GET', '/api/v1/openapi.json',
        { 'Content-Type': 'application/json' });
      assert.equal(spec.status, 200);
      assert.equal(spec.body.openapi, '3.1.0');
      for (const pathName of ['/leads', '/leads/{id}', '/segments', '/campaigns',
        '/campaigns/{id}/launch', '/conversations', '/conversations/{id}/reply',
        '/oauth/token']) {
        assert.ok(spec.body.paths[pathName], `OpenAPI missing ${pathName}`);
      }
      assert.ok(spec.body.components.securitySchemes.apiKey);
      assert.ok(spec.body.components.securitySchemes.oauth);
      assert.match(spec.body.info.description, /cross-org ids return 404/i);

      const sdrOverview = await call(base, 'GET', '/api/integrations/api/overview', sdr());
      assert.equal(sdrOverview.status, 403);
      const managerOverview = await call(base, 'GET', '/api/integrations/api/overview', manager());
      assert.equal(managerOverview.status, 200);
      assert.equal(managerOverview.body.storeAvailable, true);
      assert.equal(managerOverview.body.openApiUrl, '/api/v1/openapi.json');
      const adminConnectors = await call(base, 'GET', '/api/integrations/connectors/overview', admin());
      assert.equal(adminConnectors.status, 200);
    });
  } finally {
    restore();
  }
});
