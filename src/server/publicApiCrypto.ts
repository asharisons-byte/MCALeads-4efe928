/**
 * Secret handling for the public API / connectors (Sprint 6 batch B,
 * MCA-049/050).
 *
 * - API keys / OAuth client secrets: high-entropy random values shown
 *   exactly once; only their SHA-256 hash is stored. Verification is
 *   constant-time over the hashes.
 * - Webhook signing secrets / connector secrets (Google refresh token,
 *   inbound-webhook secret): must be recoverable to sign/verify, so
 *   they are stored only as AES-256-GCM ciphertext under the env
 *   master key MCA_ENCRYPTION_MASTER_KEY. Without a usable master key
 *   these features fail closed (creation refused, deliveries/syncs
 *   recorded failed) — plaintext is never stored as a fallback.
 * - OAuth access tokens: HS256 JWTs (jose) signed with
 *   MCA_OAUTH_SIGNING_SECRET; unset/short = OAuth unavailable
 *   (fail closed), API keys keep working.
 *
 * Secrets are never logged by this module.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';

export class PublicApiError extends Error {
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

export const publicApiBad = (msg: string, code = 'PUBLIC_API_BAD_REQUEST') =>
  new PublicApiError(code, 400, msg);
export const publicApiNotFound = (what: string) =>
  new PublicApiError('NOT_FOUND', 404, `${what} not found in this organisation`);
export const publicApiForbidden = (msg: string, code: string) =>
  new PublicApiError(code, 403, msg);
export const publicApiUnavailable = (msg: string, code: string) =>
  new PublicApiError(code, 503, msg);

// ---------------------------------------------------------------------------
// Hashing (API keys, OAuth client secrets)
// ---------------------------------------------------------------------------

export const sha256Hex = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

/** Constant-time compare of a presented secret against a stored hash. */
export function secretMatchesHash(presented: string, storedHashHex: string): boolean {
  if (!presented || !storedHashHex) return false;
  const presentedHash = Buffer.from(sha256Hex(presented), 'hex');
  let stored: Buffer;
  try {
    stored = Buffer.from(storedHashHex, 'hex');
  } catch {
    return false;
  }
  return stored.length === presentedHash.length && timingSafeEqual(presentedHash, stored);
}

const b64url = (buf: Buffer) => buf.toString('base64url');

/** New API key: "mca_live_<32 chars>"; prefix = first 17 chars (identification only). */
export function generateApiKey(): { key: string; keyPrefix: string } {
  const key = `mca_live_${b64url(randomBytes(24))}`;
  return { key, keyPrefix: key.slice(0, 17) };
}

export function apiKeyPrefixOf(presented: string): string | null {
  if (!presented.startsWith('mca_live_') || presented.length < 24) return null;
  return presented.slice(0, 17);
}

export function generateOAuthClientCredentials(): { clientId: string; clientSecret: string } {
  return {
    clientId: `mca_client_${b64url(randomBytes(16))}`,
    clientSecret: `mca_secret_${b64url(randomBytes(32))}`,
  };
}

/** Webhook / inbound signing secret: "whsec_<32 chars>", shown once. */
export function generateSigningSecret(): { secret: string; secretPrefix: string } {
  const secret = `whsec_${b64url(randomBytes(24))}`;
  return { secret, secretPrefix: secret.slice(0, 12) };
}

// ---------------------------------------------------------------------------
// Encryption at rest (AES-256-GCM under env master key, fail closed)
// ---------------------------------------------------------------------------

const MASTER_KEY_ENV = 'MCA_ENCRYPTION_MASTER_KEY';

function masterKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = String(env[MASTER_KEY_ENV] || '').trim();
  if (raw.length < 16) return null;
  // Accept a base64/hex-encoded 32-byte key verbatim; otherwise derive
  // a 32-byte key by SHA-256 of the configured passphrase. Either way
  // the operator secret itself is never stored.
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const decoded = Buffer.from(raw, 'base64');
    if (decoded.length === 32 && decoded.toString('base64') === raw) return decoded;
  } catch { /* fall through to derivation */ }
  return createHash('sha256').update(raw, 'utf8').digest();
}

