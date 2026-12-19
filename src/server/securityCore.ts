/**
 * SSO + MFA primitives (Sprint 7 batch B, MCA-057) — pure functions,
 * no DB imports, so policy/crypto logic is unit-testable in isolation.
 *
 * Honesty rules enforced here:
 * - No IdP endpoint is ever invented. SAML/OIDC endpoints come only
 *   from operator-supplied per-org configuration (metadata / issuer /
 *   SSO / JWKS URLs) or standard OIDC discovery off the configured
 *   issuer. Unconfigured = coded 503, never a guessed URL.
 * - A SAML assertion is NEVER accepted on structural checks alone.
 *   Acceptance requires an injected XML-signature verifier returning
 *   true; with no verifier wired the result is a coded rejection
 *   (SAML_SIGNATURE_VERIFIER_NOT_CONFIGURED). There is no XMLDSig
 *   library in the dependency set, so production SAML assertion
 *   acceptance stays fail-closed until the operator wires one —
 *   config, SP metadata, AuthnRequest and every non-signature check
 *   (issuer/audience/conditions/replay window/XXE/wrapping) are real.
 * - OIDC ID tokens are really verified (jose, remote JWKS from the
 *   configured issuer discovery document, or an injected key in
 *   tests): signature, issuer, audience, expiry and nonce.
 * - TOTP secrets must be recoverable to recompute HOTP codes, so a
 *   hashed verifier is impossible; they are stored only as
 *   AES-256-GCM ciphertext under MCA_ENCRYPTION_MASTER_KEY (see
 *   publicApiCrypto) and enrolment fails closed without that key.
 *   Recovery codes are the opposite: shown once, SHA-256 hashed.
 * - Legacy/grandfathered orgs are exempt from MFA/SSO enforcement by
 *   default (see evaluateMfaRequirement): enforcement only bites for
 *   an org whose director explicitly turned the exemption off, set a
 *   required policy, and let the grace period elapse — and even then
 *   only sensitive actions / step-up are gated, never plain login or
 *   core CRM reads, and enrolment endpoints stay reachable.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';

export class SecurityError extends Error {
  code: string;
  httpStatus: number;
  details?: Record<string, unknown>;
  constructor(code: string, httpStatus: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}
export const securityBad = (msg: string, code = 'SECURITY_BAD_REQUEST') =>
  new SecurityError(code, 400, msg);
export const securityForbidden = (msg: string, code: string) =>
  new SecurityError(code, 403, msg);
export const securityUnavailable = (msg: string, code: string) =>
  new SecurityError(code, 503, msg);
export const securityNotFound = (what: string) =>
  new SecurityError('NOT_FOUND', 404, `${what} not found in this organisation`);

// ---------------------------------------------------------------------------
// Deployment-level SSO configuration (env, fail closed)
// ---------------------------------------------------------------------------

export interface SsoDeploymentConfig {
  enabled: boolean;
  spEntityId: string | null;
  acsUrl: string | null;
  oidcRedirectUri: string | null;
  mfaIssuer: string;
  stepUpTtlMinutes: number;
}

export function ssoDeploymentConfig(env: NodeJS.ProcessEnv = process.env): SsoDeploymentConfig {
  const base = String(env.APP_BASE_URL || '').trim().replace(/\/$/, '');
  const ttl = Number(env.MCA_MFA_STEP_UP_TTL_MINUTES);
  return {
    enabled: String(env.MCA_SSO_ENABLED || '').trim().toLowerCase() === 'true',
    spEntityId: String(env.MCA_SSO_SP_ENTITY_ID || '').trim() || (base || null),
    acsUrl:
      String(env.MCA_SSO_ACS_URL || '').trim() ||
      (base ? `${base}/api/security/sso/saml/acs` : null),
    oidcRedirectUri:
      String(env.MCA_SSO_OIDC_REDIRECT_URI || '').trim() ||
      (base ? `${base}/api/security/sso/oidc/callback` : null),
    mfaIssuer: String(env.MCA_MFA_ISSUER || '').trim() || 'MCA Leads Suite',
    stepUpTtlMinutes: Number.isFinite(ttl) ? Math.min(120, Math.max(1, Math.round(ttl))) : 15,
  };
}

export function requireSsoEnabled(env: NodeJS.ProcessEnv = process.env): SsoDeploymentConfig {
  const cfg = ssoDeploymentConfig(env);
  if (!cfg.enabled) {
    throw securityUnavailable(
      'SSO is not enabled in this deployment (MCA_SSO_ENABLED is not "true"); ' +
        'password/Firebase sign-in is unaffected',
      'SSO_NOT_CONFIGURED'
    );
  }
  return cfg;
}

// ---------------------------------------------------------------------------
// Per-org SSO configuration validation + domain capture
// ---------------------------------------------------------------------------

export type SsoProtocol = 'saml' | 'oidc';
export type EnforcementMode = 'off' | 'optional' | 'required';

export interface SsoConfigInput {
  protocol: SsoProtocol;
  name: string;
  issuer?: string | null;
  entityId?: string | null;
  metadataUrl?: string | null;
  ssoUrl?: string | null;
  jwksUrl?: string | null;
  authorizationEndpoint?: string | null;
  tokenEndpoint?: string | null;
  clientId?: string | null;
  audience?: string | null;
  idpCertificate?: string | null;
  capturedDomains?: string[];
  enforcement?: EnforcementMode;
}

function httpsUrl(value: string | null | undefined, field: string): string | null {
  const v = String(value || '').trim();
  if (!v) return null;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw securityBad(`${field} must be a valid URL`, 'SSO_CONFIG_INVALID');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw securityBad(`${field} must be an https URL`, 'SSO_CONFIG_INVALID');
  }
  if (url.username || url.password) {
    throw securityBad(`${field} must not embed credentials`, 'SSO_CONFIG_INVALID');
  }
  return url.toString();
}

export function normalizeDomain(value: unknown): string | null {
  const v = String(value || '').trim().toLowerCase().replace(/^@/, '').replace(/\.$/, '');
  if (!v || v.length > 253) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(v)) return null;
  return v;
}

/** Validate + normalise an operator-supplied SSO config. No defaults invented. */
export function validateSsoConfigInput(input: SsoConfigInput): Required<
  Pick<SsoConfigInput, 'protocol' | 'name' | 'capturedDomains' | 'enforcement'>
