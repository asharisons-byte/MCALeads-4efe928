import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  getDbLeadById,
} from '../src/db/repository.js';
import {
  getFirebaseProjectId,
  setFirebaseTokenVerifierForTest,
} from '../src/middleware/auth.js';
import { app } from '../server.js';
import { setupTestAuth, seedTestConsent } from './helpers/testAuthHelper.js';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      fn(baseUrl)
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

test('getFirebaseProjectId uses FIREBASE_PROJECT_ID / VITE_FIREBASE_PROJECT_ID without deprecated default', () => {
  const prevServer = process.env.FIREBASE_PROJECT_ID;
  const prevVite = process.env.VITE_FIREBASE_PROJECT_ID;
  try {
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.VITE_FIREBASE_PROJECT_ID;
    assert.equal(getFirebaseProjectId(), null); // fail closed, no production fallback

    process.env.VITE_FIREBASE_PROJECT_ID = 'vite-proj-123';
    assert.equal(getFirebaseProjectId(), 'vite-proj-123');

    process.env.FIREBASE_PROJECT_ID = 'server-proj-456';
    assert.equal(getFirebaseProjectId(), 'server-proj-456');
  } finally {
    if (prevServer === undefined) delete process.env.FIREBASE_PROJECT_ID;
    else process.env.FIREBASE_PROJECT_ID = prevServer;
    if (prevVite === undefined) delete process.env.VITE_FIREBASE_PROJECT_ID;
    else process.env.VITE_FIREBASE_PROJECT_ID = prevVite;
  }
});

