/**
 * Contract tests (Sprint 7 batch C, MCA-060).
 *
 * Pins the wire contracts external parties depend on, with mocked
 * providers only (no real network/keys/sends/calls):
 *  - Public API v1 shapes + OpenAPI spec <-> route table consistency
 *  - Outbound webhook payload signing/verification (X-MCA-*)
 *  - Sophia home-PC agent heartbeat/poll/call-sync contract
 *  - Telnyx webhook payload fixtures (inbound SMS, delivery status,
 *    voice initiated/recording) with Ed25519 test signatures
 *  - SSO/OIDC claim contract (discovery, ID-token claims, rejection)
 *
 * Run with the E2E suite: npm run test:e2e
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { SignJWT, generateKeyPair } from 'jose';
import { app } from '../server.js';
import {
  setupTestAuth,
  setupTestTelnyxWebhookKeys,
} from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  createDbLead,
  getDbAllSmsMessages,
} from '../src/db/repository.js';
import {
  __resetInMemoryJobStoreForTest,
  getJobStore,
} from '../src/db/jobQueueRepository.js';
import {
  __resetMemoryAuditForTest,
  __resetMemorySendersForTest,
} from '../src/db/sprint2Repository.js';
import { __resetMemoryBillingForTest } from '../src/db/billingRepository.js';
import { __resetMemoryPublicApiForTest } from '../src/db/publicApiRepository.js';
import { __resetMemoryLeadManagementForTest } from '../src/db/leadManagementRepository.js';
import { __resetMemoryCallingForTest } from '../src/db/callingRepository.js';
import { buildOpenApiSpec } from '../src/server/publicApiOpenApi.js';
import {
  API_SCOPES,
  WEBHOOK_EVENTS,
  __setWebhookFetchForTest,
  signWebhookPayload,
  webhookDeliveryJobHandler,
} from '../src/server/publicApiService.js';
import { drainJobQueue } from '../src/server/jobQueue.js';
import { discoverOidc, verifyOidcIdToken } from '../src/server/securityCore.js';
import {
  __clearInMemoryVoiceCallsForTest,
  __getInMemoryVoiceCallsForTest,
} from '../src/services/telnyxVoiceWebhook.js';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => { server.closeAllConnections?.(); server.close(() => resolve()); })
        .catch((err) => { server.closeAllConnections?.(); server.close(() => reject(err)); });
    });
    server.on('error', reject);
  });
}

const bearer = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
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
  return { status: res.status, body: parsed };
}

function resetStores() {
  __resetInMemoryTestState();
  __resetInMemoryJobStoreForTest();
  __resetMemoryAuditForTest();
  __resetMemorySendersForTest();
  __resetMemoryBillingForTest();
  __resetMemoryPublicApiForTest();
  __resetMemoryLeadManagementForTest();
  __resetMemoryCallingForTest();
}

test('contract: OpenAPI spec paths/methods match the public API route table', () => {
  const spec: any = buildOpenApiSpec();
  assert.equal(spec.openapi, '3.1.0');
  assert.deepEqual(spec.servers, [{ url: '/api/v1' }]);

  const specOps = new Set<string>();
  for (const [pathName, ops] of Object.entries<any>(spec.paths)) {
    for (const method of Object.keys(ops)) {
      specOps.add(`${method.toUpperCase()} ${pathName.replace('{id}', ':id')}`);
    }
  }

  const routesSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/routes/publicApiRoutes.ts'), 'utf8'
  );
  const routeOps = new Set<string>();
  for (const m of routesSrc.matchAll(/router\.(get|post|patch|delete|put)\('(\/v1\/[^']+)'/g)) {
    routeOps.add(`${m[1].toUpperCase()} ${m[2].replace('/v1', '')}`);
  }
  // Campaign pause/resume/cancel are registered in a loop.
  for (const action of ['pause', 'resume', 'cancel']) {
    routeOps.add(`POST /campaigns/:id/${action}`);
  }

  assert.deepEqual(
    [...specOps].sort(),
    [...routeOps].sort(),
    'every documented operation exists and every v1 route is documented'
  );

  // Security schemes + scopes/events named in the spec are the real ones.
  assert.ok(spec.components.securitySchemes.apiKey);
  assert.ok(spec.components.securitySchemes.oauth);
  const oauthScopes = Object.keys(
    spec.components.securitySchemes.oauth.flows.clientCredentials.scopes
  );
  assert.deepEqual(oauthScopes.sort(), [...API_SCOPES].sort());
  for (const event of WEBHOOK_EVENTS) {
    assert.ok(spec.info.description.includes(event), `spec names webhook event ${event}`);
  }
  // Lead schema is the shape contract checked live below.
  const leadProps = Object.keys(spec.components.schemas.Lead.properties);
  for (const required of ['id', 'businessName', 'phone', 'email', 'city']) {
    assert.ok(leadProps.includes(required), `Lead schema has ${required}`);
  }
});

test('contract: public API v1 lead + error shapes over HTTP', async () => {
  resetStores();
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'contract-manager-token', id: 22, uid: 'uid-contract-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
    ],
  });
  try {
    await withServer(async (base) => {
      // Spec is public (shapes only, no tenant data).
      const specRes = await call(base, 'GET', '/api/v1/openapi.json', {});
      assert.equal(specRes.status, 200);
      assert.equal(specRes.body.openapi, '3.1.0');

      const keyRes = await call(base, 'POST', '/api/integrations/api/keys', bearer('contract-manager-token'), {
        name: 'Contract key', scopes: ['leads:read', 'leads:write'],
      });
      assert.equal(keyRes.status, 201, JSON.stringify(keyRes.body));
      const headers = { 'Content-Type': 'application/json', 'X-Api-Key': keyRes.body.key };

      const made = await call(base, 'POST', '/api/v1/leads', headers, {
        businessName: 'Contract Co', contactName: 'Cory', phone: '(503) 555-0180',
        email: 'cory@contract.test', city: 'Bend',
      });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      assert.equal(made.body.success, true);
      const lead = made.body.lead;
      const specLeadProps = new Set(
        Object.keys((buildOpenApiSpec() as any).components.schemas.Lead.properties)
      );
      for (const key of Object.keys(lead)) {
        assert.ok(specLeadProps.has(key), `lead field "${key}" is documented in the Lead schema`);
      }
      assert.equal(lead.businessName, 'Contract Co');
      assert.equal(typeof lead.id, 'number');

      const list = await call(base, 'GET', '/api/v1/leads', headers);
      assert.equal(list.status, 200);
      assert.equal(list.body.success, true);
      assert.equal(list.body.total, 1);
      assert.ok(Array.isArray(list.body.leads));

      // Error contract: { success: false, error: string, code: string }.
      const missing = await call(base, 'GET', '/api/v1/leads/999999', headers);
      assert.equal(missing.status, 404);
      assert.equal(missing.body.success, false);
      assert.equal(typeof missing.body.error, 'string');
      assert.equal(typeof missing.body.code, 'string');
      const unauth = await call(base, 'GET', '/api/v1/leads', { 'Content-Type': 'application/json' });
      assert.equal(unauth.status, 401);
      assert.equal(unauth.body.success, false);
      assert.equal(unauth.body.code, 'API_CREDENTIAL_MISSING');
    });
  } finally {
    auth.cleanup();
  }
});

test('contract: outbound webhook signing verifies and tampering fails', async () => {
  // Pure signing contract, verified independently of the signer.
  const secret = 'whsec_contract_test_secret';
  const timestamp = '1767225600';
  const body = JSON.stringify({ event: 'lead.created', data: { id: 1 } });
  const signature = signWebhookPayload(secret, timestamp, body);
  assert.match(signature, /^sha256=[0-9a-f]{64}$/);
  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
  assert.ok(timingSafeEqual(Buffer.from(signature), Buffer.from(expected)));
  const tampered = signWebhookPayload(secret, timestamp, body.replace('"id":1', '"id":2'));
  assert.notEqual(tampered, signature);
  assert.notEqual(signWebhookPayload(secret, '1767225601', body), signature, 'timestamp is signed');

  // Live delivery contract: headers + signed raw body via mocked fetch.
  resetStores();
  const prevKey = process.env.MCA_ENCRYPTION_MASTER_KEY;
  process.env.MCA_ENCRYPTION_MASTER_KEY = 'test-master-key-at-least-16-chars';
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'contract-manager-token', id: 22, uid: 'uid-contract-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
    ],
  });
  const captured: Array<{ url: string; headers: any; body: string }> = [];
  __setWebhookFetchForTest((async (url: string, init: any) => {
    captured.push({ url, headers: init.headers, body: init.body });
    return new Response('ok', { status: 200 });
  }) as any);
  try {
    await withServer(async (base) => {
      const sub = await call(base, 'POST', '/api/integrations/api/webhooks', bearer('contract-manager-token'), {
        name: 'Contract hook', url: 'https://hooks.example.com/mca', events: ['lead.created'],
      });
      assert.equal(sub.status, 201, JSON.stringify(sub.body));
      const signingSecret = sub.body.signingSecret;
      assert.match(signingSecret, /^whsec_/);

      const keyRes = await call(base, 'POST', '/api/integrations/api/keys', bearer('contract-manager-token'), {
        name: 'Writer', scopes: ['leads:write'],
      });
      const made = await call(base, 'POST', '/api/v1/leads',
        { 'Content-Type': 'application/json', 'X-Api-Key': keyRes.body.key },
        { businessName: 'Webhook Contract Co', email: 'w@webhook.test' });
      assert.equal(made.status, 201);
      assert.equal(made.body.webhooksQueued, 1);

      const stats = await drainJobQueue(getJobStore(), {
        webhook_delivery: webhookDeliveryJobHandler,
      }, { workerId: 'contract-worker', maxJobs: 10 });
      assert.equal(stats.succeeded, 1);
      assert.equal(captured.length, 1);
      const delivery = captured[0];
      assert.equal(delivery.headers['X-MCA-Event'], 'lead.created');
      assert.ok(delivery.headers['X-MCA-Event-Id']);
      assert.ok(delivery.headers['X-MCA-Delivery-Id']);
      const ts = delivery.headers['X-MCA-Timestamp'];
      const verify = `sha256=${createHmac('sha256', signingSecret).update(`${ts}.${delivery.body}`).digest('hex')}`;
      assert.equal(delivery.headers['X-MCA-Signature'], verify);
      const payload = JSON.parse(delivery.body);
      assert.equal(payload.event ?? payload.eventType ?? 'lead.created', 'lead.created');
    });
  } finally {
    __setWebhookFetchForTest(null);
    if (prevKey === undefined) delete process.env.MCA_ENCRYPTION_MASTER_KEY;
    else process.env.MCA_ENCRYPTION_MASTER_KEY = prevKey;
    auth.cleanup();
  }
});

test('contract: Sophia agent heartbeat/poll/call-sync shapes and auth', async () => {
  resetStores();
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'contract-org2-token', id: 30, uid: 'uid-contract-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  try {
    const leadOrg1: any = await createDbLead({
      lead_id: 'CONTRACT-ORG1', business_name: 'Own Org Co',
      phone: '(503) 555-0190', pipeline_stage: 'New Lead',
    }, undefined, { organizationId: 1 });
    const leadOrg2: any = await createDbLead({
      lead_id: 'CONTRACT-ORG2', business_name: 'Other Org Co',
      phone: '(503) 555-0191', pipeline_stage: 'New Lead',
    }, undefined, { organizationId: 2 });
    await withServer(async (base) => {
      const created = await call(base, 'POST', '/api/calling/agents', bearer(auth.adminToken), {
        name: 'Contract Home PC', agentKey: 'contract-pc',
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.success, true);
      const token = created.body.agentToken;
      assert.match(token, /^sophia_/);
      assert.equal(created.body.agent.online, false, 'no heartbeat yet = honestly offline');
      assert.ok(Array.isArray(created.body.pcSetup));

      const agentHeaders = { 'Content-Type': 'application/json', 'x-sophia-agent-token': token };
      const bad = await call(base, 'POST', '/api/calling/agent/heartbeat',
        { 'Content-Type': 'application/json', 'x-sophia-agent-token': 'wrong' },
        { agentKey: 'contract-pc' });
      assert.equal(bad.status, 403);
      assert.equal(bad.body.code, 'AGENT_TOKEN_INVALID');

      const beat = await call(base, 'POST', '/api/calling/agent/heartbeat', agentHeaders, {
        agentKey: 'contract-pc', agentVersion: '1.0.0', capabilities: { inbound: true },
      });
      assert.equal(beat.status, 200, JSON.stringify(beat.body));
      assert.equal(beat.body.success, true);
      assert.equal(beat.body.agent.online, true);

      const poll = await call(base, 'GET', '/api/calling/agent/poll', {
        'x-sophia-agent-token': token, 'x-sophia-agent-key': 'contract-pc',
      });
      assert.equal(poll.status, 200, JSON.stringify(poll.body));
      assert.ok(Array.isArray(poll.body.pendingInboundCalls));

      const syncBody = {
        agentKey: 'contract-pc', idempotencyKey: 'contract-sync-1',
        callControlId: 'cc-contract-1', leadId: leadOrg1.id, outcome: 'completed',
        disposition: 'callback_requested', summary: 'Contract sync.',
        transcript: 'Sophia: hi. Caller: Friday.', durationSeconds: 60,
        recordingTelnyxId: 'rec-contract-1',
      };
      const sync1 = await call(base, 'POST', '/api/calling/agent/call-sync', agentHeaders, syncBody);
      assert.equal(sync1.status, 200, JSON.stringify(sync1.body));
      assert.equal(sync1.body.duplicate, false);
      const sync2 = await call(base, 'POST', '/api/calling/agent/call-sync', agentHeaders, syncBody);
      assert.equal(sync2.body.duplicate, true, 'call-sync is idempotent on idempotencyKey');

      const crossOrg = await call(base, 'POST', '/api/calling/agent/call-sync', agentHeaders, {
        agentKey: 'contract-pc', idempotencyKey: 'contract-sync-2',
        leadId: leadOrg2.id, outcome: 'completed',
      });
      assert.equal(crossOrg.status, 404, 'agent token is pinned to its organisation');
    });
  } finally {
    auth.cleanup();
  }
});

test('contract: Telnyx webhook fixtures (inbound SMS, delivery status, voice recording)', async () => {
  resetStores();
  __clearInMemoryVoiceCallsForTest();
  const signer = setupTestTelnyxWebhookKeys();
  try {
    await createDbLead({
      lead_id: 'CONTRACT-TELNYX-1', business_name: 'Fixture Roofing',
      phone: '(503) 555-0195', phone_e164: '+15035550195', pipeline_stage: 'New Lead',
    });
    await withServer(async (base) => {
      const post = async (pathName: string, payload: any, signed = true) => {
        const rawBody = JSON.stringify(payload);
        const res = await fetch(`${base}${pathName}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(signed ? signer.signBody(rawBody) : {}),
          },
          body: rawBody,
        });
        return { status: res.status, body: await res.json().catch(() => ({})) as any };
      };

      // Inbound SMS fixture (Telnyx message.received shape).
      const inbound = {
        data: {
          id: 'evt-contract-sms-1',
          event_type: 'message.received',
          occurred_at: '2026-12-20T00:00:00Z',
          payload: {
            id: 'msg-contract-in-1',
            direction: 'inbound',
            from: { phone_number: '+15035550195' },
            to: [{ phone_number: '+18333130053' }],
            text: 'Yes, please send the quote.',
            received_at: '2026-12-20T00:00:00Z',
          },
        },
      };
      const unsigned = await post('/api/sms/webhook', inbound, false);
      assert.equal(unsigned.status, 401, 'unsigned Telnyx webhooks are rejected');
      const received = await post('/api/sms/webhook', inbound);
      assert.equal(received.status, 200, JSON.stringify(received.body));
      const messages: any[] = await getDbAllSmsMessages({ organizationId: 1 } as any).catch(() => []);
      assert.ok(
        JSON.stringify(messages).includes('Yes, please send the quote.'),
        'inbound fixture is stored'
      );

      // Delivery-status fixture (message.finalized with recipient status).
      const finalized = await post('/api/sms/webhook', {
        data: {
          id: 'evt-contract-sms-2',
          event_type: 'message.finalized',
          payload: {
            id: 'msg-contract-out-1',
            direction: 'outbound',
            from: { phone_number: '+18333130053' },
            to: [{ phone_number: '+15035550195', status: 'delivered' }],
            text: 'Your quote is ready.',
          },
        },
      });
      assert.equal(finalized.status, 200, JSON.stringify(finalized.body));

      // Voice fixtures: initiated -> recording.saved.
      const initiated = await post('/webhooks/telnyx/voice', {
        data: {
          id: 'evt-contract-voice-1',
          event_type: 'call.initiated',
          payload: {
            call_control_id: 'v3:contract-call-1',
            direction: 'outgoing',
            from: '+18333130053',
            to: '+15035550195',
            client_state: Buffer.from(JSON.stringify({ leadId: 'CONTRACT-TELNYX-1' })).toString('base64'),
          },
        },
      });
      assert.equal(initiated.status, 200, JSON.stringify(initiated.body));
      assert.equal(initiated.body.success, true);
      assert.equal(initiated.body.eventType, 'call.initiated');

      const recording = await post('/webhooks/telnyx/voice', {
        data: {
          id: 'evt-contract-voice-2',
          event_type: 'call.recording.saved',
          payload: {
            call_control_id: 'v3:contract-call-1',
            recording_urls: { mp3: 'https://cdn.telnyx.com/recordings/contract.mp3' },
          },
        },
      });
      assert.equal(recording.status, 200, JSON.stringify(recording.body));
      assert.equal(recording.body.eventType, 'call.recording.saved');
      const calls = __getInMemoryVoiceCallsForTest();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].recordingUrl, 'https://cdn.telnyx.com/recordings/contract.mp3');
    });
  } finally {
    signer.cleanup();
  }
});

test('contract: SSO/OIDC discovery + ID-token claim contract', async () => {
  const discovery = await discoverOidc('https://idp.example.test', async (url: string) => {
    assert.equal(url, 'https://idp.example.test/.well-known/openid-configuration');
    return {
      ok: true,
      json: async () => ({
        issuer: 'https://idp.example.test',
        authorization_endpoint: 'https://idp.example.test/authorize',
        token_endpoint: 'https://idp.example.test/token',
        jwks_uri: 'https://idp.example.test/jwks',
      }),
    };
  });
  assert.equal(discovery.issuer, 'https://idp.example.test');
  assert.equal(discovery.authorizationEndpoint, 'https://idp.example.test/authorize');
  assert.equal(discovery.tokenEndpoint, 'https://idp.example.test/token');
  assert.equal(discovery.jwksUri, 'https://idp.example.test/jwks');
  await assert.rejects(
    discoverOidc('https://idp.example.test', async () => ({
      ok: true,
      json: async () => ({
        issuer: 'https://evil.example.test',
        authorization_endpoint: 'https://evil.example.test/authorize',
        token_endpoint: 'https://evil.example.test/token',
        jwks_uri: 'https://evil.example.test/jwks',
      }),
    })),
    (err: any) => err.code === 'OIDC_ISSUER_MISMATCH'
  );

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const token = await new SignJWT({
    email: 'user@example.com', email_verified: true, name: 'Contract User', nonce: 'contract-nonce',
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer('https://idp.example.test')
    .setAudience('mca-client')
    .setSubject('contract-user-1')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
  const claims: any = await verifyOidcIdToken({
    idToken: token, issuer: 'https://idp.example.test', audience: 'mca-client',
    expectedNonce: 'contract-nonce', keyOverride: publicKey,
  });
  assert.equal(claims.sub, 'contract-user-1');
  assert.equal(claims.email, 'user@example.com');
  assert.equal(claims.iss, 'https://idp.example.test');
  assert.equal(claims.aud, 'mca-client');
  assert.ok(typeof claims.exp === 'number' && claims.exp > Math.floor(Date.now() / 1000));

  await assert.rejects(
    verifyOidcIdToken({ idToken: token, issuer: 'https://idp.example.test', audience: 'other-client', keyOverride: publicKey }),
    (err: any) => err.code === 'OIDC_TOKEN_INVALID'
  );
  await assert.rejects(
    verifyOidcIdToken({
      idToken: token, issuer: 'https://idp.example.test', audience: 'mca-client',
      expectedNonce: 'wrong-nonce', keyOverride: publicKey,
    }),
    (err: any) => err.code === 'OIDC_NONCE_MISMATCH'
  );
  // No JWKS configured: fail closed, never accept on shape alone.
  await assert.rejects(
    verifyOidcIdToken({ idToken: token, issuer: 'https://idp.example.test', audience: 'mca-client' }),
    (err: any) => err.code === 'SSO_NOT_CONFIGURED'
  );
});