> & SsoConfigInput {
  if (input.protocol !== 'saml' && input.protocol !== 'oidc') {
    throw securityBad('protocol must be "saml" or "oidc"', 'SSO_CONFIG_INVALID');
  }
  const name = String(input.name || '').trim();
  if (!name || name.length > 120) throw securityBad('name is required (max 120 chars)', 'SSO_CONFIG_INVALID');
  const enforcement = input.enforcement ?? 'optional';
  if (!['off', 'optional', 'required'].includes(enforcement)) {
    throw securityBad('enforcement must be off, optional or required', 'SSO_CONFIG_INVALID');
  }
  const capturedDomains = [...new Set((input.capturedDomains || []).map(normalizeDomain))];
  if (capturedDomains.includes(null)) {
    throw securityBad('capturedDomains must be valid domain names', 'SSO_CONFIG_INVALID');
  }
  const out: SsoConfigInput & { capturedDomains: string[]; enforcement: EnforcementMode } = {
    protocol: input.protocol,
    name,
    issuer: httpsUrl(input.issuer, 'issuer'),
    entityId: String(input.entityId || '').trim() || null,
    metadataUrl: httpsUrl(input.metadataUrl, 'metadataUrl'),
    ssoUrl: httpsUrl(input.ssoUrl, 'ssoUrl'),
    jwksUrl: httpsUrl(input.jwksUrl, 'jwksUrl'),
    authorizationEndpoint: httpsUrl(input.authorizationEndpoint, 'authorizationEndpoint'),
    tokenEndpoint: httpsUrl(input.tokenEndpoint, 'tokenEndpoint'),
    clientId: String(input.clientId || '').trim() || null,
    audience: String(input.audience || '').trim() || null,
    idpCertificate: String(input.idpCertificate || '').trim() || null,
    capturedDomains: capturedDomains as string[],
    enforcement,
  };
  if (input.protocol === 'saml') {
    if (!out.entityId) throw securityBad('SAML config requires the IdP entityId', 'SSO_CONFIG_INVALID');
    if (!out.ssoUrl && !out.metadataUrl) {
      throw securityBad('SAML config requires ssoUrl or metadataUrl (operator-supplied; none is guessed)', 'SSO_CONFIG_INVALID');
    }
    if (out.idpCertificate && !/BEGIN CERTIFICATE/.test(out.idpCertificate)) {
      throw securityBad('idpCertificate must be a PEM certificate', 'SSO_CONFIG_INVALID');
    }
  } else {
    if (!out.issuer) throw securityBad('OIDC config requires the issuer URL', 'SSO_CONFIG_INVALID');
    if (!out.clientId) throw securityBad('OIDC config requires clientId', 'SSO_CONFIG_INVALID');
  }
  return out as any;
}