export function encryptionConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return masterKey(env) !== null;
}

export function requireEncryption(env: NodeJS.ProcessEnv = process.env): void {
  if (!encryptionConfigured(env)) {
    throw publicApiUnavailable(
      `Secret storage is not configured (${MASTER_KEY_ENV} unset or too short); ` +
        'webhook/connector secrets are never stored in plaintext',
      'ENCRYPTION_NOT_CONFIGURED'
    );
  }
}

/** Encrypt a secret for storage. Throws (fail closed) without a master key. */
export function encryptSecret(plaintext: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = masterKey(env);
  if (!key) {
    throw publicApiUnavailable(
      `Secret storage is not configured (${MASTER_KEY_ENV} unset or too short)`,
      'ENCRYPTION_NOT_CONFIGURED'
    );
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', b64url(iv), b64url(tag), b64url(ciphertext)].join(':');
}

/** Decrypt a stored secret; null when unconfigured/corrupt (fail closed). */
export function decryptSecret(
  stored: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!stored) return null;
  const key = masterKey(env);
  if (!key) return null;
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// OAuth access tokens (HS256 via jose, env signing secret, fail closed)
// ---------------------------------------------------------------------------

const OAUTH_SECRET_ENV = 'MCA_OAUTH_SIGNING_SECRET';
export const OAUTH_ISSUER = 'mca-leads-suite';
export const OAUTH_AUDIENCE = 'mca-public-api';

function oauthSigningKey(env: NodeJS.ProcessEnv = process.env): Uint8Array | null {
  const raw = String(env[OAUTH_SECRET_ENV] || '').trim();
  if (raw.length < 32) return null;
  return new TextEncoder().encode(raw);
}

export function oauthConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return oauthSigningKey(env) !== null;
}

export function oauthTokenTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MCA_OAUTH_TOKEN_TTL_SECONDS);
  if (!Number.isFinite(n)) return 900;
  return Math.min(3600, Math.max(60, Math.round(n)));
}

export interface OAuthTokenClaims {
  organizationId: number;
  clientId: string;
  clientRowId: number;
  scopes: string[];
}

export async function issueOAuthToken(
  claims: OAuthTokenClaims,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ accessToken: string; expiresIn: number }> {
  const key = oauthSigningKey(env);
  if (!key) {
    throw publicApiUnavailable(
      `OAuth is not configured in this environment (${OAUTH_SECRET_ENV} unset or shorter than 32 characters); API keys still work`,
      'OAUTH_NOT_CONFIGURED'
    );
  }
  const expiresIn = oauthTokenTtlSeconds(env);
  const accessToken = await new SignJWT({
    org: claims.organizationId,
    client_id: claims.clientId,
    client_row_id: claims.clientRowId,
    scope: claims.scopes.join(' '),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(OAUTH_ISSUER)
    .setAudience(OAUTH_AUDIENCE)
    .setSubject(claims.clientId)
    .setIssuedAt()
    .setExpirationTime(`${expiresIn}s`)
    .sign(key);
  return { accessToken, expiresIn };
}

/** Verify an OAuth access token; null when invalid/unconfigured (fail closed). */
export async function verifyOAuthToken(
  token: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OAuthTokenClaims | null> {
  const key = oauthSigningKey(env);
  if (!key || token.split('.').length !== 3) return null;
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: OAUTH_ISSUER,
      audience: OAUTH_AUDIENCE,
      algorithms: ['HS256'],
    });
    const organizationId = Number(payload.org);
    const clientRowId = Number(payload.client_row_id);
    const clientId = String(payload.client_id || '');
    if (!Number.isInteger(organizationId) || organizationId <= 0) return null;
    if (!Number.isInteger(clientRowId) || clientRowId <= 0 || !clientId) return null;
    const scopes = String(payload.scope || '').split(/\s+/).filter(Boolean);
    return { organizationId, clientId, clientRowId, scopes };
  } catch {
    return null;
  }
}
