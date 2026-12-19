/**
 * SSO/MFA + compliance service (Sprint 7 batch B, MCA-057/058).
 *
 * Orchestrates securityCore/complianceCore over the 0015 repository.
 * Every mutation is audited by the route layer (actor context lives
 * there); this layer owns validation, secret handling and the
 * grandfather/grace rules so they are testable without HTTP.
 *
 * Lockout protection (critical): the default policy for every org —
 * including the legacy/grandfathered org — is MFA off + SSO off +
 * grandfatheredExempt=true. Enforcement requires a director to
 * explicitly clear the exemption AND set required AND pass the grace
 * period; even then only sensitive actions/step-up are gated, plain
 * login and core CRM stay open, and enrolment is always reachable.
 * Director recovery: recovery code at step-up, another director
 * resetting the enrolment, or the operator clearing the policy row /
 * re-setting grandfathered_exempt in the database (documented in
 * SPRINT-7-NOTES.md). There is no silent bypass in code.
 */
import {
  DEFAULT_SECURITY_POLICY,
  buildOidcAuthorizationUrl,
  buildSamlAuthnRequestRedirect,
  buildSpMetadata,
  discoverOidc,
  emailMatchesCapturedDomain,
  evaluateMfaRequirement,
  evaluateSessionPolicy,
  generateRecoveryCodes,
  generateTotpSecret,
  hashDeviceId,
  ipAllowed,
  pkcePair,
  recoveryCodeMatches,
  requireSsoEnabled,
  securityBad,
  securityForbidden,
  securityNotFound,
  securityUnavailable,
  ssoDeploymentConfig,
  totpProvisioningUri,
  validateSamlAssertion,
  validateSecurityPolicyInput,
  validateSsoConfigInput,
  verifyOidcIdToken,
  verifyTotp,
  type FetchLike,
  type SamlSignatureVerifier,
  type SecurityPolicy,
} from './securityCore.js';
import {
  DEFAULT_SUBPROCESSORS,
  PEN_TEST_CHECKLIST,
  SOC2_CONTROLS,
  auditEntriesToCsv,
  controlsSummary,
  parseNpmAuditReport,
  redactAuditEntry,
  staleAccessReport,
  type AuditExportEntry,
} from './complianceCore.js';
import {
  decryptSecret,
  encryptSecret,
  encryptionConfigured,
  sha256Hex,
} from './publicApiCrypto.js';
import type { AuditStore } from './auditLog.js';
import * as repo from '../db/securityComplianceRepository.js';

export interface Actor {
  organizationId: number;
  userId: number;
  email: string;
  canonicalRole: string;
}

export interface SecurityDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  samlVerifier?: SamlSignatureVerifier | null;
  auditStore?: AuditStore;
  orgUsers?: typeof repo.listOrgUsersSnapshot;
  now?: () => Date;
}

const nowOf = (deps: SecurityDeps) => (deps.now ? deps.now() : new Date());
const envOf = (deps: SecurityDeps) => deps.env || process.env;

export function isStoreUnavailable(err: any): boolean {
  return err?.code === 'SECURITY_STORE_UNAVAILABLE';
}