/** Domain capture: exact domain match only (no implicit subdomains). */
export function emailMatchesCapturedDomain(email: string, capturedDomains: string[]): boolean {
  const domain = normalizeDomain(String(email || '').split('@')[1] || '');
  if (!domain) return false;
  return capturedDomains.map(normalizeDomain).includes(domain);
}

// ---------------------------------------------------------------------------
// SAML: SP metadata, AuthnRequest (redirect binding), assertion checks
// ---------------------------------------------------------------------------

export function xmlEscape(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildSpMetadata(deployment: SsoDeploymentConfig): string {
  if (!deployment.spEntityId || !deployment.acsUrl) {
    throw securityUnavailable(
      'SAML SP metadata is not configured (set MCA_SSO_SP_ENTITY_ID / MCA_SSO_ACS_URL or APP_BASE_URL)',
      'SSO_NOT_CONFIGURED'
    );
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata"',
    `  entityID="${xmlEscape(deployment.spEntityId)}">`,
    '  <SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true"',
    '    protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">',
    '    <NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</NameIDFormat>',
    `    <AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${xmlEscape(deployment.acsUrl)}" index="0" isDefault="true"/>`,
    '  </SPSSODescriptor>',
    '</EntityDescriptor>',
  ].join('\n');
}

export function buildSamlAuthnRequestRedirect(params: {
  ssoUrl: string;
  spEntityId: string;
  acsUrl: string;
  relayState: string;
  now?: Date;
  requestId?: string;
}): { url: string; requestId: string } {
  const requestId = params.requestId || `_${randomBytes(16).toString('hex')}`;
  const issueInstant = (params.now || new Date()).toISOString();
  const xml =
    `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ` +
    `xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${xmlEscape(requestId)}" ` +
    `Version="2.0" IssueInstant="${issueInstant}" Destination="${xmlEscape(params.ssoUrl)}" ` +
    `AssertionConsumerServiceURL="${xmlEscape(params.acsUrl)}" ` +
    `ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">` +
    `<saml:Issuer>${xmlEscape(params.spEntityId)}</saml:Issuer>` +
    `<samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" AllowCreate="true"/>` +
    `</samlp:AuthnRequest>`;
  // HTTP-Redirect binding: raw DEFLATE + base64 (node zlib, sync, small).
  const encoded = deflateRawSync(Buffer.from(xml, 'utf8')).toString('base64');
  const url = new URL(params.ssoUrl);
  url.searchParams.set('SAMLRequest', encoded);
  url.searchParams.set('RelayState', params.relayState);
  return { url: url.toString(), requestId };
}


export interface SamlAssertionClaims {
  nameId: string;
  email: string | null;
  issuer: string;
  audience: string | null;
  notBefore: string | null;
  notOnOrAfter: string | null;
  sessionIndex: string | null;
  attributes: Record<string, string[]>;
}

/** Signature verifier seam: returns true only for a valid XMLDSig. */
export type SamlSignatureVerifier = (params: {
  xml: string;
  idpCertificatePem: string | null;
}) => Promise<boolean> | boolean;

function tagText(xml: string, localName: string): string | null {
  const re = new RegExp(
    `<(?:[A-Za-z0-9_.-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${localName}>`
  );
  const m = xml.match(re);
  return m ? m[1].replace(/<[^>]+>/g, '').trim() : null;
}
function attrOf(xml: string, localName: string, attr: string): string | null {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${localName}\\b[^>]*\\b${attr}="([^"]*)"`);
  const m = xml.match(re);
  return m ? m[1] : null;
}

