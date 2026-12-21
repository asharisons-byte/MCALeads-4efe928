/**
 * Sprint 7 batch B (MCA-057 SSO/MFA, MCA-058 SOC 2 readiness).
 *
 * Honesty under test: unconfigured SSO = 503 (no invented IdP
 * endpoints), SAML assertions are never accepted without a signature
 * verifier, legacy/grandfathered orgs are never locked out, TOTP
 * secrets are encrypted at rest (fail closed without the master
 * key), recovery codes are hashed + single-use, SOC 2 is readiness
 * (not certification), and "scan not run" is never "no vulns".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SignJWT, generateKeyPair } from 'jose';
import {
  DEFAULT_SECURITY_POLICY,
  base32Encode,
  buildSpMetadata,
  discoverOidc,
  emailMatchesCapturedDomain,
  evaluateMfaRequirement,
  evaluateSessionPolicy,
  generateRecoveryCodes,
  hashRecoveryCode,
  hotp,
  ipAllowed,
  recoveryCodeMatches,
  totpAt,
  validateSamlAssertion,
  validateSecurityPolicyInput,
  validateSsoConfigInput,
  verifyOidcIdToken,
  verifyTotp,
} from '../src/server/securityCore.js';
import {
  PEN_TEST_CHECKLIST,
  SOC2_CONTROLS,
  auditEntriesToCsv,
  controlsSummary,
  csvCell,
  parseNpmAuditReport,
  redactAuditEntry,
  staleAccessReport,
} from '../src/server/complianceCore.js';
import * as svc from '../src/server/securityComplianceService.js';
import { __resetMemorySecurityComplianceForTest } from '../src/db/securityComplianceRepository.js';
import { InMemoryAuditStore } from '../src/server/auditLog.js';
import {
  extractCreatedTables,
  getRegisteredMigration,
  listRegisteredMigrations,
  migrationConfirmText,
  splitSqlStatements,
} from '../src/server/migrationRunner.js';
import { hasPermission } from '../src/utils/permissions.js';

const ENV = {
  MCA_SSO_ENABLED: 'true',
  APP_BASE_URL: 'https://crm.example.test',
  MCA_ENCRYPTION_MASTER_KEY: 'test-master-key-at-least-16-chars',
} as NodeJS.ProcessEnv;
const director = { organizationId: 1, userId: 1, email: 'director@org1.test', canonicalRole: 'AGENCY_DIRECTOR' };
const sdr = { organizationId: 1, userId: 20, email: 'sdr@org1.test', canonicalRole: 'SDR' };

// --- TOTP RFC vectors -------------------------------------------------------

test('MCA-057 TOTP matches RFC 4226/6238 test vectors', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(hotp(secret, 1, 8), '94287082'); // T=59s
  assert.equal(totpAt(secret, new Date(59_000)), '287082');
  assert.equal(hotp(secret, Math.floor(1111111109 / 30), 8), '07081804');
  const at = new Date(59_000);
  assert.deepEqual(verifyTotp({ secretBase32: secret, code: '287082', at }), { ok: true, counter: 1 });
  // Replay of the same counter is rejected.
  assert.equal(verifyTotp({ secretBase32: secret, code: '287082', at, lastUsedCounter: 1 }).ok, false);
  assert.equal(verifyTotp({ secretBase32: secret, code: '000000', at }).ok, false);
  assert.equal(verifyTotp({ secretBase32: secret, code: '28708', at }).ok, false);
});

test('MCA-057 recovery codes are hashed and single-use shaped', () => {
  const { codes, hashes } = generateRecoveryCodes(10);
  assert.equal(codes.length, 10);
  for (let i = 0; i < codes.length; i += 1) {
    assert.match(codes[i], /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    assert.equal(hashes[i], hashRecoveryCode(codes[i]));
    assert.ok(recoveryCodeMatches(codes[i].toLowerCase(), hashes[i]));
    assert.equal(recoveryCodeMatches('AAAA-BBBB-CCCC-DDDD', hashes[i]), false);
  }
});

// --- Policy / grandfather ---------------------------------------------------

test('MCA-057 grandfathered legacy org is never MFA-locked-out by default', () => {
  assert.equal(DEFAULT_SECURITY_POLICY.grandfatheredExempt, true);
  assert.equal(DEFAULT_SECURITY_POLICY.mfaPolicy, 'off');
  // Even a required policy does not bite while exempt.
  const exempt = { ...DEFAULT_SECURITY_POLICY, mfaPolicy: 'required' as const, mfaEnforcedFrom: '2020-01-01T00:00:00Z', mfaGraceDays: 0 };
  assert.equal(evaluateMfaRequirement({ policy: exempt, canonicalRole: 'SDR' }).required, false);
  // Enforcement + grace: required but in grace.
  const inGrace = { ...exempt, grandfatheredExempt: false, mfaEnforcedFrom: new Date().toISOString(), mfaGraceDays: 14 };
  const graceResult = evaluateMfaRequirement({ policy: inGrace, canonicalRole: 'SDR' });
  assert.equal(graceResult.required, true);
  assert.equal(graceResult.required && graceResult.inGrace, true);
  // Role scoping.
  const roleScoped = { ...inGrace, mfaGraceDays: 0, mfaEnforcedFrom: '2020-01-01T00:00:00Z', mfaRequiredRoles: ['AGENCY_DIRECTOR'] };
  assert.equal(evaluateMfaRequirement({ policy: roleScoped, canonicalRole: 'SDR' }).required, false);
  assert.equal(evaluateMfaRequirement({ policy: roleScoped, canonicalRole: 'AGENCY_DIRECTOR' }).required, true);
  // Session policy also respects the exemption.
  assert.equal(evaluateSessionPolicy({
    policy: { ...exempt, sessionMaxAgeMinutes: 5 }, authTimeSeconds: 0,
  }).ok, true);
  assert.equal(evaluateSessionPolicy({
    policy: { ...exempt, grandfatheredExempt: false, sessionMaxAgeMinutes: 5 },
    authTimeSeconds: Math.floor(Date.now() / 1000) - 3600,
  }).ok, false);
});

test('MCA-057 policy validation: IP allowlist, retention floor, modes', () => {
  assert.ok(ipAllowed('203.0.113.9', ['203.0.113.0/24']));
  assert.equal(ipAllowed('198.51.100.9', ['203.0.113.0/24']), false);
  assert.ok(ipAllowed('2001:db8::1', ['2001:db8::/32']));
  assert.ok(ipAllowed('anything', []));
  assert.throws(() => validateSecurityPolicyInput({ ipAllowlist: ['not-an-ip'] }), /not a valid IP/);
  assert.throws(() => validateSecurityPolicyInput({ auditRetentionDays: 7 }), /between 30 and 3650/);
  assert.throws(() => validateSecurityPolicyInput({ mfaPolicy: 'sometimes' as any }), /off, optional or required/);
});

test('MCA-057 permissions: security.manage director-only, compliance scoped', () => {
  assert.equal(hasPermission('AGENCY_DIRECTOR', 'security.manage'), true);
  assert.equal(hasPermission('SALES_MANAGER', 'security.manage'), false);
  assert.equal(hasPermission('SDR', 'security.manage'), false);
  assert.equal(hasPermission('SALES_MANAGER', 'compliance.manage'), true);
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'compliance.read'), true);
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'compliance.manage'), false);
  assert.equal(hasPermission('SDR', 'compliance.read'), false);
});

// --- SSO config / SAML / OIDC ----------------------------------------------

test('MCA-057 SSO config validation invents no endpoints and requires https', () => {
  assert.throws(() => validateSsoConfigInput({ protocol: 'oidc', name: 'x' }), /requires the issuer/);
  assert.throws(
    () => validateSsoConfigInput({ protocol: 'oidc', name: 'x', issuer: 'http://idp.example.test', clientId: 'c' }),
    /must be an https URL/
  );
  assert.throws(() => validateSsoConfigInput({ protocol: 'saml', name: 'x', entityId: 'e' }), /requires ssoUrl or metadataUrl/);
  assert.throws(
    () => validateSsoConfigInput({ protocol: 'oidc', name: 'x', issuer: 'https://idp.example.test', clientId: 'c', capturedDomains: ['not a domain'] }),
    /valid domain/
  );
  const ok = validateSsoConfigInput({
    protocol: 'oidc', name: 'Okta', issuer: 'https://idp.example.test', clientId: 'c',
    capturedDomains: ['Example.COM'],
  });
  assert.deepEqual(ok.capturedDomains, ['example.com']);
  assert.ok(emailMatchesCapturedDomain('a@example.com', ['example.com']));
  assert.equal(emailMatchesCapturedDomain('a@sub.example.com', ['example.com']), false);
});

function samlFixture(overrides: { issuer?: string; audience?: string; notOnOrAfter?: string; signature?: boolean } = {}) {
  const issuer = overrides.issuer ?? 'https://idp.example.test/saml';
  const audience = overrides.audience ?? 'https://crm.example.test';
  const expiry = overrides.notOnOrAfter ?? new Date(Date.now() + 300_000).toISOString();
  return `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
  <saml:Assertion ID="_a1" Version="2.0">
    <saml:Issuer>${issuer}</saml:Issuer>
    ${overrides.signature === false ? '' : '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:SignedInfo/></ds:Signature>'}
    <saml:Subject><saml:NameID>user@example.com</saml:NameID></saml:Subject>
    <saml:Conditions NotBefore="${new Date(Date.now() - 60_000).toISOString()}" NotOnOrAfter="${expiry}">
      <saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction>
    </saml:Conditions>
    <saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>user@example.com</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>
  </saml:Assertion>
</samlp:Response>`;
}

test('MCA-057 SAML: never fake-accepts; verifier seam + structural checks', async () => {
  const base = {
    xml: samlFixture(),
    expectedIssuer: 'https://idp.example.test/saml',
    expectedAudience: 'https://crm.example.test',
  };
  // No verifier wired -> coded rejection, NOT acceptance.
  await assert.rejects(validateSamlAssertion(base), (err: any) => err.code === 'SAML_SIGNATURE_VERIFIER_NOT_CONFIGURED');
  // Mock verifier false -> reject; true -> claims.
  await assert.rejects(
    validateSamlAssertion({ ...base, verifier: async () => false }),
    (err: any) => err.code === 'SAML_SIGNATURE_INVALID'
  );
  const claims = await validateSamlAssertion({ ...base, verifier: async () => true });
  assert.equal(claims.email, 'user@example.com');
  // Structural failures reject even with a permissive mock verifier.
  const permissive = async () => true;
  await assert.rejects(
    validateSamlAssertion({ ...base, xml: samlFixture({ issuer: 'https://evil.example.test' }), verifier: permissive }),
    (err: any) => err.code === 'SAML_ISSUER_MISMATCH'
  );
  await assert.rejects(
    validateSamlAssertion({ ...base, xml: samlFixture({ audience: 'https://other.example.test' }), verifier: permissive }),
    (err: any) => err.code === 'SAML_AUDIENCE_MISMATCH'
  );
  await assert.rejects(
    validateSamlAssertion({ ...base, xml: samlFixture({ notOnOrAfter: new Date(Date.now() - 3_600_000).toISOString() }), verifier: permissive }),
    (err: any) => err.code === 'SAML_ASSERTION_EXPIRED'
  );
  await assert.rejects(
    validateSamlAssertion({ ...base, xml: samlFixture({ signature: false }), verifier: permissive }),
    (err: any) => err.code === 'SAML_ASSERTION_UNSIGNED'
  );
  await assert.rejects(
    validateSamlAssertion({ ...base, xml: `<!DOCTYPE foo [<!ENTITY xxe "x">]>${samlFixture()}`, verifier: permissive }),
    (err: any) => err.code === 'SAML_ASSERTION_INVALID'
  );
});

test('MCA-057 SP metadata escapes config and fails closed unconfigured', () => {
  assert.throws(
    () => buildSpMetadata({ enabled: true, spEntityId: null, acsUrl: null, oidcRedirectUri: null, mfaIssuer: 'x', stepUpTtlMinutes: 15 }),
    (err: any) => err.code === 'SSO_NOT_CONFIGURED'
  );
  const xml = buildSpMetadata({
    enabled: true, spEntityId: 'https://crm.example.test/?a="b"&c=<d>',
    acsUrl: 'https://crm.example.test/api/security/sso/saml/acs',
    oidcRedirectUri: null, mfaIssuer: 'x', stepUpTtlMinutes: 15,
  });
  assert.match(xml, /WantAssertionsSigned="true"/);
  assert.doesNotMatch(xml, /a="b"/);
  assert.match(xml, /&quot;b&quot;&amp;c=&lt;d&gt;/);
});

test('MCA-057 OIDC discovery is issuer-driven and ID tokens really verify', async () => {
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
  assert.equal(discovery.jwksUri, 'https://idp.example.test/jwks');
  await assert.rejects(
    discoverOidc('https://idp.example.test', async () => ({
      ok: true,
      json: async () => ({ issuer: 'https://evil.example.test', authorization_endpoint: 'https://x.test/a', token_endpoint: 'https://x.test/t', jwks_uri: 'https://x.test/j' }),
    })),
    (err: any) => err.code === 'OIDC_ISSUER_MISMATCH'
  );

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const token = await new SignJWT({ email: 'user@example.com', nonce: 'n-1' })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer('https://idp.example.test')
    .setAudience('mca-client')
    .setSubject('user-123')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
  const payload = await verifyOidcIdToken({
    idToken: token, issuer: 'https://idp.example.test', audience: 'mca-client',
    expectedNonce: 'n-1', keyOverride: publicKey,
  });
  assert.equal(payload.sub, 'user-123');
  await assert.rejects(
    verifyOidcIdToken({ idToken: token, issuer: 'https://idp.example.test', audience: 'wrong', keyOverride: publicKey }),
    (err: any) => err.code === 'OIDC_TOKEN_INVALID'
  );
  await assert.rejects(
    verifyOidcIdToken({ idToken: token, issuer: 'https://idp.example.test', audience: 'mca-client', expectedNonce: 'nope', keyOverride: publicKey }),
    (err: any) => err.code === 'OIDC_NONCE_MISMATCH'
  );
  // No JWKS configured -> honest 503, token not accepted.
  await assert.rejects(
    verifyOidcIdToken({ idToken: token, issuer: 'https://idp.example.test', audience: 'mca-client' }),
    (err: any) => err.code === 'SSO_NOT_CONFIGURED'
  );
});

// --- Service flow ------------------------------------------------------------

test('MCA-057 service: enrol/verify/step-up/recovery + tenant isolation', async () => {
  __resetMemorySecurityComplianceForTest();
  // Enrolment fails closed without the encryption master key.
  await assert.rejects(
    svc.beginMfaEnrolment(director, { env: {} as NodeJS.ProcessEnv }),
    (err: any) => err.code === 'ENCRYPTION_NOT_CONFIGURED'
  );
  const enrolment = await svc.beginMfaEnrolment(director, { env: ENV });
  assert.match(enrolment.provisioningUri, /^otpauth:\/\/totp\//);
  const code = totpAt(enrolment.secret);
  const verified = await svc.verifyMfaCode(director, code, { env: ENV });
  assert.equal(verified.activated, true);
  assert.equal(verified.recoveryCodes?.length, 10);
  // Replay rejected.
  await assert.rejects(svc.verifyMfaCode(director, code, { env: ENV }), (err: any) => err.code === 'MFA_CODE_INVALID');
  // Recovery code works once.
  const recovery = verified.recoveryCodes![0];
  const used = await svc.verifyRecoveryCode(director, recovery, { env: ENV });
  assert.equal(used.remaining, 9);
  await assert.rejects(svc.verifyRecoveryCode(director, recovery, { env: ENV }), (err: any) => err.code === 'MFA_RECOVERY_INVALID');
  // Cross-tenant: org 2 sees none of org 1's SSO configs / enrolment.
  const config = await svc.createSsoConfig(director, {
    protocol: 'oidc', name: 'IdP', issuer: 'https://idp.example.test',
    clientId: 'client-1', capturedDomains: ['example.com'],
  }, { env: ENV });
  assert.equal((config as any).clientSecretEncrypted, undefined);
  const org2 = await svc.listSsoConfigs(2);
  assert.equal(org2.configs.length, 0);
  await assert.rejects(
    svc.updateSsoConfig({ ...director, organizationId: 2 }, config.id, { name: 'hijack' }, { env: ENV }),
    (err: any) => err.code === 'NOT_FOUND'
  );
  const org2Status = await svc.mfaStatus({ ...director, organizationId: 2 }, { env: ENV });
  assert.equal(org2Status.enrolled, false);
});

test('MCA-057 service: required policy gates sensitive actions only after grace', async () => {
  __resetMemorySecurityComplianceForTest();
  // Default: allowed (grandfathered).
  assert.equal((await svc.evaluateSensitiveAction(sdr, { env: ENV })).allowed, true);
  // Required + exemption cleared + grace elapsed, SDR not enrolled: blocked.
  await svc.updatePolicy(director, {
    mfaPolicy: 'required', grandfatheredExempt: false, mfaGraceDays: 0,
    mfaEnforcedFrom: '2020-01-01T00:00:00.000Z',
  }, { env: ENV });
  const blocked = await svc.evaluateSensitiveAction(sdr, { env: ENV });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, 'MFA_ENROLMENT_REQUIRED');
  // Enrol + verify -> step-up grant allows.
  const enrolment = await svc.beginMfaEnrolment(sdr, { env: ENV });
  await svc.verifyMfaCode(sdr, totpAt(enrolment.secret), { env: ENV });
  assert.equal((await svc.evaluateSensitiveAction(sdr, { env: ENV })).allowed, true);
  // SSO start: unconfigured deployment 503; domain not captured 403.
  await assert.rejects(
    svc.startSsoLogin(1, 'a@example.com', { env: {} as NodeJS.ProcessEnv }),
    (err: any) => err.code === 'SSO_NOT_CONFIGURED'
  );
  await assert.rejects(
    svc.startSsoLogin(1, 'a@other.test', { env: ENV }),
    (err: any) => err.code === 'SSO_DOMAIN_NOT_CAPTURED'
  );
});

// --- Compliance --------------------------------------------------------------

test('MCA-058 controls inventory is honest readiness, mapped to criteria', () => {
  const summary = controlsSummary();
  assert.ok(summary.total >= 25);
  assert.match(summary.certification, /readiness only/);
  for (const control of SOC2_CONTROLS) {
    assert.match(control.criteria, /^(CC|A|C)\d/);
    assert.ok(['implemented', 'partial', 'planned'].includes(control.status));
    assert.ok(control.evidence.length > 0, `${control.id} has evidence`);
  }
  const external = PEN_TEST_CHECKLIST.find((i) => i.id === 'PT-13');
  assert.equal(external?.status, 'not_ready');
  assert.match(external?.evidence || '', /NOT performed/);
});

test('MCA-058 npm audit parsing + honest not-run state', async () => {
  __resetMemorySecurityComplianceForTest();
  const before = await svc.latestVulnReport(1);
  assert.equal(before.scanRun, false);
  assert.match(before.note, /does NOT mean there are no vulnerabilities/);
  const summary = parseNpmAuditReport({
    auditReportVersion: 2,
    vulnerabilities: {
      lodash: { severity: 'high', via: [{ title: 'Prototype pollution' }], fixAvailable: true },
    },
    metadata: { vulnerabilities: { info: 0, low: 1, moderate: 2, high: 1, critical: 0, total: 4 } },
  });
  assert.equal(summary.total, 4);
  assert.equal(summary.packages[0].name, 'lodash');
  assert.throws(() => parseNpmAuditReport({ hello: 'world' }), /npm audit/);
  assert.throws(() => parseNpmAuditReport('not json'), /not valid JSON/);
  await svc.importVulnReport(director, JSON.stringify({
    vulnerabilities: {}, metadata: { vulnerabilities: { total: 0, critical: 0, high: 0, moderate: 0, low: 0, info: 0 } },
  }), { env: ENV });
  assert.equal((await svc.latestVulnReport(1)).scanRun, true);
  assert.equal((await svc.latestVulnReport(2)).scanRun, false);
});

test('MCA-058 audit export redaction + CSV formula-injection guard', async () => {
  const entry = {
    id: 1, organizationId: 1, userId: 1, actorEmail: 'director@org1.test',
    actorRole: 'AGENCY_DIRECTOR', action: '=cmd|calc', resourceType: 'lead',
    resourceId: '42', outcome: 'success', reason: null, ip: '203.0.113.9',
    userAgent: 'Mozilla', newData: { email: 'lead@example.com', note: 'call +1 503 555 0100' },
    createdAt: new Date().toISOString(),
  };
  const redacted = redactAuditEntry(entry as any);
  assert.equal(redacted.actorEmail, 'd***@org1.test');
  assert.equal(redacted.ip, '[redacted:ip]');
  assert.doesNotMatch(JSON.stringify(redacted.newData), /lead@example\.com/);
  assert.equal(csvCell('=2+2'), `"'=2+2"`);
  assert.equal(csvCell('a"b'), '"a""b"');
  const csv = auditEntriesToCsv([redacted as any]);
  assert.match(csv, /"'=cmd\|calc"/);
  assert.doesNotMatch(csv, /director@org1\.test/);

  __resetMemorySecurityComplianceForTest();
  const auditStore = new InMemoryAuditStore();
  await auditStore.record({
    organizationId: 1, userId: 1, actorEmail: 'director@org1.test',
    action: 'lead.export', resourceType: 'lead', resourceId: '1',
  });
  await auditStore.record({
    organizationId: 2, userId: 9, actorEmail: 'other@org2.test',
    action: 'lead.export', resourceType: 'lead', resourceId: '2',
  });
  const exported = await svc.exportAuditLog(director, { format: 'csv', redacted: true }, { env: ENV, auditStore });
  assert.equal(exported.rowCount, 1); // org-scoped
  assert.doesNotMatch(exported.body, /other@org2\.test/);
  assert.doesNotMatch(exported.body, /director@org1\.test/);
});

test('MCA-058 access review: stale report, decisions, sign-off gate', async () => {
  __resetMemorySecurityComplianceForTest();
  const stale = staleAccessReport([
    { userId: 1, email: 'a@x.test', role: 'SDR', status: 'active', lastLoginAt: new Date().toISOString() },
    { userId: 2, email: 'b@x.test', role: 'SDR', status: 'active', lastLoginAt: '2020-01-01T00:00:00Z' },
    { userId: 3, email: 'c@x.test', role: 'SDR', status: 'active', lastLoginAt: null },
    { userId: 4, email: 'd@x.test', role: 'SDR', status: 'suspended', lastLoginAt: null },
  ]);
  assert.deepEqual(stale.map((u) => u.stale), [false, true, true, false]);

  const { review, items, staleCount } = await svc.createAccessReview(director, { title: 'Q1 review' }, {
    env: ENV,
    orgUsers: async () => [
      { userId: 1, email: 'a@x.test', role: 'AGENCY_DIRECTOR', status: 'active', lastLoginAt: new Date() },
      { userId: 2, email: 'b@x.test', role: 'SDR', status: 'active', lastLoginAt: new Date('2020-01-01') },
    ],
  });
  assert.equal(items, 2);
  assert.equal(staleCount, 1);
  await assert.rejects(
    svc.signOffAccessReview(director, review!.id!, { env: ENV }),
    (err: any) => err.code === 'ACCESS_REVIEW_INCOMPLETE'
  );
  const listed = await svc.listAccessReviews(1);
  for (const item of listed.reviews[0].items) {
    await svc.decideAccessReviewItem(director, item.id, { decision: item.stale ? 'revoke' : 'keep' }, { env: ENV });
  }
  const signed = await svc.signOffAccessReview(director, review!.id!, { env: ENV });
  assert.equal(signed?.status, 'completed');
  assert.equal((await svc.listAccessReviews(2)).reviews.length, 0);
});

// --- Migration 0015 ------------------------------------------------------------

const TABLES_0015 = [
  'sso_configurations', 'security_policies', 'mfa_enrolments',
  'mfa_recovery_codes', 'security_step_up_grants', 'trusted_devices',
  'access_reviews', 'access_review_items', 'audit_export_jobs',
  'vulnerability_reports', 'subprocessors', 'compliance_control_attestations',
];

test('0015 registry: 12 tables, bundled SQL identical to drizzle file, listed after 0014', () => {
  const migration = getRegisteredMigration('0015')!;
  assert.ok(migration);
  assert.deepEqual([...migration.tables], TABLES_0015);
  assert.deepEqual(extractCreatedTables(migration.sql), TABLES_0015);
  const drizzleSql = readFileSync(join(process.cwd(), 'drizzle', migration.sourceFile), 'utf8');
  assert.equal(migration.sql, drizzleSql);
  assert.equal(migration.sha256, createHash('sha256').update(drizzleSql, 'utf8').digest('hex'));
  assert.equal(migrationConfirmText('0015'), 'APPLY 0015');
  assert.deepEqual(
    listRegisteredMigrations().map((m) => m.id),
    ['0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020']
  );
});

test('0015 phased shape: columns before FKs/indexes/RLS, guarded uniques, FORCE RLS', () => {
  const migration = getRegisteredMigration('0015')!;
  const statements = splitSqlStatements(migration.sql);
  // 12 create + 12 add-columns + 12 phase2 + 12 phase3 + 5 unique + 11 index + 12 RLS
  assert.equal(statements.length, 76);
  assert.equal((migration.sql.match(/FORCE ROW LEVEL SECURITY/g) || []).length, 12);
  assert.equal((migration.sql.match(/CREATE POLICY "tenant_isolation"/g) || []).length, 12);
  assert.equal(/DROP TABLE|DELETE FROM|TRUNCATE/.test(migration.sql), false);
  for (const idx of [
    'security_policies_org_uniq', 'mfa_enrolments_org_user_method_uniq',
    'trusted_devices_org_user_device_uniq', 'subprocessors_org_name_uniq',
    'compliance_control_attestations_org_control_uniq',
  ]) {
    assert.ok(migration.sql.includes(`"${idx}"`), `${idx} present`);
  }
  // Phase order: every ADD COLUMN precedes phase 3 FKs and phase 5 RLS.
  const lastAddColumn = migration.sql.lastIndexOf('ADD COLUMN IF NOT EXISTS');
  assert.ok(lastAddColumn < migration.sql.indexOf('Phase 3: foreign keys'));
  assert.ok(migration.sql.indexOf('Phase 3: foreign keys') < migration.sql.indexOf('Phase 5: row level security'));
  // Guarded warnings name the step; grandfather default present.
  assert.match(migration.sql, /MCA_MIGRATION_WARNING: foreign key mfa_enrolments\.user_id/);
  assert.match(migration.sql, /"grandfathered_exempt" boolean NOT NULL DEFAULT true/);
  // No plaintext secret columns.
  assert.equal(/"(totp_secret|client_secret|recovery_code|device_id)"/.test(migration.sql), false);
  assert.ok(migration.sql.includes('"secret_encrypted"'));
  assert.ok(migration.sql.includes('"code_hash"'));
  // Repository columns exist in the migration.
  for (const col of [
    'captured_domains', 'client_secret_encrypted', 'mfa_required_roles',
    'ip_allowlist', 'audit_retention_days', 'last_used_counter',
    'device_hash', 'stale_reason', 'row_count', 'dpa_status', 'control_id',
  ]) {
    assert.ok(migration.sql.includes(`"${col}"`), `${col} present`);
  }
});