/** Degrade-read helper: null + storeAvailable=false pre-migration. */
export async function degrade<T>(fn: () => Promise<T>): Promise<{ value: T | null; storeAvailable: boolean }> {
  try {
    return { value: await fn(), storeAvailable: true };
  } catch (err: any) {
    if (isStoreUnavailable(err)) return { value: null, storeAvailable: false };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export function policyFromRow(row: repo.SecurityPolicyRow | null): SecurityPolicy {
  if (!row) return { ...DEFAULT_SECURITY_POLICY };
  return {
    mfaPolicy: (row.mfaPolicy as SecurityPolicy['mfaPolicy']) || 'off',
    mfaRequiredRoles: row.mfaRequiredRoles || [],
    mfaGraceDays: row.mfaGraceDays ?? 14,
    mfaEnforcedFrom: row.mfaEnforcedFrom ? new Date(row.mfaEnforcedFrom).toISOString() : null,
    ssoEnforcement: (row.ssoEnforcement as SecurityPolicy['ssoEnforcement']) || 'off',
    sessionMaxAgeMinutes: row.sessionMaxAgeMinutes,
    sessionIdleMinutes: row.sessionIdleMinutes,
    ipAllowlist: row.ipAllowlist || [],
    devicePolicy: (row.devicePolicy as SecurityPolicy['devicePolicy']) || 'off',
    auditRetentionDays: row.auditRetentionDays,
    grandfatheredExempt: row.grandfatheredExempt !== false,
  };
}

export async function getPolicy(organizationId: number): Promise<{ policy: SecurityPolicy; storeAvailable: boolean; source: 'stored' | 'default' }> {
  const { value, storeAvailable } = await degrade(() => repo.listSecurityPolicies(organizationId));
  const row = value?.[0] || null;
  return { policy: policyFromRow(row), storeAvailable, source: row ? 'stored' : 'default' };
}

export async function updatePolicy(actor: Actor, input: Partial<SecurityPolicy>, deps: SecurityDeps = {}) {
  const current = await getPolicy(actor.organizationId);
  if (!current.storeAvailable) {
    throw securityUnavailable('Security policy storage is not available yet (migration 0015 not applied)', 'SECURITY_STORE_UNAVAILABLE');
  }
  const merged = validateSecurityPolicyInput({ ...current.policy, ...input });
  // Turning enforcement on requires an explicit future/past start so
  // grace is computable; default the start to now (grace then runs).
  if (merged.mfaPolicy === 'required' && !merged.grandfatheredExempt && !merged.mfaEnforcedFrom) {
    merged.mfaEnforcedFrom = nowOf(deps).toISOString();
  }
  const saved = await repo.upsertSecurityPolicy({
    id: null,
    organizationId: actor.organizationId,
    mfaPolicy: merged.mfaPolicy,
    mfaRequiredRoles: merged.mfaRequiredRoles,
    mfaGraceDays: merged.mfaGraceDays,
    mfaEnforcedFrom: merged.mfaEnforcedFrom ? new Date(merged.mfaEnforcedFrom) : null,
    ssoEnforcement: merged.ssoEnforcement,
    sessionMaxAgeMinutes: merged.sessionMaxAgeMinutes,
    sessionIdleMinutes: merged.sessionIdleMinutes,
    ipAllowlist: merged.ipAllowlist,
    devicePolicy: merged.devicePolicy,
    auditRetentionDays: merged.auditRetentionDays,
    grandfatheredExempt: merged.grandfatheredExempt,
    updatedByUserId: actor.userId,
    createdAt: null,
    updatedAt: null,
  });
  return { policy: policyFromRow(saved), previous: current.policy };
}

// ---------------------------------------------------------------------------
// SSO configurations + login seams
// ---------------------------------------------------------------------------

export function ssoConfigView(row: repo.SsoConfiguration) {
  const { clientSecretEncrypted, ...rest } = row as any;
  return {
    ...rest,
    clientSecretConfigured: Boolean(clientSecretEncrypted),
    capturedDomains: row.capturedDomains || [],
    attributeMapping: row.attributeMapping || {},
  };
}

export async function listSsoConfigs(organizationId: number) {
  const { value, storeAvailable } = await degrade(() => repo.listSsoConfigurations(organizationId));
  return { configs: (value || []).map(ssoConfigView), storeAvailable };
}

export async function createSsoConfig(
  actor: Actor,
  input: any,
  deps: SecurityDeps = {}
) {
  const validated = validateSsoConfigInput(input);
  let clientSecretEncrypted: string | null = null;
  if (input?.clientSecret) {
    if (!encryptionConfigured(envOf(deps))) {
      throw securityUnavailable(
        'OIDC client secret cannot be stored: MCA_ENCRYPTION_MASTER_KEY is not configured (secrets are never stored in plaintext)',
        'ENCRYPTION_NOT_CONFIGURED'
      );
    }
    clientSecretEncrypted = encryptSecret(String(input.clientSecret), envOf(deps));
  }
  const saved = await repo.insertSsoConfiguration({
    id: null,
    organizationId: actor.organizationId,
    protocol: validated.protocol,
    name: validated.name,
    issuer: validated.issuer ?? null,
    entityId: validated.entityId ?? null,
    metadataUrl: validated.metadataUrl ?? null,
    ssoUrl: validated.ssoUrl ?? null,
    jwksUrl: validated.jwksUrl ?? null,
    authorizationEndpoint: validated.authorizationEndpoint ?? null,
    tokenEndpoint: validated.tokenEndpoint ?? null,
    clientId: validated.clientId ?? null,
    clientSecretEncrypted,
    audience: validated.audience ?? null,
    idpCertificate: validated.idpCertificate ?? null,
    attributeMapping: (input?.attributeMapping && typeof input.attributeMapping === 'object')
      ? input.attributeMapping : {},
    capturedDomains: validated.capturedDomains,
    enforcement: validated.enforcement,
    isActive: input?.isActive !== false,
    verifiedAt: null,
    createdByUserId: actor.userId,
    createdAt: null,
    updatedAt: null,
  });
  return ssoConfigView(saved!);
}

export async function updateSsoConfig(actor: Actor, id: number, input: any, deps: SecurityDeps = {}) {
  const existing = await repo.getSsoConfiguration(actor.organizationId, id);
  if (!existing) throw securityNotFound('SSO configuration');
  const validated = validateSsoConfigInput({
    protocol: existing.protocol as any,
    name: input?.name ?? existing.name,
    issuer: input?.issuer ?? existing.issuer,
    entityId: input?.entityId ?? existing.entityId,
    metadataUrl: input?.metadataUrl ?? existing.metadataUrl,
    ssoUrl: input?.ssoUrl ?? existing.ssoUrl,
    jwksUrl: input?.jwksUrl ?? existing.jwksUrl,
    authorizationEndpoint: input?.authorizationEndpoint ?? existing.authorizationEndpoint,
    tokenEndpoint: input?.tokenEndpoint ?? existing.tokenEndpoint,
    clientId: input?.clientId ?? existing.clientId,
    audience: input?.audience ?? existing.audience,
    idpCertificate: input?.idpCertificate ?? existing.idpCertificate,
    capturedDomains: input?.capturedDomains ?? existing.capturedDomains,
    enforcement: input?.enforcement ?? (existing.enforcement as any),
  });
  const patch: Partial<repo.SsoConfiguration> = {
    name: validated.name,
    issuer: validated.issuer ?? null,
    entityId: validated.entityId ?? null,
    metadataUrl: validated.metadataUrl ?? null,
    ssoUrl: validated.ssoUrl ?? null,
    jwksUrl: validated.jwksUrl ?? null,
    authorizationEndpoint: validated.authorizationEndpoint ?? null,
    tokenEndpoint: validated.tokenEndpoint ?? null,
    clientId: validated.clientId ?? null,
    audience: validated.audience ?? null,
    idpCertificate: validated.idpCertificate ?? null,
    capturedDomains: validated.capturedDomains,
    enforcement: validated.enforcement,
    isActive: input?.isActive === undefined ? existing.isActive : Boolean(input.isActive),
  };
  if (input?.clientSecret) {
    if (!encryptionConfigured(envOf(deps))) {
      throw securityUnavailable('OIDC client secret cannot be stored without MCA_ENCRYPTION_MASTER_KEY', 'ENCRYPTION_NOT_CONFIGURED');
    }
    patch.clientSecretEncrypted = encryptSecret(String(input.clientSecret), envOf(deps));
  }
  const saved = await repo.updateSsoConfiguration(actor.organizationId, id, patch);
  return ssoConfigView(saved!);
}

/** Which SSO config (if any) captures this email domain in the org? */
export async function ssoForEmail(organizationId: number, email: string) {
  const { configs, storeAvailable } = await listSsoConfigs(organizationId);
  const match = configs.find(
    (c: any) => c.isActive && emailMatchesCapturedDomain(email, c.capturedDomains || [])
  );
  return { config: match || null, storeAvailable };
}

/**
 * Start an SSO login for a captured-domain user. Returns a redirect
 * URL built only from operator configuration (+ OIDC discovery).
 * Unconfigured/disabled = honest 503; domain not captured = 403.
 */
export async function startSsoLogin(
  organizationId: number,
  email: string,
  deps: SecurityDeps = {}
) {
  const deployment = requireSsoEnabled(envOf(deps));
  const { config } = await ssoForEmail(organizationId, email);
  if (!config) {
    throw securityForbidden(
      'No active SSO configuration captures this email domain in this organisation',
      'SSO_DOMAIN_NOT_CAPTURED'
    );
  }
  const state = sha256Hex(`${organizationId}:${config.id}:${Date.now()}:${Math.random()}`).slice(0, 32);
  if (config.protocol === 'saml') {
    if (!config.ssoUrl) {
      throw securityUnavailable(
        'SAML IdP SSO URL is not configured (metadata URL alone cannot start a login; set ssoUrl from the IdP metadata)',
        'SSO_NOT_CONFIGURED'
      );
    }
    if (!deployment.spEntityId || !deployment.acsUrl) {
      throw securityUnavailable('SAML SP entity ID / ACS URL is not configured in this deployment', 'SSO_NOT_CONFIGURED');
    }
    const { url, requestId } = buildSamlAuthnRequestRedirect({
      ssoUrl: config.ssoUrl,
      spEntityId: deployment.spEntityId,
      acsUrl: deployment.acsUrl,
      relayState: state,
      now: nowOf(deps),
    });
    return { protocol: 'saml', redirectUrl: url, state, requestId, configId: config.id };
  }
  if (!deployment.oidcRedirectUri) {
    throw securityUnavailable('OIDC redirect URI is not configured in this deployment', 'SSO_NOT_CONFIGURED');
  }
  let authorizationEndpoint = config.authorizationEndpoint;
  if (!authorizationEndpoint) {
    const discovery = await discoverOidc(config.issuer!, deps.fetchImpl);
    authorizationEndpoint = discovery.authorizationEndpoint;
  }
  const { verifier, challenge } = pkcePair();
  const nonce = sha256Hex(`${state}:${verifier}`).slice(0, 32);
  const redirectUrl = buildOidcAuthorizationUrl({
    authorizationEndpoint,
    clientId: config.clientId!,
    redirectUri: deployment.oidcRedirectUri,
    state,
    nonce,
    codeChallenge: challenge,
  });
  // The PKCE verifier/nonce must be held by the caller session; they
  // are returned to the route layer, never persisted in plaintext DB.
  return { protocol: 'oidc', redirectUrl, state, nonce, codeVerifier: verifier, configId: config.id };
}

export function spMetadata(deps: SecurityDeps = {}): string {
  requireSsoEnabled(envOf(deps));
  return buildSpMetadata(ssoDeploymentConfig(envOf(deps)));
}

/**
 * Validate an IdP callback assertion/token against the org config.
 * This proves identity claims only — session issuance stays with the
 * existing Firebase sign-in (no parallel session system is invented);
 * the route records the verified SSO identity in the audit log.
 */
export async function validateSsoCallback(
  organizationId: number,
  configId: number,
  payload: { samlResponseXml?: string; idToken?: string; nonce?: string },
  deps: SecurityDeps = {}
) {
  const deployment = requireSsoEnabled(envOf(deps));
  const config = await repo.getSsoConfiguration(organizationId, configId);
  if (!config || !config.isActive) throw securityNotFound('SSO configuration');
  if (config.protocol === 'saml') {
    if (!payload.samlResponseXml) throw securityBad('samlResponseXml is required', 'SSO_CALLBACK_INVALID');
    const claims = await validateSamlAssertion({
      xml: payload.samlResponseXml,
      expectedIssuer: config.entityId!,
      expectedAudience: config.audience || deployment.spEntityId || '',
      verifier: deps.samlVerifier ?? null,
      idpCertificatePem: config.idpCertificate,
      now: nowOf(deps),
    });
    return { protocol: 'saml', email: claims.email, subject: claims.nameId, claims };
  }
  if (!payload.idToken) throw securityBad('idToken is required', 'SSO_CALLBACK_INVALID');
  let jwksUri = config.jwksUrl;
  if (!jwksUri) {
    const discovery = await discoverOidc(config.issuer!, deps.fetchImpl);
    jwksUri = discovery.jwksUri;
  }
  const claims = await verifyOidcIdToken({
    idToken: payload.idToken,
    issuer: config.issuer!,
    audience: config.audience || config.clientId!,
    jwksUri,
    expectedNonce: payload.nonce || null,
  });
  return {
    protocol: 'oidc',
    email: typeof claims.email === 'string' ? claims.email : null,
    subject: String(claims.sub),
    claims,
  };
}

// ---------------------------------------------------------------------------
// MFA enrolment / verify / recovery / step-up
// ---------------------------------------------------------------------------

async function enrolmentFor(organizationId: number, userId: number) {
  const rows = await repo.listMfaEnrolments(organizationId);
  return rows.find((r) => r.userId === userId && r.method === 'totp') || null;
}

export async function mfaStatus(actor: Actor, deps: SecurityDeps = {}) {
  const { policy, storeAvailable } = await getPolicy(actor.organizationId);
  const requirement = evaluateMfaRequirement({
    policy, canonicalRole: actor.canonicalRole, now: nowOf(deps),
  });
  let enrolment: repo.MfaEnrolment | null = null;
  let recoveryRemaining = 0;
  if (storeAvailable) {
    enrolment = await enrolmentFor(actor.organizationId, actor.userId).catch((err) => {
      if (isStoreUnavailable(err)) return null;
      throw err;
    });
    if (enrolment) {
      const codes = await repo.listMfaRecoveryCodes(actor.organizationId);
      recoveryRemaining = codes.filter((c) => c.userId === actor.userId && !c.usedAt).length;
    }
  }
  const stepUp = storeAvailable ? await latestStepUp(actor, deps) : null;
  return {
    storeAvailable,
    encryptionConfigured: encryptionConfigured(envOf(deps)),
    policy,
    requirement,
    enrolled: enrolment?.status === 'active',
    enrolmentStatus: enrolment?.status || 'none',
    recoveryCodesRemaining: recoveryRemaining,
    stepUpValidUntil: stepUp ? new Date(stepUp.expiresAt).toISOString() : null,
  };
}

/**
 * Begin TOTP enrolment. The secret is returned once (provisioning URI
 * for the authenticator app) and stored only encrypted. Enrolment is
 * pending until a code verifies — a pending enrolment never gates.
 */
export async function beginMfaEnrolment(actor: Actor, deps: SecurityDeps = {}) {
  if (!encryptionConfigured(envOf(deps))) {
    throw securityUnavailable(
      'MFA enrolment is not configured: MCA_ENCRYPTION_MASTER_KEY is unset, and TOTP secrets are never stored in plaintext',
      'ENCRYPTION_NOT_CONFIGURED'
    );
  }
  const secret = generateTotpSecret();
  const saved = await repo.insertMfaEnrolment({
    id: null,
    organizationId: actor.organizationId,
    userId: actor.userId,
    method: 'totp',
    label: 'Authenticator app',
    secretEncrypted: encryptSecret(secret, envOf(deps)),
    status: 'pending',
    verifiedAt: null,
    lastUsedAt: null,
    lastUsedCounter: null,
    failedAttempts: 0,
    lockedUntil: null,
    createdAt: null,
    updatedAt: null,
  });
  const issuer = ssoDeploymentConfig(envOf(deps)).mfaIssuer;
  return {
    enrolmentId: saved!.id,
    secret,
    provisioningUri: totpProvisioningUri({ issuer, account: actor.email, secretBase32: secret }),
    note: 'Secret shown once. Confirm with a code from your authenticator app to activate.',
  };
}

const MAX_MFA_FAILURES = 5;
const MFA_LOCKOUT_MINUTES = 15;

async function recordMfaFailure(enrolment: repo.MfaEnrolment, deps: SecurityDeps) {
  const failures = (enrolment.failedAttempts || 0) + 1;
  await repo.updateMfaEnrolment(enrolment.organizationId, enrolment.id!, {
    failedAttempts: failures,
    lockedUntil: failures >= MAX_MFA_FAILURES
      ? new Date(nowOf(deps).getTime() + MFA_LOCKOUT_MINUTES * 60_000)
      : enrolment.lockedUntil,
  });
}

/** Verify a TOTP code (enrolment confirmation or step-up). */
export async function verifyMfaCode(
  actor: Actor,
  code: string,
  deps: SecurityDeps = {},
  context: { ip?: string | null; userAgent?: string | null } = {}
) {
  const enrolment = await enrolmentFor(actor.organizationId, actor.userId);
  if (!enrolment) throw securityForbidden('No MFA enrolment exists for this user', 'MFA_NOT_ENROLLED');
  const now = nowOf(deps);
  if (enrolment.lockedUntil && new Date(enrolment.lockedUntil).getTime() > now.getTime()) {
    throw securityForbidden('MFA verification is temporarily locked after repeated failures', 'MFA_LOCKED');
  }
  const secret = decryptSecret(enrolment.secretEncrypted, envOf(deps));
  if (!secret) {
    throw securityUnavailable(
      'Stored MFA secret cannot be decrypted (encryption key missing/rotated); re-enrolment is required',
      'ENCRYPTION_NOT_CONFIGURED'
    );
  }
  const result = verifyTotp({
    secretBase32: secret,
    code,
    at: now,
    lastUsedCounter: enrolment.lastUsedCounter,
  });
  if (!result.ok) {
    await recordMfaFailure(enrolment, deps);
    throw securityForbidden('Invalid or replayed MFA code', 'MFA_CODE_INVALID');
  }
  const wasPending = enrolment.status !== 'active';
  await repo.updateMfaEnrolment(actor.organizationId, enrolment.id!, {
    status: 'active',
    verifiedAt: enrolment.verifiedAt || now,
    lastUsedAt: now,
    lastUsedCounter: result.counter,
    failedAttempts: 0,
    lockedUntil: null,
  });
  let recoveryCodes: string[] | null = null;
  if (wasPending) {
    recoveryCodes = await issueRecoveryCodes(actor, enrolment.id!);
  }
  const grant = await issueStepUp(actor, 'totp', deps, context);
  return { verified: true, activated: wasPending, recoveryCodes, stepUpValidUntil: grant.expiresAt.toISOString() };
}

async function issueRecoveryCodes(actor: Actor, enrolmentId: number): Promise<string[]> {
  const { codes, hashes } = generateRecoveryCodes(10);
  await repo.deleteMfaRecoveryCodesForUser(actor.organizationId, actor.userId);
  for (const codeHash of hashes) {
    await repo.insertMfaRecoveryCode({
      id: null,
      organizationId: actor.organizationId,
      userId: actor.userId,
      enrolmentId,
      codeHash,
      usedAt: null,
      createdAt: null,
      updatedAt: null,
    });
  }
  return codes;
}

/** Regenerate recovery codes (invalidates the old set; shown once). */
export async function regenerateRecoveryCodes(actor: Actor, deps: SecurityDeps = {}) {
  const enrolment = await enrolmentFor(actor.organizationId, actor.userId);
  if (!enrolment || enrolment.status !== 'active') {
    throw securityForbidden('Active MFA enrolment is required before recovery codes can be issued', 'MFA_NOT_ENROLLED');
  }
  void deps;
  const codes = await issueRecoveryCodes(actor, enrolment.id!);
  return { recoveryCodes: codes, note: 'Shown once. Previous recovery codes no longer work.' };
}

/** Verify a one-time recovery code (director recovery path included). */
export async function verifyRecoveryCode(
  actor: Actor,
  code: string,
  deps: SecurityDeps = {},
  context: { ip?: string | null; userAgent?: string | null } = {}
) {
  const rows = (await repo.listMfaRecoveryCodes(actor.organizationId))
    .filter((r) => r.userId === actor.userId && !r.usedAt);
  const match = rows.find((r) => recoveryCodeMatches(code, r.codeHash));
  if (!match) throw securityForbidden('Invalid or already-used recovery code', 'MFA_RECOVERY_INVALID');
  await repo.updateMfaRecoveryCode(actor.organizationId, match.id!, { usedAt: nowOf(deps) });
  const grant = await issueStepUp(actor, 'recovery_code', deps, context);
  return { verified: true, stepUpValidUntil: grant.expiresAt.toISOString(), remaining: rows.length - 1 };
}

/** Disable own MFA (route requires a fresh step-up first). */
export async function disableMfa(actor: Actor) {
  const enrolment = await enrolmentFor(actor.organizationId, actor.userId);
  if (!enrolment) throw securityForbidden('No MFA enrolment exists for this user', 'MFA_NOT_ENROLLED');
  await repo.updateMfaEnrolment(actor.organizationId, enrolment.id!, { status: 'disabled' });
  await repo.deleteMfaRecoveryCodesForUser(actor.organizationId, actor.userId);
  return { disabled: true };
}

async function issueStepUp(
  actor: Actor,
  method: string,
  deps: SecurityDeps,
  context: { ip?: string | null; userAgent?: string | null }
) {
  const now = nowOf(deps);
  const ttl = ssoDeploymentConfig(envOf(deps)).stepUpTtlMinutes;
  const expiresAt = new Date(now.getTime() + ttl * 60_000);
  await repo.insertStepUpGrant({
    id: null,
    organizationId: actor.organizationId,
    userId: actor.userId,
    method,
    verifiedAt: now,
    expiresAt,
    ipHash: context.ip ? sha256Hex(context.ip) : null,
    userAgentHash: context.userAgent ? sha256Hex(context.userAgent) : null,
    createdAt: null,
    updatedAt: null,
  });
  return { expiresAt };
}

export async function latestStepUp(actor: Actor, deps: SecurityDeps = {}) {
  const now = nowOf(deps).getTime();
  const rows = await repo.listStepUpGrants(actor.organizationId);
  return rows
    .filter((r) => r.userId === actor.userId && new Date(r.expiresAt).getTime() > now)
    .sort((a, b) => new Date(b.expiresAt).getTime() - new Date(a.expiresAt).getTime())[0] || null;
}

/**
 * Sensitive-action gate decision. Allowed when: policy does not
 * require MFA for this user (incl. grandfathered/grace), OR a fresh
 * step-up grant exists. Required-but-not-enrolled (past grace) is
 * blocked with an enrolment code — enrolment itself stays reachable.
 */
export async function evaluateSensitiveAction(actor: Actor, deps: SecurityDeps = {}) {
  const { policy, storeAvailable } = await getPolicy(actor.organizationId);
  if (!storeAvailable) {
    // Pre-migration: no policy can exist, so nothing is enforced and
    // core CRM is unaffected. Fail-closed applies to the security
    // mutations themselves, not to pre-existing CRM actions.
    return { allowed: true, reason: 'store_unavailable_pre_migration', storeAvailable };
  }
  const requirement = evaluateMfaRequirement({
    policy, canonicalRole: actor.canonicalRole, now: nowOf(deps),
  });
  if (!requirement.required || requirement.inGrace) {
    return { allowed: true, reason: requirement.reason, requirement, storeAvailable };
  }
  const enrolment = await enrolmentFor(actor.organizationId, actor.userId);
  if (!enrolment || enrolment.status !== 'active') {
    return { allowed: false, reason: 'mfa_enrolment_required', code: 'MFA_ENROLMENT_REQUIRED', requirement, storeAvailable };
  }
  const grant = await latestStepUp(actor, deps);
  if (!grant) {
    return { allowed: false, reason: 'mfa_step_up_required', code: 'MFA_STEP_UP_REQUIRED', requirement, storeAvailable };
  }
  return { allowed: true, reason: 'step_up_valid', requirement, storeAvailable };
}

/** Login step-up seam: what the client should prompt after sign-in. */
export async function sessionStatus(
  actor: Actor,
  deps: SecurityDeps = {},
  context: { ip?: string | null; authTimeSeconds?: number | null; deviceId?: string | null } = {}
) {
  const status = await mfaStatus(actor, deps);
  const session = evaluateSessionPolicy({
    policy: status.policy,
    authTimeSeconds: context.authTimeSeconds ?? null,
    now: nowOf(deps),
  });
  const ipOk = status.policy.grandfatheredExempt
    ? true
    : ipAllowed(context.ip, status.policy.ipAllowlist);
  let deviceKnown: boolean | null = null;
  if (status.storeAvailable && context.deviceId) {
    const devices = await repo.listTrustedDevices(actor.organizationId);
    deviceKnown = devices.some(
      (d) => d.userId === actor.userId && d.deviceHash === hashDeviceId(context.deviceId!) && !d.revokedAt
    );
  }
  const sensitive = await evaluateSensitiveAction(actor, deps);
  return {
    ...status,
    session,
    ipAllowed: ipOk,
    deviceKnown,
    devicePolicy: status.policy.devicePolicy,
    stepUpRequiredForSensitiveActions: !sensitive.allowed,
    sensitiveActionReason: sensitive.reason,
  };
}

// ---------------------------------------------------------------------------
// Trusted devices
// ---------------------------------------------------------------------------

export async function registerDevice(actor: Actor, deviceId: string, label: string | null, deps: SecurityDeps = {}) {
  if (!deviceId || String(deviceId).length < 16) {
    throw securityBad('deviceId must be a client-generated identifier of at least 16 characters', 'DEVICE_INVALID');
  }
  const now = nowOf(deps);
  const existing = (await repo.listTrustedDevices(actor.organizationId))
    .find((d) => d.userId === actor.userId && d.deviceHash === hashDeviceId(deviceId));
  const saved = await repo.insertTrustedDevice({
    id: existing?.id ?? null,
    organizationId: actor.organizationId,
    userId: actor.userId,
    deviceHash: hashDeviceId(deviceId),
    label: label || existing?.label || null,
    firstSeenAt: existing?.firstSeenAt || now,
    lastSeenAt: now,
    revokedAt: null,
    createdAt: existing?.createdAt ?? null,
    updatedAt: null,
  });
  return { device: { id: saved!.id, label: saved!.label, lastSeenAt: saved!.lastSeenAt } };
}

export async function listDevices(actor: Actor) {
  const { value, storeAvailable } = await degrade(() => repo.listTrustedDevices(actor.organizationId));
  return {
    storeAvailable,
    devices: (value || [])
      .filter((d) => d.userId === actor.userId)
      .map((d) => ({ id: d.id, label: d.label, firstSeenAt: d.firstSeenAt, lastSeenAt: d.lastSeenAt, revokedAt: d.revokedAt })),
  };
}

export async function revokeDevice(actor: Actor, id: number, deps: SecurityDeps = {}) {
  const devices = await repo.listTrustedDevices(actor.organizationId);
  const device = devices.find((d) => d.id === id && d.userId === actor.userId);
  if (!device) throw securityNotFound('Trusted device');
  await repo.updateTrustedDevice(actor.organizationId, id, { revokedAt: nowOf(deps) });
  return { revoked: true };
}

// ---------------------------------------------------------------------------
// Compliance: controls, access reviews, audit export, vuln, subprocessors
// ---------------------------------------------------------------------------

export async function controlsView(organizationId: number) {
  const { value, storeAvailable } = await degrade(() => repo.listControlAttestations(organizationId));
  const attestations = new Map((value || []).map((a) => [a.controlId, a]));
  return {
    storeAvailable,
    summary: controlsSummary(),
    disclaimer: 'SOC 2 readiness inventory only — no SOC 2 report or certification exists, and no external penetration test has been performed.',
    controls: SOC2_CONTROLS.map((control) => ({
      ...control,
      attestation: attestations.get(control.id)
        ? {
            status: attestations.get(control.id)!.status,
            evidenceNote: attestations.get(control.id)!.evidenceNote,
            reviewedAt: attestations.get(control.id)!.reviewedAt,
          }
        : null,
    })),
    penTestChecklist: PEN_TEST_CHECKLIST,
  };
}

export async function attestControl(actor: Actor, controlId: string, input: any, deps: SecurityDeps = {}) {
  if (!SOC2_CONTROLS.some((c) => c.id === controlId)) throw securityNotFound('Control');
  const status = String(input?.status || '');
  if (!['implemented', 'partial', 'planned'].includes(status)) {
    throw securityBad('status must be implemented, partial or planned', 'CONTROL_INVALID');
  }
  const saved = await repo.upsertControlAttestation({
    id: null,
    organizationId: actor.organizationId,
    controlId,
    status,
    evidenceNote: input?.evidenceNote ? String(input.evidenceNote).slice(0, 2000) : null,
    ownerUserId: input?.ownerUserId ? Number(input.ownerUserId) : actor.userId,
    reviewedAt: nowOf(deps),
    updatedByUserId: actor.userId,
    createdAt: null,
    updatedAt: null,
  });
  return saved;
}

export async function createAccessReview(actor: Actor, input: any, deps: SecurityDeps = {}) {
  const title = String(input?.title || '').trim();
  if (!title) throw securityBad('title is required', 'ACCESS_REVIEW_INVALID');
  const usersFn = deps.orgUsers || repo.listOrgUsersSnapshot;
  const users = await usersFn(actor.organizationId);
  const stale = staleAccessReport(
    users.map((u) => ({
      userId: u.userId,
      email: u.email,
      role: u.role,
      status: u.status,
      lastLoginAt: u.lastLoginAt ? new Date(u.lastLoginAt).toISOString() : null,
    })),
    { staleAfterDays: Number(input?.staleAfterDays) || 90, now: nowOf(deps) }
  );
  const review = await repo.insertAccessReview({
    id: null,
    organizationId: actor.organizationId,
    title,
    periodLabel: input?.periodLabel ? String(input.periodLabel) : null,
    status: 'open',
    dueAt: input?.dueAt ? new Date(input.dueAt) : null,
    createdByUserId: actor.userId,
    signedOffByUserId: null,
    signedOffAt: null,
    summary: {
      memberCount: stale.length,
      staleCount: stale.filter((u) => u.stale).length,
      source: users.length ? 'users_table' : 'no_members_visible (no DB or empty org)',
    },
    createdAt: null,
    updatedAt: null,
  });
  for (const user of stale) {
    await repo.insertAccessReviewItem({
      id: null,
      organizationId: actor.organizationId,
      reviewId: review!.id!,
      userId: user.userId,
      userEmail: user.email,
      role: user.role,
      userStatus: user.status,
      lastLoginAt: user.lastLoginAt ? new Date(user.lastLoginAt) : null,
      stale: user.stale,
      staleReason: user.staleReason,
      decision: 'pending',
      decidedByUserId: null,
      decidedAt: null,
      note: null,
      createdAt: null,
      updatedAt: null,
    });
  }
  return { review, items: stale.length, staleCount: stale.filter((u) => u.stale).length };
}

export async function listAccessReviews(organizationId: number) {
  const { value, storeAvailable } = await degrade(() => repo.listAccessReviews(organizationId));
  const items = storeAvailable ? await repo.listAccessReviewItems(organizationId) : [];
  return {
    storeAvailable,
    reviews: (value || []).map((review) => ({
      ...review,
      items: items.filter((i) => i.reviewId === review.id),
    })),
  };
}

export async function decideAccessReviewItem(actor: Actor, itemId: number, input: any, deps: SecurityDeps = {}) {
  const decision = String(input?.decision || '');
  if (!['keep', 'revoke', 'needs_change'].includes(decision)) {
    throw securityBad('decision must be keep, revoke or needs_change', 'ACCESS_REVIEW_INVALID');
  }
  const items = await repo.listAccessReviewItems(actor.organizationId);
  const item = items.find((i) => i.id === itemId);
  if (!item) throw securityNotFound('Access review item');
  const saved = await repo.updateAccessReviewItem(actor.organizationId, itemId, {
    decision,
    decidedByUserId: actor.userId,
    decidedAt: nowOf(deps),
    note: input?.note ? String(input.note).slice(0, 1000) : item.note,
  });
  return saved;
}

export async function signOffAccessReview(actor: Actor, reviewId: number, deps: SecurityDeps = {}) {
  const review = await repo.getAccessReview(actor.organizationId, reviewId);
  if (!review) throw securityNotFound('Access review');
  const items = (await repo.listAccessReviewItems(actor.organizationId))
    .filter((i) => i.reviewId === reviewId);
  const pending = items.filter((i) => i.decision === 'pending').length;
  if (pending > 0) {
    throw securityForbidden(
      `Access review cannot be signed off: ${pending} item(s) still pending`,
      'ACCESS_REVIEW_INCOMPLETE'
    );
  }
  const saved = await repo.updateAccessReview(actor.organizationId, reviewId, {
    status: 'completed',
    signedOffByUserId: actor.userId,
    signedOffAt: nowOf(deps),
    summary: {
      ...(review.summary || {}),
      decisions: {
        keep: items.filter((i) => i.decision === 'keep').length,
        revoke: items.filter((i) => i.decision === 'revoke').length,
        needsChange: items.filter((i) => i.decision === 'needs_change').length,
      },
      note: 'Decisions are recorded here; revoking access itself is done in Team management.',
    },
  });
  return saved;
}

export async function exportAuditLog(
  actor: Actor,
  input: { format?: string; redacted?: boolean; action?: string; resourceType?: string },
  deps: SecurityDeps = {}
) {
  if (!deps.auditStore) throw securityUnavailable('Audit store is not available', 'AUDIT_STORE_UNAVAILABLE');
  const format = input.format === 'json' ? 'json' : 'csv';
  const maxRowsRaw = Number(envOf(deps).MCA_AUDIT_EXPORT_MAX_ROWS);
  const maxRows = Number.isFinite(maxRowsRaw) ? Math.min(50000, Math.max(100, Math.round(maxRowsRaw))) : 10000;
  const entries: AuditExportEntry[] = [];
  let offset = 0;
  while (entries.length < maxRows) {
    const page = await deps.auditStore.list(actor.organizationId, {
      action: input.action || undefined,
      resourceType: input.resourceType || undefined,
      limit: 500,
      offset,
    });
    for (const entry of page.entries) {
      entries.push({
        id: entry.id,
        organizationId: entry.organizationId,
        userId: entry.userId ?? null,
        actorEmail: entry.actorEmail ?? null,
        actorRole: entry.actorRole ?? null,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId,
        outcome: entry.outcome || 'success',
        reason: entry.reason ?? null,
        ip: entry.ip ?? null,
        userAgent: entry.userAgent ?? null,
        previousData: (entry as any).previousData,
        newData: (entry as any).newData,
        createdAt: new Date(entry.createdAt).toISOString(),
      });
      if (entries.length >= maxRows) break;
    }
    offset += page.entries.length;
    if (page.entries.length === 0 || offset >= page.total) break;
  }
  const redacted = input.redacted !== false;
  const out = redacted ? entries.map(redactAuditEntry) : entries;
  // Record the export job when the 0015 store exists; pre-migration
  // the export still works (audit log predates 0015) and the route
  // audit row is the record.
  let jobRecorded = false;
  try {
    await repo.insertAuditExportJob({
      id: null,
      organizationId: actor.organizationId,
      requestedByUserId: actor.userId,
      format,
      redacted,
      filters: { action: input.action || null, resourceType: input.resourceType || null },
      rowCount: out.length,
      status: 'completed',
      completedAt: nowOf(deps),
      createdAt: null,
      updatedAt: null,
    });
    jobRecorded = true;
  } catch (err: any) {
    if (!isStoreUnavailable(err)) throw err;
  }
  return {
    format,
    redacted,
    rowCount: out.length,
    truncated: entries.length >= maxRows,
    jobRecorded,
    body: format === 'json'
      ? JSON.stringify({ exportedAt: nowOf(deps).toISOString(), organizationId: actor.organizationId, redacted, entries: out }, null, 2)
      : auditEntriesToCsv(out),
  };
}

export async function importVulnReport(actor: Actor, report: unknown, deps: SecurityDeps = {}) {
  const summary = parseNpmAuditReport(report);
  const saved = await repo.insertVulnerabilityReport({
    id: null,
    organizationId: actor.organizationId,
    source: summary.source,
    scannedAt: nowOf(deps),
    totalCount: summary.total,
    criticalCount: summary.critical,
    highCount: summary.high,
    moderateCount: summary.moderate,
    lowCount: summary.low,
    infoCount: summary.info,
    summary: { packages: summary.packages },
    createdByUserId: actor.userId,
    createdAt: null,
    updatedAt: null,
  });
  return saved;
}

export async function latestVulnReport(organizationId: number) {
  const { value, storeAvailable } = await degrade(() => repo.listVulnerabilityReports(organizationId));
  const latest = (value || []).slice().sort((a, b) => (b.id || 0) - (a.id || 0))[0] || null;
  return {
    storeAvailable,
    scanRun: Boolean(latest),
    note: latest
      ? 'Latest operator-imported npm audit report.'
      : 'No vulnerability scan report has been imported yet — this does NOT mean there are no vulnerabilities. Run `npm audit --json` in CI/locally and import the report.',
    report: latest,
  };
}

export async function subprocessorsView(organizationId: number) {
  const { value, storeAvailable } = await degrade(() => repo.listSubprocessors(organizationId));
  const stored = value || [];
  const storedNames = new Set(stored.map((s) => s.name.toLowerCase()));
  return {
    storeAvailable,
    dpaNote:
      'Data Processing Addendum status must be confirmed by the operator with each subprocessor; ' +
      'default entries below are a starting register, not evidence of a signed DPA.',
    subprocessors: [
      ...stored,
      ...DEFAULT_SUBPROCESSORS
        .filter((d) => !storedNames.has(d.name.toLowerCase()))
        .map((d) => ({ ...d, id: null, isActive: true, source: 'default_operator_to_confirm' })),
    ],
  };
}

export async function upsertSubprocessor(actor: Actor, input: any) {
  const name = String(input?.name || '').trim();
  if (!name) throw securityBad('name is required', 'SUBPROCESSOR_INVALID');
  const dpaStatus = String(input?.dpaStatus || 'unknown');
  if (!['unknown', 'signed', 'not_required', 'pending'].includes(dpaStatus)) {
    throw securityBad('dpaStatus must be unknown, signed, not_required or pending', 'SUBPROCESSOR_INVALID');
  }
  return repo.insertSubprocessor({
    id: null,
    organizationId: actor.organizationId,
    name,
    purpose: input?.purpose ? String(input.purpose).slice(0, 500) : null,
    dataCategories: Array.isArray(input?.dataCategories)
      ? input.dataCategories.map((c: any) => String(c).slice(0, 100)).slice(0, 20) : [],
    location: input?.location ? String(input.location).slice(0, 200) : null,
    dpaStatus,
    dpaUrl: input?.dpaUrl ? String(input.dpaUrl).slice(0, 500) : null,
    isActive: input?.isActive !== false,
    createdByUserId: actor.userId,
    createdAt: null,
    updatedAt: null,
  });
}