/**
 * Validate a SAML response. Structural checks always run; acceptance
 * additionally requires `verifier` to return true. Without a verifier
 * this rejects — it never fake-accepts an assertion.
 */
export async function validateSamlAssertion(params: {
  xml: string;
  expectedIssuer: string;
  expectedAudience: string;
  verifier?: SamlSignatureVerifier | null;
  idpCertificatePem?: string | null;
  now?: Date;
  clockSkewSeconds?: number;
}): Promise<SamlAssertionClaims> {
  const xml = String(params.xml || '');
  const reject = (code: string, msg: string) => {
    throw securityForbidden(msg, code);
  };
  if (!xml || xml.length > 1_000_000) reject('SAML_ASSERTION_INVALID', 'SAML response missing or too large');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    reject('SAML_ASSERTION_INVALID', 'SAML response with DOCTYPE/ENTITY (XXE) is rejected');
  }
  const assertionCount = (xml.match(/<(?:[A-Za-z0-9_.-]+:)?Assertion[\s>]/g) || []).length;
  if (assertionCount !== 1) {
    reject('SAML_ASSERTION_INVALID', `SAML response must contain exactly one assertion (found ${assertionCount})`);
  }
  if (!/<(?:[A-Za-z0-9_.-]+:)?Signature[\s>]/.test(xml)) {
    reject('SAML_ASSERTION_UNSIGNED', 'Unsigned SAML assertion is rejected');
  }
  const issuer = tagText(xml, 'Issuer');
  if (!issuer || issuer !== params.expectedIssuer) {
    reject('SAML_ISSUER_MISMATCH', 'SAML issuer does not match the configured IdP entity ID');
  }
  const audience = tagText(xml, 'Audience');
  if (!audience || audience !== params.expectedAudience) {
    reject('SAML_AUDIENCE_MISMATCH', 'SAML audience does not match this service provider');
  }
  const now = (params.now || new Date()).getTime();
  const skew = (params.clockSkewSeconds ?? 300) * 1000;
  const notBefore = attrOf(xml, 'Conditions', 'NotBefore');
  const notOnOrAfter = attrOf(xml, 'Conditions', 'NotOnOrAfter');
  if (notBefore && now + skew < Date.parse(notBefore)) {
    reject('SAML_ASSERTION_NOT_YET_VALID', 'SAML assertion is not yet valid');
  }
  if (!notOnOrAfter || now - skew >= Date.parse(notOnOrAfter)) {
    reject('SAML_ASSERTION_EXPIRED', 'SAML assertion is expired or has no expiry');
  }
  const nameId = tagText(xml, 'NameID');
  if (!nameId) reject('SAML_ASSERTION_INVALID', 'SAML assertion has no NameID');
  const attributes: Record<string, string[]> = {};
  for (const m of xml.matchAll(
    /<(?:[A-Za-z0-9_.-]+:)?Attribute\b[^>]*\bName="([^"]*)"[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?Attribute>/g
  )) {
    const values = [...m[2].matchAll(/<(?:[A-Za-z0-9_.-]+:)?AttributeValue(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?AttributeValue>/g)]
      .map((v) => v[1].replace(/<[^>]+>/g, '').trim());
    attributes[m[1]] = values;
  }
  const emailAttr =
    attributes['email']?.[0] ||
    attributes['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress']?.[0] ||
    null;
  const email = emailAttr || (nameId!.includes('@') ? nameId : null);

  if (!params.verifier) {
    throw securityUnavailable(
      'SAML signature verification is not configured in this deployment; ' +
        'the assertion was checked structurally but is NOT accepted',
      'SAML_SIGNATURE_VERIFIER_NOT_CONFIGURED'
    );
  }
  const signatureOk = await params.verifier({
    xml,
    idpCertificatePem: params.idpCertificatePem ?? null,
  });
  if (!signatureOk) reject('SAML_SIGNATURE_INVALID', 'SAML signature verification failed');

  return {
    nameId: nameId!,
    email,
    issuer: issuer!,
    audience,
    notBefore,
    notOnOrAfter,
    sessionIndex: attrOf(xml, 'AuthnStatement', 'SessionIndex'),
    attributes,
  };
}

