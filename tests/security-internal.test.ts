/**
 * Internal security test suite (Sprint 7 batch B, MCA-058 pen-test
 * readiness): authz, tenant isolation, injection-shaped input, XSS
 * handling, security headers and rate limiting against the real
 * Express app. This is an internal suite — NOT an external
 * penetration test, and no such test is claimed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { __resetInMemorySmsTestState } from '../src/db/repository.js';
import { __resetMemorySecurityComplianceForTest } from '../src/db/securityComplianceRepository.js';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';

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

const json = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});

test('MCA-058 internal: authz + tenant isolation on security/compliance API', async () => {
  __resetInMemorySmsTestState();
  __resetMemorySecurityComplianceForTest();
  const prevKey = process.env.MCA_ENCRYPTION_MASTER_KEY;
  process.env.MCA_ENCRYPTION_MASTER_KEY = 'test-master-key-at-least-16-chars';
  const auth = setupTestAuth({
    adminUid: 'uid-sec-director', adminEmail: 'director@org1.test',
    adminRole: 'AGENCY_DIRECTOR', organizationId: 1,
    extraUsers: [
      { token: 'sec-sdr-token', id: 20, uid: 'uid-sec-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'sec-manager-token', id: 21, uid: 'uid-sec-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sec-org2-token', id: 30, uid: 'uid-sec-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  try {
    await withServer(async (base) => {
      // Unauthenticated -> 401.
      let res = await fetch(`${base}/api/security/policy`);
      assert.equal(res.status, 401);
      res = await fetch(`${base}/api/compliance/controls`);
      assert.equal(res.status, 401);

      // SDR + manager cannot read/write security policy (director only).
      for (const token of ['sec-sdr-token', 'sec-manager-token']) {
        res = await fetch(`${base}/api/security/policy`, { headers: json(token) });
        assert.equal(res.status, 403, `${token} policy read denied`);
        const body: any = await res.json();
        assert.equal(body.code, 'PERMISSION_DENIED');
      }
      // SDR cannot read compliance; manager can.
      res = await fetch(`${base}/api/compliance/controls`, { headers: json('sec-sdr-token') });
      assert.equal(res.status, 403);
      res = await fetch(`${base}/api/compliance/controls`, { headers: json('sec-manager-token') });
      assert.equal(res.status, 200);
      const controls: any = await res.json();
      assert.match(controls.disclaimer, /no SOC 2 report or certification/);

      // Own MFA status is available to every active member.
      res = await fetch(`${base}/api/security/mfa/status`, { headers: json('sec-sdr-token') });
      assert.equal(res.status, 200);
      const status: any = await res.json();
      assert.equal(status.policy.grandfatheredExempt, true);
      assert.equal(status.requirement.required, false);

      // Director creates an SSO config in org 1; org 2 sees none.
      res = await fetch(`${base}/api/security/sso/configs`, {
        method: 'POST', headers: json(auth.adminToken),
        body: JSON.stringify({
          protocol: 'oidc', name: 'Org1 IdP', issuer: 'https://idp.example.test',
          clientId: 'client-1', clientSecret: 'super-secret-value',
          capturedDomains: ['example.com'],
        }),
      });
      assert.equal(res.status, 201);
      const created: any = await res.json();
      assert.equal(created.config.clientSecretConfigured, true);
      assert.equal(JSON.stringify(created).includes('super-secret-value'), false);
      res = await fetch(`${base}/api/security/sso/configs`, { headers: json('sec-org2-token') });
      const org2: any = await res.json();
      assert.equal(org2.configs.length, 0);

      // Audit export: SDR denied; director gets redacted CSV.
      res = await fetch(`${base}/api/compliance/audit-export`, {
        method: 'POST', headers: json('sec-sdr-token'),
        body: JSON.stringify({ format: 'csv', redacted: true }),
      });
      assert.equal(res.status, 403);
      res = await fetch(`${base}/api/compliance/audit-export`, {
        method: 'POST', headers: json(auth.adminToken),
        body: JSON.stringify({ format: 'csv', redacted: true }),
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/csv/);
      const csv = await res.text();
      assert.match(csv, /security\.sso\.config\.create/);
      assert.doesNotMatch(csv, /director@org1\.test/);
    });
  } finally {
    auth.cleanup();
    if (prevKey === undefined) delete process.env.MCA_ENCRYPTION_MASTER_KEY;
    else process.env.MCA_ENCRYPTION_MASTER_KEY = prevKey;
  }
});

test('MCA-058 internal: injection-shaped input, XSS, headers, SSO fail-closed', async () => {
  __resetInMemorySmsTestState();
  __resetMemorySecurityComplianceForTest();
  const prevSso = process.env.MCA_SSO_ENABLED;
  delete process.env.MCA_SSO_ENABLED;
  const auth = setupTestAuth({
    adminUid: 'uid-sec2-director', adminEmail: 'director@org1.test',
    adminRole: 'AGENCY_DIRECTOR', organizationId: 1,
  });
  try {
    await withServer(async (base) => {
      // Security headers on API responses.
      let res = await fetch(`${base}/api/security/mfa/status`, { headers: json(auth.adminToken) });
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
      assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');

      // Injection / SSRF-shaped SSO config values are rejected, not stored.
      for (const payload of [
        { protocol: 'oidc', name: 'x', issuer: 'javascript:alert(1)', clientId: 'c' },
        { protocol: 'oidc', name: 'x', issuer: 'https://idp.example.test', clientId: 'c', capturedDomains: ["example.com'; DROP TABLE users;--"] },
        { protocol: 'saml', name: 'x', entityId: 'e', ssoUrl: 'http://169.254.169.254/latest/meta-data' },
      ]) {
        res = await fetch(`${base}/api/security/sso/configs`, {
          method: 'POST', headers: json(auth.adminToken), body: JSON.stringify(payload),
        });
        assert.equal(res.status, 400, JSON.stringify(payload));
      }

      // XSS-shaped name is stored as data and returned as JSON (never HTML).
      res = await fetch(`${base}/api/security/sso/configs`, {
        method: 'POST', headers: json(auth.adminToken),
        body: JSON.stringify({
          protocol: 'oidc', name: '<script>alert(1)</script>',
          issuer: 'https://idp.example.test', clientId: 'c',
        }),
      });
      assert.equal(res.status, 201);
      assert.match(res.headers.get('content-type') || '', /application\/json/);

      // SSO disabled in deployment -> honest 503, no redirect invented.
      res = await fetch(`${base}/api/security/sso/start`, {
        method: 'POST', headers: json(auth.adminToken),
        body: JSON.stringify({ email: 'a@example.com' }),
      });
      assert.equal(res.status, 503);
      const body: any = await res.json();
      assert.equal(body.code, 'SSO_NOT_CONFIGURED');
      res = await fetch(`${base}/api/security/sso/metadata`, { headers: json(auth.adminToken) });
      assert.equal(res.status, 503);
    });
  } finally {
    auth.cleanup();
    if (prevSso === undefined) delete process.env.MCA_SSO_ENABLED;
    else process.env.MCA_SSO_ENABLED = prevSso;
  }
});

test('MCA-058 internal: MFA verify endpoint is rate limited', async () => {
  __resetInMemorySmsTestState();
  __resetMemorySecurityComplianceForTest();
  const auth = setupTestAuth({
    adminUid: 'uid-sec3-director', adminEmail: 'director@org1.test',
    adminRole: 'AGENCY_DIRECTOR', organizationId: 1,
    extraUsers: [
      { token: 'sec-rate-token', id: 22, uid: 'uid-sec-rate', email: 'rate@org1.test', role: 'SDR', organizationId: 1 },
    ],
  });
  try {
    await withServer(async (base) => {
      let saw429 = false;
      for (let i = 0; i < 40; i += 1) {
        const res = await fetch(`${base}/api/security/mfa/verify`, {
          method: 'POST', headers: json('sec-rate-token'),
          body: JSON.stringify({ code: '000000' }),
        });
        if (res.status === 429) { saw429 = true; break; }
        assert.equal(res.status, 403); // not enrolled; never 200
      }
      assert.equal(saw429, true, 'rate limiter engages on MFA verify');
    });
  } finally {
    auth.cleanup();
  }
});