test('Security Auth & RBAC: unauthenticated 401, WebRTC SIP secret redaction, tenant isolation, role bounds, mass assignment & SSRF guards', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550000", "+15035553001", "+15035553002", "+15035554001", "+15035559123"]);

  const auth = setupTestAuth({
    adminUid: 'uid-org1-director',
    adminEmail: 'director@org1.test',
    adminRole: 'AGENCY_DIRECTOR',
    organizationId: 1,
    extraUsers: [
      {
        token: 'tok-org1-sdr',
        id: 20,
        uid: 'uid-org1-sdr',
        email: 'sdr@org1.test',
        displayName: 'Org1 SDR',
        role: 'SDR',
        organizationId: 1,
      },
      {
        token: 'tok-org2-director',
        id: 30,
        uid: 'uid-org2-director',
        email: 'director@org2.test',
        displayName: 'Org2 Director',
        role: 'AGENCY_DIRECTOR',
        organizationId: 2,
      },
      {
        token: 'tok-suspended',
        id: 40,
        uid: 'uid-suspended',
        email: 'suspended@org1.test',
        displayName: 'Suspended Rep',
        role: 'SDR',
        status: 'suspended',
        organizationId: 1,
      },
    ],
  });

  // Uninvited user (valid Firebase token, NO DB user row)
  const baseVerifier = (tok: string) => {
    if (tok === 'tok-uninvited') {
      return { uid: 'uid-uninvited', email: 'stranger@outside.test', email_verified: true };
    }
    if (tok === 'test-admin-token') {
      return { uid: 'uid-org1-director', email: 'director@org1.test', email_verified: true };
    }
    if (tok === 'tok-org1-sdr') {
      return { uid: 'uid-org1-sdr', email: 'sdr@org1.test', email_verified: true };
    }
    if (tok === 'tok-org2-director') {
      return { uid: 'uid-org2-director', email: 'director@org2.test', email_verified: true };
    }
    if (tok === 'tok-suspended') {
      return { uid: 'uid-suspended', email: 'suspended@org1.test', email_verified: true };
    }
    return null;
  };
  setFirebaseTokenVerifierForTest(baseVerifier);

  const prevSecret = process.env.WEBAPP_SECRET;
  const prevTelnyxKey = process.env.TELNYX_API_KEY;
  process.env.WEBAPP_SECRET = 'super-secret-agent-key';
  delete process.env.TELNYX_API_KEY;

  try {
    // Seed Org 1 lead assigned to Org 1 SDR, Org 1 lead assigned to another rep, and Org 2 lead
    const org1SdrLead: any = await createDbLead({
      lead_id: 'SEC-ORG1-SDR',
      business_name: 'Org1 SDR Plumbing',
      phone: '+15035553001',
      assignedUserId: 20,
      owner: 'Org1 SDR',
      organizationId: 1,
    });
    const org1OtherLead: any = await createDbLead({
      lead_id: 'SEC-ORG1-OTHER',
      business_name: 'Org1 Unassigned Heating',
      phone: '+15035553002',
      assignedUserId: 99,
      owner: 'Other Rep',
      organizationId: 1,
    });
    await createDbLead(
      {
        lead_id: 'SEC-ORG2-LEAD',
        business_name: 'Org2 Roofing',
        phone: '+15035554001',
      },
      undefined,
      { organizationId: 2 }
    );

    await withServer(async (baseUrl) => {
      // 1. Sensitive endpoints return 401 when unauthenticated
      const unauthEndpoints: Array<{ method: string; path: string; body?: any }> = [
        { method: 'GET', path: '/api/telephony/webrtc/token' },
        { method: 'GET', path: '/api/leads' },
        { method: 'POST', path: '/api/leads', body: { business_name: 'Rogue' } },
        { method: 'POST', path: '/api/leads/batch-import', body: { rows: [] } },
        { method: 'POST', path: '/api/sms/send', body: { to: '+15035550000', content: 'hi' } },
        { method: 'GET', path: '/api/calls' },
        { method: 'GET', path: '/api/ai-workforce/stats' },
        { method: 'POST', path: '/api/ai/chat-sophia', body: { message: 'hi' } },
        { method: 'POST', path: '/api/ai/analyze-sms-reply', body: { replyText: 'hi' } },
        { method: 'GET', path: '/api/integrations/status' },
        { method: 'GET', path: '/api/integrations/webhooks/history' },
        { method: 'GET', path: '/api/users' },
      ];

      for (const ep of unauthEndpoints) {
        const res = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
          body: ep.body ? JSON.stringify(ep.body) : undefined,
        });
        assert.equal(res.status, 401, `Expected 401 for unauthenticated ${ep.method} ${ep.path}`);
      }

      // 2. Uninvited & suspended users fail closed with 403 NO_INVITE / ACCOUNT_INACTIVE
      const uninvitedRes = await fetch(`${baseUrl}/api/leads`, {
        headers: { Authorization: 'Bearer tok-uninvited' },
      });
      assert.equal(uninvitedRes.status, 403);
      assert.equal((await uninvitedRes.json()).code, 'NO_INVITE');

      const suspendedRes = await fetch(`${baseUrl}/api/leads`, {
        headers: { Authorization: 'Bearer tok-suspended' },
      });
      assert.equal(suspendedRes.status, 403);
      assert.equal((await suspendedRes.json()).code, 'ACCOUNT_INACTIVE');

      // 3. Authenticated /api/telephony/webrtc/token never exposes plaintext SIP password & disables caching
      const webrtcRes = await fetch(`${baseUrl}/api/telephony/webrtc/token`, {
        headers: auth.authHeaders,
      });
      assert.ok([200, 503].includes(webrtcRes.status));
      assert.match(String(webrtcRes.headers.get('cache-control') || ''), /no-store/i);
      const webrtcJson = await webrtcRes.json();
      assert.equal('sipPassword' in webrtcJson, false);
      assert.equal('sip_password' in webrtcJson, false);
      assert.notEqual(webrtcJson.authMethod, 'sip_credentials');

      // 4. Cross-tenant organization isolation
      const org2LeadsRes = await fetch(`${baseUrl}/api/leads`, {
        headers: { Authorization: 'Bearer tok-org2-director' },
      });
      assert.equal(org2LeadsRes.status, 200);
      const org2LeadsJson = await org2LeadsRes.json();
      assert.equal(org2LeadsJson.leads.length, 1);
      assert.equal(org2LeadsJson.leads[0].leadId, 'SEC-ORG2-LEAD');

      // Org 2 director cannot fetch Org 1 lead by ID
      const crossOrgGet = await fetch(`${baseUrl}/api/leads/SEC-ORG1-SDR`, {
        headers: { Authorization: 'Bearer tok-org2-director' },
      });
      assert.ok([403, 404].includes(crossOrgGet.status));

      // Spoofed organizationId in POST body cannot create leads in Org 2 when caller is in Org 1
      const spoofCreateRes = await fetch(`${baseUrl}/api/leads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({
          lead_id: 'SEC-SPOOF-ORG',
          business_name: 'Spoofed Org Co',
          phone: '+15035559123',
          organizationId: 2,
          organization_id: 2,
        }),
      });
      assert.ok([200, 201].includes(spoofCreateRes.status));
      const createdSpoofLead = await getDbLeadById('SEC-SPOOF-ORG');
      assert.equal(createdSpoofLead?.organizationId, 1);

      // 5. SDR role scoping: can access assigned lead, forbidden from unassigned lead
      const sdrOwnRes = await fetch(`${baseUrl}/api/leads/${org1SdrLead.leadId}`, {
        headers: { Authorization: 'Bearer tok-org1-sdr' },
      });
      assert.equal(sdrOwnRes.status, 200);

      const sdrOtherRes = await fetch(`${baseUrl}/api/leads/${org1OtherLead.leadId}`, {
        headers: { Authorization: 'Bearer tok-org1-sdr' },
      });
      assert.equal(sdrOtherRes.status, 403);

      // SDR cannot access admin-only integration or user routes
      const sdrUsersRes = await fetch(`${baseUrl}/api/users`, {
        headers: { Authorization: 'Bearer tok-org1-sdr' },
      });
      assert.equal(sdrUsersRes.status, 403);

      const sdrWebhookHistRes = await fetch(`${baseUrl}/api/integrations/webhooks/history`, {
        headers: { Authorization: 'Bearer tok-org1-sdr' },
      });
      assert.equal(sdrWebhookHistRes.status, 403);

      // 6. SSRF guard on /api/import/google-sheet blocks metadata & non-docs.google.com URLs
      const ssrfRes = await fetch(`${baseUrl}/api/import/google-sheet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
      });
      assert.equal(ssrfRes.status, 400);

      // 7. Timing-safe X-MCA-Secret on /api/call-callback/webhook fails closed when wrong or missing
      const noSecretWebhook = await fetch(`${baseUrl}/api/call-callback/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callControlId: 'cc-1' }),
      });
      assert.equal(noSecretWebhook.status, 401);

      const badSecretWebhook = await fetch(`${baseUrl}/api/call-callback/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-mca-secret': 'wrong-secret',
        },
        body: JSON.stringify({ callControlId: 'cc-1' }),
      });
      assert.equal(badSecretWebhook.status, 401);

      // Verify /api/health remains accessible for runtime checks
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
    });
  } finally {
    auth.cleanup();
    if (prevSecret === undefined) delete process.env.WEBAPP_SECRET;
    else process.env.WEBAPP_SECRET = prevSecret;
    if (prevTelnyxKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevTelnyxKey;
  }
});