// ---------------------------------------------------------------------------
// OIDC: discovery (off configured issuer), PKCE, ID-token verification
// ---------------------------------------------------------------------------

export interface OidcDiscovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

export type FetchLike = (url: string, init?: any) => Promise<any>;

/**
 * OIDC discovery: GET {issuer}/.well-known/openid-configuration —
 * the standard discovery document of the OPERATOR-CONFIGURED issuer,
 * not an invented endpoint. The document's issuer must match.
 */
export async function discoverOidc(
  issuer: string,
  fetchImpl: FetchLike = (globalThis as any).fetch
): Promise<OidcDiscovery> {
  const clean = String(issuer || '').trim().replace(/\/$/, '');
  if (!clean) throw securityUnavailable('OIDC issuer is not configured', 'SSO_NOT_CONFIGURED');
  if (typeof fetchImpl !== 'function') {
    throw securityUnavailable('OIDC discovery is unavailable in this runtime', 'SSO_NOT_CONFIGURED');
  }
  const res = await fetchImpl(`${clean}/.well-known/openid-configuration`, {
    headers: { accept: 'application/json' },
  });
  if (!res || res.ok === false) {
    throw securityUnavailable('OIDC discovery document could not be fetched from the configured issuer', 'OIDC_DISCOVERY_FAILED');
  }
  const doc = typeof res.json === 'function' ? await res.json() : res;
  if (String(doc?.issuer || '').replace(/\/$/, '') !== clean) {
    throw securityForbidden('OIDC discovery issuer does not match the configured issuer', 'OIDC_ISSUER_MISMATCH');
  }
  for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    if (!doc?.[field]) {
      throw securityUnavailable(`OIDC discovery document is missing ${field}`, 'OIDC_DISCOVERY_FAILED');
    }
    httpsUrl(doc[field], field);
  }
  return {
    issuer: clean,
    authorizationEndpoint: doc.authorization_endpoint,
    tokenEndpoint: doc.token_endpoint,
    jwksUri: doc.jwks_uri,
  };
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildOidcAuthorizationUrl(params: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  scope?: string;
}): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', params.scope || 'openid email profile');
  url.searchParams.set('state', params.state);
  url.searchParams.set('nonce', params.nonce);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

const remoteJwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/** Verify an OIDC ID token: signature (JWKS), issuer, audience, expiry, nonce. */
export async function verifyOidcIdToken(params: {
  idToken: string;
  issuer: string;
  audience: string;
  jwksUri?: string | null;
  expectedNonce?: string | null;
  /** Test seam: a jose key / JWKS resolver instead of the remote set. */
  keyOverride?: any;
}): Promise<JWTPayload> {
  let key = params.keyOverride;
  if (!key) {
    if (!params.jwksUri) {
      throw securityUnavailable(
        'OIDC JWKS URI is not configured and discovery has not supplied one; token not accepted',
        'SSO_NOT_CONFIGURED'
      );
    }
    if (!remoteJwksCache.has(params.jwksUri)) {
      remoteJwksCache.set(params.jwksUri, createRemoteJWKSet(new URL(params.jwksUri)));
    }
    key = remoteJwksCache.get(params.jwksUri);
  }
  try {
    const { payload } = await jwtVerify(params.idToken, key, {
      issuer: params.issuer,
      audience: params.audience,
      algorithms: ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256'],
    });
    if (!payload.sub) throw new Error('missing sub');
    if (params.expectedNonce && payload.nonce !== params.expectedNonce) {
      throw securityForbidden('OIDC nonce mismatch', 'OIDC_NONCE_MISMATCH');
    }
    return payload;
  } catch (err: any) {
    if (err instanceof SecurityError) throw err;
    throw securityForbidden('OIDC ID token verification failed', 'OIDC_TOKEN_INVALID');
  }
}

// ---------------------------------------------------------------------------
// TOTP (RFC 4226 HOTP / RFC 6238 TOTP) + recovery codes
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(secret: string): Buffer {
  const clean = String(secret || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw securityBad('Invalid base32 TOTP secret', 'MFA_SECRET_INVALID');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20)); // 160-bit secret (RFC 4226 §4 R6)
}

export function hotp(secretBase32: string, counter: number, digits = 6): string {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 10 ** digits).padStart(digits, '0');
}

export function totpAt(secretBase32: string, at: Date = new Date(), periodSeconds = 30): string {
  return hotp(secretBase32, Math.floor(at.getTime() / 1000 / periodSeconds));
}

/**
 * Verify a TOTP code with ±1 step drift. Returns the matched counter
 * so the caller can persist it and reject replays of the same counter.
 */
export function verifyTotp(params: {
  secretBase32: string;
  code: string;
  at?: Date;
  periodSeconds?: number;
  lastUsedCounter?: number | null;
}): { ok: boolean; counter: number | null } {
  const presented = String(params.code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(presented)) return { ok: false, counter: null };
  const period = params.periodSeconds ?? 30;
  const current = Math.floor((params.at || new Date()).getTime() / 1000 / period);
  for (const counter of [current, current - 1, current + 1]) {
    if (params.lastUsedCounter != null && counter <= params.lastUsedCounter) continue;
    const expected = hotp(params.secretBase32, counter);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(presented))) {
      return { ok: true, counter };
    }
  }
  return { ok: false, counter: null };
}

export function totpProvisioningUri(params: {
  issuer: string;
  account: string;
  secretBase32: string;
}): string {
  const label = encodeURIComponent(`${params.issuer}:${params.account}`);
  const query = new URLSearchParams({
    secret: params.secretBase32,
    issuer: params.issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

/** Recovery codes: shown once, only SHA-256 hashes are stored. */
export function generateRecoveryCodes(count = 10): { codes: string[]; hashes: string[] } {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = randomBytes(8).toString('hex').toUpperCase();
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`);
  }
  return { codes, hashes: codes.map(hashRecoveryCode) };
}
export function hashRecoveryCode(code: string): string {
  return createHash('sha256')
    .update(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), 'utf8')
    .digest('hex');
}
export function recoveryCodeMatches(code: string, storedHashHex: string): boolean {
  const presented = Buffer.from(hashRecoveryCode(code), 'hex');
  let stored: Buffer;
  try {
    stored = Buffer.from(storedHashHex, 'hex');
  } catch {
    return false;
  }
  return stored.length === presented.length && timingSafeEqual(presented, stored);
}

// ---------------------------------------------------------------------------
// MFA / session / network policy evaluation (grandfather-safe)
// ---------------------------------------------------------------------------

export interface SecurityPolicy {
  mfaPolicy: EnforcementMode;
  mfaRequiredRoles: string[];
  mfaGraceDays: number;
  mfaEnforcedFrom: string | null;
  ssoEnforcement: EnforcementMode;
  sessionMaxAgeMinutes: number | null;
  sessionIdleMinutes: number | null;
  ipAllowlist: string[];
  devicePolicy: 'off' | 'register' | 'trusted_only';
  auditRetentionDays: number | null;
  /** Legacy orgs start exempt; a director must explicitly clear this. */
  grandfatheredExempt: boolean;
}

export const DEFAULT_SECURITY_POLICY: SecurityPolicy = {
  mfaPolicy: 'off',
  mfaRequiredRoles: [],
  mfaGraceDays: 14,
  mfaEnforcedFrom: null,
  ssoEnforcement: 'off',
  sessionMaxAgeMinutes: null,
  sessionIdleMinutes: null,
  ipAllowlist: [],
  devicePolicy: 'off',
  auditRetentionDays: null,
  grandfatheredExempt: true,
};

export type MfaRequirement =
  | { required: false; reason: string }
  | { required: true; reason: string; graceEndsAt: string | null; inGrace: boolean };

/**
 * Is MFA required for this user right now? Every "no" path protects
 * legacy users: no policy row / grandfathered exemption / policy off /
 * role not listed / enforcement date in the future / still in grace.
 */
export function evaluateMfaRequirement(params: {
  policy: SecurityPolicy;
  canonicalRole: string;
  now?: Date;
}): MfaRequirement {
  const { policy } = params;
  const now = params.now || new Date();
  if (policy.grandfatheredExempt) {
    return { required: false, reason: 'grandfathered_exempt' };
  }
  if (policy.mfaPolicy !== 'required') {
    return { required: false, reason: `policy_${policy.mfaPolicy}` };
  }
  if (
    policy.mfaRequiredRoles.length > 0 &&
    !policy.mfaRequiredRoles.includes(params.canonicalRole)
  ) {
    return { required: false, reason: 'role_not_required' };
  }
  const enforcedFrom = policy.mfaEnforcedFrom ? Date.parse(policy.mfaEnforcedFrom) : null;
  if (enforcedFrom != null && now.getTime() < enforcedFrom) {
    return { required: false, reason: 'enforcement_not_started' };
  }
  const graceEndsAt =
    enforcedFrom != null
      ? new Date(enforcedFrom + Math.max(0, policy.mfaGraceDays) * 86_400_000)
      : null;
  const inGrace = graceEndsAt != null && now.getTime() < graceEndsAt.getTime();
  return {
    required: true,
    reason: inGrace ? 'required_in_grace' : 'required',
    graceEndsAt: graceEndsAt ? graceEndsAt.toISOString() : null,
    inGrace,
  };
}

export function validateSecurityPolicyInput(input: Partial<SecurityPolicy>): SecurityPolicy {
  const policy: SecurityPolicy = { ...DEFAULT_SECURITY_POLICY, ...input };
  for (const field of ['mfaPolicy', 'ssoEnforcement'] as const) {
    if (!['off', 'optional', 'required'].includes(policy[field])) {
      throw securityBad(`${field} must be off, optional or required`, 'SECURITY_POLICY_INVALID');
    }
  }
  if (!['off', 'register', 'trusted_only'].includes(policy.devicePolicy)) {
    throw securityBad('devicePolicy must be off, register or trusted_only', 'SECURITY_POLICY_INVALID');
  }
  policy.mfaRequiredRoles = [...new Set((policy.mfaRequiredRoles || []).map((r) => String(r).trim()).filter(Boolean))];
  policy.mfaGraceDays = Math.min(365, Math.max(0, Math.round(Number(policy.mfaGraceDays) || 0)));
  for (const field of ['sessionMaxAgeMinutes', 'sessionIdleMinutes'] as const) {
    const v = policy[field];
    policy[field] = v == null ? null : Math.min(60 * 24 * 30, Math.max(5, Math.round(Number(v))));
    if (v != null && !Number.isFinite(Number(v))) {
      throw securityBad(`${field} must be a number of minutes`, 'SECURITY_POLICY_INVALID');
    }
  }
  if (policy.auditRetentionDays != null) {
    const days = Math.round(Number(policy.auditRetentionDays));
    if (!Number.isFinite(days) || days < 30 || days > 3650) {
      throw securityBad('auditRetentionDays must be between 30 and 3650 (retention floor protects the audit trail)', 'SECURITY_POLICY_INVALID');
    }
    policy.auditRetentionDays = days;
  }
  policy.ipAllowlist = [...new Set((policy.ipAllowlist || []).map((e) => String(e).trim()).filter(Boolean))];
  for (const entry of policy.ipAllowlist) {
    if (!parseIpAllowlistEntry(entry)) {
      throw securityBad(`ipAllowlist entry "${entry}" is not a valid IP or CIDR range`, 'SECURITY_POLICY_INVALID');
    }
  }
  if (policy.mfaEnforcedFrom && Number.isNaN(Date.parse(policy.mfaEnforcedFrom))) {
    throw securityBad('mfaEnforcedFrom must be an ISO date', 'SECURITY_POLICY_INVALID');
  }
  policy.grandfatheredExempt = policy.grandfatheredExempt !== false;
  return policy;
}

// --- IP allowlist (IPv4 + IPv6, exact + CIDR) ------------------------------

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}
function ipv6ToBigInt(ip: string): bigint | null {
  let addr = ip.toLowerCase();
  if (addr.startsWith('::ffff:') && addr.includes('.')) {
    const v4 = ipv4ToInt(addr.slice(7));
    return v4 == null ? null : BigInt(v4);
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string) =>
    s === '' ? [] : s.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const left = parse(halves[0]);
  const right = halves.length === 2 ? parse(halves[1]) : [];
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return null;
  const groups =
    halves.length === 2
      ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill(0), ...right]
      : left;
  if (groups.length !== 8) return null;
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
}
export function parseIpAllowlistEntry(
  entry: string
): { version: 4 | 6; base: bigint; prefix: number } | null {
  const [addr, prefixRaw, ...rest] = String(entry || '').trim().split('/');
  if (rest.length > 0 || !addr) return null;
  const v4 = ipv4ToInt(addr);
  if (v4 != null) {
    const prefix = prefixRaw === undefined ? 32 : Number(prefixRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    return { version: 4, base: BigInt(v4), prefix };
  }
  const v6 = ipv6ToBigInt(addr);
  if (v6 != null) {
    const prefix = prefixRaw === undefined ? 128 : Number(prefixRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
    return { version: 6, base: v6, prefix };
  }
  return null;
}
export function ipAllowed(ip: string | null | undefined, allowlist: string[]): boolean {
  if (!allowlist.length) return true;
  const clean = String(ip || '').trim().replace(/^::ffff:/, '');
  const v4 = ipv4ToInt(clean);
  const value = v4 != null ? { version: 4 as const, n: BigInt(v4) } : null;
  const v6 = value ? null : ipv6ToBigInt(clean);
  const candidate = value || (v6 != null ? { version: 6 as const, n: v6 } : null);
  if (!candidate) return false;
  return allowlist.some((entry) => {
    const parsed = parseIpAllowlistEntry(entry);
    if (!parsed || parsed.version !== candidate.version) return false;
    const bits = parsed.version === 4 ? 32 : 128;
    const shift = BigInt(bits - parsed.prefix);
    return parsed.prefix === 0 || candidate.n >> shift === parsed.base >> shift;
  });
}

// --- Session policy seam -----------------------------------------------------

export function evaluateSessionPolicy(params: {
  policy: SecurityPolicy;
  /** Token issued-at / auth_time (seconds since epoch), if known. */
  authTimeSeconds?: number | null;
  lastActivityAt?: Date | null;
  now?: Date;
}): { ok: boolean; reason: string } {
  const now = params.now || new Date();
  const { policy } = params;
  if (policy.grandfatheredExempt) return { ok: true, reason: 'grandfathered_exempt' };
  if (policy.sessionMaxAgeMinutes != null && params.authTimeSeconds) {
    const ageMinutes = (now.getTime() / 1000 - params.authTimeSeconds) / 60;
    if (ageMinutes > policy.sessionMaxAgeMinutes) {
      return { ok: false, reason: 'session_max_age_exceeded' };
    }
  }
  if (policy.sessionIdleMinutes != null && params.lastActivityAt) {
    const idleMinutes = (now.getTime() - params.lastActivityAt.getTime()) / 60_000;
    if (idleMinutes > policy.sessionIdleMinutes) {
      return { ok: false, reason: 'session_idle_exceeded' };
    }
  }
  return { ok: true, reason: 'within_policy' };
}

export function hashDeviceId(deviceId: string): string {
  return createHash('sha256').update(String(deviceId || ''), 'utf8').digest('hex');
}
