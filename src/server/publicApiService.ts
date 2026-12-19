/**
 * Public API + API keys / OAuth + webhook subscriptions (Sprint 6
 * batch B, MCA-049).
 *
 * - Versioned REST API under /api/v1/* (routes in
 *   src/routes/publicApiRoutes.ts) for leads, segments, campaigns and
 *   conversations, reusing the existing org-scoped services. Tenant
 *   isolation is absolute: the credential resolves exactly one org and
 *   cross-org ids answer 404.
 * - API keys: generated, shown once, stored as SHA-256 hash + prefix,
 *   scoped, expiring, revocable, last-used tracked, per-key rate
 *   limited. OAuth client-credentials: client id/secret (secret hashed,
 *   shown once) exchanged at POST /api/v1/oauth/token for a short-lived
 *   HS256 token (jose). Without MCA_OAUTH_SIGNING_SECRET OAuth is
 *   honestly unavailable (503) and API keys still work.
 * - Webhook subscriptions: org registers a public https URL + events;
 *   payloads are HMAC-SHA256 signed with a per-subscription secret
 *   shown once and stored only as AES-256-GCM ciphertext under
 *   MCA_ENCRYPTION_MASTER_KEY (fail closed without it). Delivery runs
 *   on the durable queue (webhook_delivery jobs) with retry/backoff,
 *   dead-letter and UNKNOWN parking on timeout — never blind-retried.
 *   Every attempt is in webhook_deliveries (delivery log).
 * - External writes cannot bypass existing gates: campaign launch and
 *   conversation replies go through the same consent/compliance/plan
 *   gated services as the UI; campaign creation via API is a draft and
 *   sends nothing.
 * - Pre-migration (0014) management reads degrade
 *   (storeAvailable=false), mutations fail closed 503, and credential
 *   authentication fails closed — no key can authenticate against a
 *   store that does not exist yet.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { getAuditStore } from '../db/sprint2Repository.js';
import { runWithServiceContext } from '../db/rls.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import {
  PublicApiStoreUnavailableError,
  findApiKeysByPrefixServiceLookup,
  findOAuthClientsByClientIdServiceLookup,
  getApiKey,
  getOAuthClient,
  getWebhookDelivery,
  getWebhookSubscription,
  insertApiKey,
  insertOAuthClient,
  insertWebhookDeliveryIfAbsent,
  insertWebhookSubscription,
  listApiKeys,
  listOAuthClients,
  listWebhookDeliveries,
  listWebhookSubscriptions,
  updateApiKey,
  updateOAuthClient,
  updateWebhookDelivery,
  updateWebhookSubscription,
  type ApiKey,
  type OAuthClient,
  type WebhookDelivery,
  type WebhookSubscription,
} from '../db/publicApiRepository.js';
import {
  createDbLead,
  getDbLeadById,
  getDbLeads,
  getDbLeadsCount,
  updateDbLead,
  LeadDuplicateConflictError,
} from '../db/repository.js';
import { recordAudit } from './auditLog.js';
import { UnknownOutcomeError, type OutboundJob } from './jobQueue.js';
import { checkPlan } from './planGate.js';
import { PLAN_FEATURES } from './planCatalogue.js';
import type { LeadManagementActor, LeadManagementCtx } from './leadManagementService.js';
import {
  PublicApiError,
  apiKeyPrefixOf,
  decryptSecret,
  encryptSecret,
  generateApiKey,
  generateOAuthClientCredentials,
  generateSigningSecret,
  issueOAuthToken,
  oauthConfigured,
  encryptionConfigured,
  publicApiBad,
  publicApiForbidden,
  publicApiNotFound,
  publicApiUnavailable,
  requireEncryption,
  secretMatchesHash,
  sha256Hex,
  verifyOAuthToken,
} from './publicApiCrypto.js';

export { PublicApiError, oauthConfigured, encryptionConfigured };

// ---------------------------------------------------------------------------
// Scopes + events
// ---------------------------------------------------------------------------

export const API_SCOPES = [
  'leads:read', 'leads:write',
  'segments:read', 'segments:write',
  'campaigns:read', 'campaigns:write',
  'conversations:read', 'conversations:write',
] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const WEBHOOK_EVENTS = [
  'lead.created',
  'lead.updated',
  'segment.created',
  'campaign.created',
  'campaign.launched',
  'conversation.reply',
  'conversation.outbound',
  'meeting.booked',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export function validateScopes(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw publicApiBad(`scopes must be a non-empty array drawn from: ${API_SCOPES.join(', ')}`, 'API_SCOPES_INVALID');
  }
  const scopes = [...new Set(raw.map((s) => String(s).trim()))];
  const unknown = scopes.filter((s) => !(API_SCOPES as readonly string[]).includes(s));
  if (unknown.length) {
    throw publicApiBad(`Unknown scope(s): ${unknown.join(', ')}. Valid: ${API_SCOPES.join(', ')}`, 'API_SCOPES_INVALID');
  }
  return scopes;
}

export function validateWebhookEvents(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw publicApiBad(`events must be a non-empty array drawn from: ${WEBHOOK_EVENTS.join(', ')}`, 'WEBHOOK_EVENTS_INVALID');
  }
  const events = [...new Set(raw.map((s) => String(s).trim()))];
  const unknown = events.filter((s) => !(WEBHOOK_EVENTS as readonly string[]).includes(s));
  if (unknown.length) {
    throw publicApiBad(`Unknown event(s): ${unknown.join(', ')}. Valid: ${WEBHOOK_EVENTS.join(', ')}`, 'WEBHOOK_EVENTS_INVALID');
  }
  return events;
}

/** Public https URLs only (same SSRF posture as workflow webhook-out). */
export function validatePublicHttpsUrl(raw: unknown, what = 'url'): string {
  const url = String(raw || '').trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw publicApiBad(`${what} must be a valid URL`, 'WEBHOOK_URL_INVALID');
  }
  if (parsed.protocol !== 'https:') {
    throw publicApiBad(`${what} must be https`, 'WEBHOOK_URL_INVALID');
  }
  const host = parsed.hostname.toLowerCase();
  const privateHost =
    host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
    /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host) ||
    host === '::1' || host === '[::1]';
  if (privateHost) {
    throw publicApiBad(
      `${what} must be a public https endpoint (private/loopback hosts are refused)`,
      'WEBHOOK_URL_INVALID'
    );
  }
  if (parsed.username || parsed.password) {
    throw publicApiBad(`${what} must not embed credentials`, 'WEBHOOK_URL_INVALID');
  }
  return parsed.toString();
}

function parseName(raw: unknown, what: string): string {
  const name = String(raw || '').trim();
  if (!name || name.length > 120) throw publicApiBad(`${what} name is required (max 120 characters)`);
  return name;
}

function parseExpiry(raw: unknown): Date | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const date = new Date(String(raw));
  if (Number.isNaN(date.getTime())) throw publicApiBad('expiresAt must be a valid date/time');
  if (date.getTime() <= Date.now()) throw publicApiBad('expiresAt must be in the future');
  return date;
}

function parseRateLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 120;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 6000) {
    throw publicApiBad('rateLimitPerMinute must be an integer 1..6000');
  }
  return n;
}

// ---------------------------------------------------------------------------
// Actors + audit
// ---------------------------------------------------------------------------

export interface ManagementActor {
  userId: number;
  email: string;
  role: string;
}

export interface ApiActor {
  organizationId: number;
  credentialType: 'api_key' | 'oauth';
  credentialId: number;
  /** Non-secret label for audit/logs: key prefix or client id. */
  label: string;
  scopes: string[];
  rateLimitPerMinute: number;
  /** Credential creator (the user who granted the scopes); 0 if unknown. */
  userId: number;
}

export function apiActorAsLeadActor(actor: ApiActor): LeadManagementActor {
  return {
    userId: actor.userId,
    email: `${actor.credentialType}:${actor.label}`,
    // Not a restricted sales role: an org API credential sees the org's
    // leads, bounded by its scopes — the same visibility a manager has.
    role: 'API_CLIENT',
  };
}

async function auditApi(
  organizationId: number,
  actor: { userId: number | null; email: string | null; role: string | null },
  ctx: LeadManagementCtx,
  action: string,
  resourceType: string,
  resourceId: string,
  outcome: 'success' | 'denied' | 'failed' = 'success',
  reason: string | null = null,
  newData?: unknown
) {
  await recordAudit(getAuditStore(), {
    organizationId,
    userId: actor.userId,
    actorEmail: actor.email,
    actorRole: actor.role,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    action,
    resourceType,
    resourceId,
    outcome,
    reason,
    newData,
  });
}

export const auditApiMutation = (
  actor: ApiActor, ctx: LeadManagementCtx, action: string,
  resourceType: string, resourceId: string, newData?: unknown
) => auditApi(
  actor.organizationId,
  { userId: actor.userId || null, email: `${actor.credentialType}:${actor.label}`, role: 'API_CLIENT' },
  ctx, action, resourceType, resourceId, 'success', null, newData
);

/** Plan gate for API access (api_access feature; legacy orgs pass). */
export async function assertApiPlan(organizationId: number, actor?: ApiActor, ctx?: LeadManagementCtx) {
  const { effective, decision } = await checkPlan(organizationId, {
    feature: PLAN_FEATURES.API_ACCESS,
  });
  if (!decision.allowed) {
    if (actor && ctx) {
      await auditApi(
        organizationId,
        { userId: actor.userId || null, email: `${actor.credentialType}:${actor.label}`, role: 'API_CLIENT' },
        ctx, 'billing.plan_gate', 'plan', effective.planId, 'denied', decision.code,
        { feature: PLAN_FEATURES.API_ACCESS }
      );
    }
    throw new PublicApiError(decision.code, 402, decision.reason, {
      planId: effective.planId,
      subscriptionStatus: effective.status,
      upgradeRequired: true,
    });
  }
  return effective;
}

// ---------------------------------------------------------------------------
// Public views (never hash / secret / ciphertext)
// ---------------------------------------------------------------------------

const iso = (d: Date | null) => d?.toISOString() ?? null;

export function publicApiKey(k: ApiKey) {
  return {
    id: k.id, name: k.name, keyPrefix: k.keyPrefix, scopes: k.scopes ?? [],
    rateLimitPerMinute: k.rateLimitPerMinute,
    expiresAt: iso(k.expiresAt), revokedAt: iso(k.revokedAt),
    lastUsedAt: iso(k.lastUsedAt), lastUsedIp: k.lastUsedIp,
    createdByUserId: k.createdByUserId,
    createdAt: iso(k.createdAt), updatedAt: iso(k.updatedAt),
    status: k.revokedAt ? 'revoked' : k.expiresAt && k.expiresAt <= new Date() ? 'expired' : 'active',
  };
}

export function publicOAuthClient(c: OAuthClient) {
  return {
    id: c.id, name: c.name, clientId: c.clientId, scopes: c.scopes ?? [],
    rateLimitPerMinute: c.rateLimitPerMinute,
    expiresAt: iso(c.expiresAt), revokedAt: iso(c.revokedAt),
    lastUsedAt: iso(c.lastUsedAt), createdByUserId: c.createdByUserId,
    createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt),
    status: c.revokedAt ? 'revoked' : c.expiresAt && c.expiresAt <= new Date() ? 'expired' : 'active',
  };
}

export function publicWebhookSubscription(s: WebhookSubscription) {
  return {
    id: s.id, name: s.name, url: s.url, events: s.events ?? [],
    secretPrefix: s.secretPrefix, isActive: s.isActive,
    lastDeliveryAt: iso(s.lastDeliveryAt), lastDeliveryStatus: s.lastDeliveryStatus,
    createdByUserId: s.createdByUserId, archivedAt: iso(s.archivedAt),
    createdAt: iso(s.createdAt), updatedAt: iso(s.updatedAt),
  };
}

export function publicWebhookDelivery(d: WebhookDelivery) {
  return {
    id: d.id, subscriptionId: d.subscriptionId, eventType: d.eventType,
    eventId: d.eventId, status: d.status, attempts: d.attempts,
    maxAttempts: d.maxAttempts, nextAttemptAt: iso(d.nextAttemptAt),
    lastAttemptAt: iso(d.lastAttemptAt), responseStatus: d.responseStatus,
    lastError: d.lastError, jobId: d.jobId, deliveredAt: iso(d.deliveredAt),
    createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt),
  };
}

// ---------------------------------------------------------------------------
// Management: API keys / OAuth clients / webhook subscriptions
// ---------------------------------------------------------------------------

async function readDegrading<T>(fn: () => Promise<T>, fallback: T) {
  try {
    return { data: await fn(), storeAvailable: true };
  } catch (err: any) {
    if (err instanceof PublicApiStoreUnavailableError) {
      return { data: fallback, storeAvailable: false };
    }
    throw err;
  }
}

export async function apiIntegrationsOverview(organizationId: number) {
  const { data, storeAvailable } = await readDegrading(async () => {
    const [keys, clients, subs, deliveries] = await Promise.all([
      listApiKeys(organizationId),
      listOAuthClients(organizationId),
      listWebhookSubscriptions(organizationId),
      listWebhookDeliveries(organizationId),
    ]);
    return {
      apiKeys: keys.map(publicApiKey),
      oauthClients: clients.map(publicOAuthClient),
      webhookSubscriptions: subs.filter((s) => !s.archivedAt).map(publicWebhookSubscription),
      webhookDeliveries: [...deliveries]
        .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 100)
        .map(publicWebhookDelivery),
    };
  }, { apiKeys: [], oauthClients: [], webhookSubscriptions: [], webhookDeliveries: [] });
  return {
    ...data,
    storeAvailable,
    scopes: [...API_SCOPES],
    webhookEvents: [...WEBHOOK_EVENTS],
    oauthConfigured: oauthConfigured(),
    encryptionConfigured: encryptionConfigured(),
    openApiUrl: '/api/v1/openapi.json',
    note: storeAvailable
      ? 'Secrets are shown exactly once at creation. API keys/OAuth secrets are stored hashed; webhook secrets encrypted at rest.'
      : 'Public API storage is not available yet (migration 0014 not applied). Nothing can be created and no credential can authenticate until then.',
  };
}

export async function createApiKey(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx, input: any
) {
  const name = parseName(input?.name, 'API key');
  const scopes = validateScopes(input?.scopes);
  const expiresAt = parseExpiry(input?.expiresAt);
  const rateLimitPerMinute = parseRateLimit(input?.rateLimitPerMinute);
  const { key, keyPrefix } = generateApiKey();
  const saved = await insertApiKey({
    id: null, organizationId, name, keyPrefix, keyHash: sha256Hex(key),
    scopes, rateLimitPerMinute, expiresAt, revokedAt: null,
    lastUsedAt: null, lastUsedIp: null, createdByUserId: actor.userId,
    createdAt: null, updatedAt: null,
  });
  await auditApi(organizationId, actor, ctx, 'api_key.create', 'api_key',
    String(saved!.id), 'success', null, { name, keyPrefix, scopes, expiresAt: iso(expiresAt) });
  // Plaintext returned exactly once, in this response only.
  return { apiKey: publicApiKey(saved!), key, shownOnce: true };
}

export async function revokeApiKey(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx, id: number
) {
  const existing = await getApiKey(organizationId, id);
  if (!existing) throw publicApiNotFound('API key');
  if (existing.revokedAt) return { apiKey: publicApiKey(existing), alreadyRevoked: true };
  const updated = await updateApiKey(organizationId, id, { revokedAt: new Date() });
  await auditApi(organizationId, actor, ctx, 'api_key.revoke', 'api_key', String(id),
    'success', null, { keyPrefix: existing.keyPrefix });
  return { apiKey: publicApiKey(updated!), alreadyRevoked: false };
}

export async function createOAuthClient(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx, input: any
) {
  const name = parseName(input?.name, 'OAuth client');
  const scopes = validateScopes(input?.scopes);
  const expiresAt = parseExpiry(input?.expiresAt);
  const rateLimitPerMinute = parseRateLimit(input?.rateLimitPerMinute);
  const { clientId, clientSecret } = generateOAuthClientCredentials();
  const saved = await insertOAuthClient({
    id: null, organizationId, name, clientId,
    clientSecretHash: sha256Hex(clientSecret),
    scopes, rateLimitPerMinute, expiresAt, revokedAt: null,
    lastUsedAt: null, createdByUserId: actor.userId,
    createdAt: null, updatedAt: null,
  });
  if (!saved) throw publicApiBad('Client id collision; retry creation', 'OAUTH_CLIENT_CONFLICT');
  await auditApi(organizationId, actor, ctx, 'oauth_client.create', 'oauth_client',
    String(saved.id), 'success', null, { name, clientId, scopes, expiresAt: iso(expiresAt) });
  return {
    oauthClient: publicOAuthClient(saved),
    clientId,
    clientSecret,
    shownOnce: true,
    oauthConfigured: oauthConfigured(),
    note: oauthConfigured()
      ? 'Exchange client_id + client_secret at POST /api/v1/oauth/token (grant_type=client_credentials).'
      : 'OAuth token issuance is not configured in this environment (MCA_OAUTH_SIGNING_SECRET unset); the client is stored but cannot obtain tokens until it is set. API keys still work.',
  };
}

export async function revokeOAuthClient(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx, id: number
) {
  const existing = await getOAuthClient(organizationId, id);
  if (!existing) throw publicApiNotFound('OAuth client');
  if (existing.revokedAt) return { oauthClient: publicOAuthClient(existing), alreadyRevoked: true };
  const updated = await updateOAuthClient(organizationId, id, { revokedAt: new Date() });
  await auditApi(organizationId, actor, ctx, 'oauth_client.revoke', 'oauth_client', String(id),
    'success', null, { clientId: existing.clientId });
  return { oauthClient: publicOAuthClient(updated!), alreadyRevoked: false };
}

export async function createWebhookSubscription(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx, input: any
) {
  const name = parseName(input?.name, 'Webhook subscription');
  const url = validatePublicHttpsUrl(input?.url);
  const events = validateWebhookEvents(input?.events);
  // Signing needs the secret back; without encryption at rest we refuse
  // rather than store plaintext (fail closed).
  requireEncryption();
  const { secret, secretPrefix } = generateSigningSecret();
  const saved = await insertWebhookSubscription({
    id: null, organizationId, name, url, events,
    secretEncrypted: encryptSecret(secret), secretPrefix,
    isActive: input?.isActive !== false,
    lastDeliveryAt: null, lastDeliveryStatus: null,
    createdByUserId: actor.userId, archivedAt: null,
    createdAt: null, updatedAt: null,
  });
  await auditApi(organizationId, actor, ctx, 'webhook_subscription.create',
    'webhook_subscription', String(saved!.id), 'success', null,
    { name, url, events, secretPrefix });
  return {
    webhookSubscription: publicWebhookSubscription(saved!),
    signingSecret: secret,
    shownOnce: true,
    note: 'Verify X-MCA-Signature: sha256=<HMAC_SHA256(secret, "<X-MCA-Timestamp>.<raw body>")>. Dedupe on X-MCA-Event-Id.',
  };
}

export async function updateWebhookSubscriptionRecord(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx,
  id: number, input: any
) {
  const existing = await getWebhookSubscription(organizationId, id);
  if (!existing || existing.archivedAt) throw publicApiNotFound('Webhook subscription');
  const patch: Partial<WebhookSubscription> = {};
  if (input?.name !== undefined) patch.name = parseName(input.name, 'Webhook subscription');
  if (input?.url !== undefined) patch.url = validatePublicHttpsUrl(input.url);
  if (input?.events !== undefined) patch.events = validateWebhookEvents(input.events);
  if (input?.isActive !== undefined) patch.isActive = Boolean(input.isActive);
  if (input?.archived === true) { patch.archivedAt = new Date(); patch.isActive = false; }
  if (Object.keys(patch).length === 0) throw publicApiBad('No subscription fields supplied');
  const updated = await updateWebhookSubscription(organizationId, id, patch);
  await auditApi(organizationId, actor, ctx, 'webhook_subscription.update',
    'webhook_subscription', String(id), 'success', null,
    { fields: Object.keys(patch), isActive: updated!.isActive, archived: Boolean(updated!.archivedAt) });
  return { webhookSubscription: publicWebhookSubscription(updated!) };
}

/** Manual redelivery of a failed/dead-letter/unknown delivery (audited). */
export async function redeliverWebhookDelivery(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx, id: number
) {
  const existing = await getWebhookDelivery(organizationId, id);
  if (!existing) throw publicApiNotFound('Webhook delivery');
  if (existing.status === 'delivered') {
    throw new PublicApiError('WEBHOOK_ALREADY_DELIVERED', 409, 'Delivery already succeeded; refusing to resend');
  }
  const { job } = await getJobStore().enqueue({
    organizationId,
    jobType: 'webhook_delivery',
    idempotencyKey: `webhook-delivery:${existing.id}:redeliver:${randomUUID()}`,
    payload: { deliveryId: existing.id },
    maxAttempts: existing.maxAttempts,
    createdByUserId: actor.userId,
  });
  const updated = await updateWebhookDelivery(organizationId, id, {
    status: 'pending', attempts: 0, jobId: job.id, lastError: null, nextAttemptAt: new Date(),
  });
  await auditApi(organizationId, actor, ctx, 'webhook_delivery.redeliver',
    'webhook_delivery', String(id), 'success', null,
    { eventType: existing.eventType, previousStatus: existing.status, jobId: job.id });
  return { delivery: publicWebhookDelivery(updated!), jobId: job.id };
}

// ---------------------------------------------------------------------------
// Credential authentication (fail closed) + per-credential rate limit
// ---------------------------------------------------------------------------

const credentialDenied = (code: string, message: string) =>
  new PublicApiError(code, 401, message);

function assertCredentialUsable(row: { revokedAt: Date | null; expiresAt: Date | null }, kind: string) {
  if (row.revokedAt) throw credentialDenied('API_CREDENTIAL_REVOKED', `${kind} has been revoked`);
  if (row.expiresAt && row.expiresAt <= new Date()) {
    throw credentialDenied('API_CREDENTIAL_EXPIRED', `${kind} has expired`);
  }
}

/**
 * Resolve an API credential to exactly one org. Accepts
 * `X-Api-Key: mca_live_...`, `Authorization: Bearer mca_live_...`, or
 * `Authorization: Bearer <OAuth JWT>`. Store-unavailable (pre-0014)
 * propagates as a coded 503: authentication fails closed.
 */
export async function authenticateApiCredential(params: {
  apiKeyHeader?: string | null;
  authorizationHeader?: string | null;
  ip?: string | null;
}): Promise<ApiActor> {
  // Pre-organisation lookup: the credential resolves the org, so the
  // api_keys/oauth_clients reads (and last-used write) run in service
  // RLS context — migration 0014 FORCEs RLS with a 'service'
  // allowance for exactly this, like sophia_agents in 0013. Without
  // it the lookup would see zero rows once 0014 is applied. The
  // route layer switches to the resolved org context afterwards.
  return runWithServiceContext(() => authenticateApiCredentialInner(params));
}

async function authenticateApiCredentialInner(params: {
  apiKeyHeader?: string | null;
  authorizationHeader?: string | null;
  ip?: string | null;
}): Promise<ApiActor> {
  const bearer = String(params.authorizationHeader || '').startsWith('Bearer ')
    ? String(params.authorizationHeader).slice(7).trim()
    : '';
  const presentedKey = String(params.apiKeyHeader || '').trim() ||
    (bearer.startsWith('mca_live_') ? bearer : '');

  if (presentedKey) {
    const prefix = apiKeyPrefixOf(presentedKey);
    if (!prefix) throw credentialDenied('API_KEY_INVALID', 'Invalid API key');
    const candidates = await findApiKeysByPrefixServiceLookup(prefix);
    const match = candidates.find((k) => secretMatchesHash(presentedKey, k.keyHash));
    if (!match) throw credentialDenied('API_KEY_INVALID', 'Invalid API key');
    assertCredentialUsable(match, 'API key');
    await updateApiKey(match.organizationId, match.id!, {
      lastUsedAt: new Date(), lastUsedIp: params.ip ?? null,
    }).catch(() => null);
    return {
      organizationId: match.organizationId,
      credentialType: 'api_key',
      credentialId: match.id!,
      label: match.keyPrefix,
      scopes: match.scopes ?? [],
      rateLimitPerMinute: match.rateLimitPerMinute || 120,
      userId: match.createdByUserId ?? 0,
    };
  }

  if (bearer) {
    const claims = await verifyOAuthToken(bearer);
    if (!claims) {
      throw credentialDenied(
        oauthConfigured() ? 'OAUTH_TOKEN_INVALID' : 'OAUTH_NOT_CONFIGURED',
        oauthConfigured()
          ? 'Invalid or expired OAuth access token'
          : 'OAuth is not configured in this environment; use an API key'
      );
    }
    // Re-load the client org-scoped: revocation/expiry/scope narrowing
    // after issuance take effect immediately.
    const client = await getOAuthClient(claims.organizationId, claims.clientRowId);
    if (!client || client.clientId !== claims.clientId) {
      throw credentialDenied('OAUTH_TOKEN_INVALID', 'OAuth client no longer exists');
    }
    assertCredentialUsable(client, 'OAuth client');
    const scopes = claims.scopes.filter((s) => (client.scopes ?? []).includes(s));
    await updateOAuthClient(client.organizationId, client.id!, { lastUsedAt: new Date() })
      .catch(() => null);
    return {
      organizationId: client.organizationId,
      credentialType: 'oauth',
      credentialId: client.id!,
      label: client.clientId,
      scopes,
      rateLimitPerMinute: client.rateLimitPerMinute || 120,
      userId: client.createdByUserId ?? 0,
    };
  }

  throw credentialDenied(
    'API_CREDENTIAL_MISSING',
    'Provide X-Api-Key: mca_live_... or Authorization: Bearer <OAuth token>'
  );
}

export function requireApiScope(actor: ApiActor, scope: ApiScope) {
  if (!actor.scopes.includes(scope)) {
    throw publicApiForbidden(
      `This credential lacks the ${scope} scope (granted: ${actor.scopes.join(', ') || 'none'})`,
      'API_SCOPE_DENIED'
    );
  }
}

// Per-credential fixed-window limiter. Per-instance on serverless like
// the existing route limiter: an abuse damper, not a global quota.
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
export function __resetApiRateLimitsForTest() { rateBuckets.clear(); }

export function checkApiRateLimit(actor: ApiActor, now = Date.now()) {
  const key = `${actor.credentialType}:${actor.credentialId}`;
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + 60_000 };
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }
  bucket.count += 1;
  const limit = actor.rateLimitPerMinute || 120;
  const remaining = Math.max(0, limit - bucket.count);
  if (bucket.count > limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    throw new PublicApiError(
      'RATE_LIMITED', 429,
      `Rate limit exceeded for this credential (${limit}/minute). Retry in ${retryAfterSeconds} seconds.`,
      { retryAfterSeconds, rateLimit: limit, rateRemaining: 0 }
    );
  }
  return { limit, remaining, resetAt: bucket.resetAt };
}

/** OAuth client-credentials token exchange. */
export async function oauthTokenExchange(input: Parameters<typeof oauthTokenExchangeInner>[0]) {
  // Pre-organisation client lookup: service RLS context (see
  // authenticateApiCredential / migration 0014 phase 5).
  return runWithServiceContext(() => oauthTokenExchangeInner(input));
}

async function oauthTokenExchangeInner(input: {
  grantType?: string; clientId?: string; clientSecret?: string; scope?: string;
  basicAuth?: { clientId: string; clientSecret: string } | null;
}) {
  if (!oauthConfigured()) {
    throw publicApiUnavailable(
      'OAuth is not configured in this environment (MCA_OAUTH_SIGNING_SECRET unset or shorter than 32 characters); API keys still work',
      'OAUTH_NOT_CONFIGURED'
    );
  }
  const grantType = String(input.grantType || '');
  if (grantType !== 'client_credentials') {
    throw publicApiBad('grant_type must be client_credentials', 'OAUTH_GRANT_UNSUPPORTED');
  }
  const clientId = String(input.basicAuth?.clientId || input.clientId || '').trim();
  const clientSecret = String(input.basicAuth?.clientSecret || input.clientSecret || '');
  if (!clientId || !clientSecret) {
    throw new PublicApiError('OAUTH_CLIENT_INVALID', 401, 'client_id and client_secret are required');
  }
  const candidates = await findOAuthClientsByClientIdServiceLookup(clientId);
  const client = candidates.find((c) => secretMatchesHash(clientSecret, c.clientSecretHash));
  if (!client) {
    throw new PublicApiError('OAUTH_CLIENT_INVALID', 401, 'Invalid client credentials');
  }
  assertCredentialUsable(client, 'OAuth client');
  let scopes = client.scopes ?? [];
  if (input.scope) {
    const requested = String(input.scope).split(/[\s,]+/).filter(Boolean);
    const beyond = requested.filter((s) => !scopes.includes(s));
    if (beyond.length) {
      throw publicApiForbidden(
        `Requested scope(s) not granted to this client: ${beyond.join(', ')}`,
        'OAUTH_SCOPE_DENIED'
      );
    }
    scopes = requested;
  }
  await assertApiPlan(client.organizationId);
  const { accessToken, expiresIn } = await issueOAuthToken({
    organizationId: client.organizationId,
    clientId: client.clientId,
    clientRowId: client.id!,
    scopes,
  });
  await updateOAuthClient(client.organizationId, client.id!, { lastUsedAt: new Date() })
    .catch(() => null);
  await auditApi(client.organizationId,
    { userId: client.createdByUserId, email: `oauth:${client.clientId}`, role: 'API_CLIENT' },
    { ip: null, userAgent: null },
    'oauth.token_issue', 'oauth_client', String(client.id), 'success', null,
    { scopes, expiresIn });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: expiresIn,
    scope: scopes.join(' '),
  };
}

// ---------------------------------------------------------------------------
// Webhook emit + delivery (durable queue, signed, UNKNOWN-safe)
// ---------------------------------------------------------------------------

export const WEBHOOK_MAX_ATTEMPTS = 5;

export function signWebhookPayload(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * Fan an event out to the org's active subscriptions: one delivery row
 * + one durable job per subscription. Idempotent per
 * (subscription, eventId). Never throws into the primary action —
 * pre-migration/unconfigured states return storeAvailable=false and
 * the caller can surface the count honestly.
 */
export async function emitWebhookEvent(params: {
  organizationId: number;
  eventType: WebhookEvent | string;
  data: Record<string, unknown>;
  /** Stable suffix so a retried primary action re-emits idempotently. */
  idempotencySuffix?: string;
}): Promise<{ queued: number; deliveries: number[]; storeAvailable: boolean }> {
  try {
    const subs = (await listWebhookSubscriptions(params.organizationId)).filter(
      (s) => s.isActive && !s.archivedAt && (s.events ?? []).includes(params.eventType)
    );
    if (subs.length === 0) return { queued: 0, deliveries: [], storeAvailable: true };
    const eventId = params.idempotencySuffix
      ? `evt_${params.eventType}_${params.idempotencySuffix}`
      : `evt_${randomUUID()}`;
    const deliveries: number[] = [];
    let queued = 0;
    for (const sub of subs) {
      const payload = {
        id: eventId,
        type: params.eventType,
        organizationId: params.organizationId,
        createdAt: new Date().toISOString(),
        data: params.data,
      };
      const delivery = await insertWebhookDeliveryIfAbsent({
        id: null, organizationId: params.organizationId,
        subscriptionId: sub.id!, eventType: params.eventType, eventId,
        payload, status: 'pending', attempts: 0,
        maxAttempts: WEBHOOK_MAX_ATTEMPTS, nextAttemptAt: new Date(),
        lastAttemptAt: null, responseStatus: null, lastError: null,
        jobId: null, deliveredAt: null,
        idempotencyKey: `webhook:${sub.id}:${eventId}`,
        createdAt: null, updatedAt: null,
      });
      if (!delivery) continue; // already emitted for this subscription
      deliveries.push(delivery.id!);
      const { job, duplicate } = await getJobStore().enqueue({
        organizationId: params.organizationId,
        jobType: 'webhook_delivery',
        idempotencyKey: `webhook-delivery:${delivery.id}`,
        payload: { deliveryId: delivery.id },
        maxAttempts: WEBHOOK_MAX_ATTEMPTS,
      });
      await updateWebhookDelivery(params.organizationId, delivery.id!, { jobId: job.id });
      if (!duplicate) queued += 1;
    }
    return { queued, deliveries, storeAvailable: true };
  } catch (err: any) {
    if (err instanceof PublicApiStoreUnavailableError) {
      return { queued: 0, deliveries: [], storeAvailable: false };
    }
    console.error('[webhooks] emit failed', params.eventType, err?.message || err);
    return { queued: 0, deliveries: [], storeAvailable: false };
  }
}

let webhookFetchOverride: typeof fetch | null = null;
export function __setWebhookFetchForTest(fn: typeof fetch | null) {
  webhookFetchOverride = fn;
}

function webhookTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MCA_WEBHOOK_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? Math.min(n, 60_000) : 15_000;
}

/**
 * Attempt one delivery. Returns on success; throws retryable errors
 * for 5xx/408/429/network (queue backoff), terminal errors for other
 * 4xx / missing config, and UnknownOutcomeError on timeout (the
 * receiver may have processed it — parked UNKNOWN, never blind-retry;
 * manual redelivery is the operator decision).
 */
export async function deliverWebhookDelivery(params: {
  organizationId: number;
  deliveryId: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{ delivered: boolean; status: string; responseStatus: number | null }> {
  const { organizationId, deliveryId } = params;
  const delivery = await getWebhookDelivery(organizationId, deliveryId);
  if (!delivery) {
    const err: any = new Error(`Webhook delivery ${deliveryId} not found in organisation ${organizationId}`);
    err.terminal = true;
    throw err;
  }
  if (delivery.status === 'delivered') {
    return { delivered: true, status: 'delivered', responseStatus: delivery.responseStatus };
  }
  const sub = await getWebhookSubscription(organizationId, delivery.subscriptionId);
  const attempts = delivery.attempts + 1;
  const fail = async (status: string, message: string, responseStatus: number | null = null) => {
    await updateWebhookDelivery(organizationId, deliveryId, {
      status: status as WebhookDelivery['status'], attempts,
      lastAttemptAt: new Date(), lastError: message.slice(0, 1000),
      responseStatus,
      nextAttemptAt: status === 'failed' ? new Date(Date.now() + 30_000) : null,
    });
    if (sub) {
      await updateWebhookSubscription(organizationId, sub.id!, {
        lastDeliveryAt: new Date(), lastDeliveryStatus: status,
      }).catch(() => null);
    }
  };

  if (!sub || sub.archivedAt || !sub.isActive) {
    await fail('dead_letter', 'Subscription is inactive or archived; delivery cancelled');
    const err: any = new Error('Webhook subscription inactive');
    err.terminal = true;
    throw err;
  }
  const secret = decryptSecret(sub.secretEncrypted, params.env);
  if (!secret) {
    await fail('dead_letter',
      'Signing secret cannot be decrypted (MCA_ENCRYPTION_MASTER_KEY unset or rotated); unsigned webhooks are never sent');
    const err: any = new Error('Webhook signing secret unavailable (encryption not configured)');
    err.terminal = true;
    throw err;
  }

  const body = JSON.stringify(delivery.payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const fetchFn = webhookFetchOverride ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(sub.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MCA-Event': delivery.eventType,
        'X-MCA-Event-Id': delivery.eventId,
        'X-MCA-Delivery-Id': String(delivery.id),
        'X-MCA-Timestamp': timestamp,
        'X-MCA-Signature': signWebhookPayload(secret, timestamp, body),
      },
      body,
      signal: AbortSignal.timeout(webhookTimeoutMs(params.env)),
    });
  } catch (err: any) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    if (timedOut) {
      await fail('unknown', `Delivery timed out; receiver outcome unknown (${err?.message || err})`);
      throw new UnknownOutcomeError(
        'Webhook delivery timed out; outcome unknown, parked for operator redelivery',
        delivery.eventId
      );
    }
    const exhausted = attempts >= delivery.maxAttempts;
    await fail(exhausted ? 'dead_letter' : 'failed', `Network error: ${err?.message || err}`);
    if (exhausted) {
      const term: any = new Error(`Webhook delivery exhausted ${delivery.maxAttempts} attempts`);
      term.terminal = true;
      throw term;
    }
    throw new Error(`Webhook delivery network error: ${err?.message || err}`);
  }

  if (response.status >= 200 && response.status < 300) {
    await updateWebhookDelivery(organizationId, deliveryId, {
      status: 'delivered', attempts, lastAttemptAt: new Date(),
      responseStatus: response.status, lastError: null,
      deliveredAt: new Date(), nextAttemptAt: null,
    });
    await updateWebhookSubscription(organizationId, sub.id!, {
      lastDeliveryAt: new Date(), lastDeliveryStatus: 'delivered',
    }).catch(() => null);
    return { delivered: true, status: 'delivered', responseStatus: response.status };
  }

  const retryable = response.status >= 500 || response.status === 408 || response.status === 429;
  const exhausted = attempts >= delivery.maxAttempts;
  await fail(
    retryable && !exhausted ? 'failed' : 'dead_letter',
    `Receiver responded HTTP ${response.status}`,
    response.status
  );
  if (!retryable || exhausted) {
    const term: any = new Error(
      `Webhook receiver responded HTTP ${response.status}${exhausted ? ' (attempts exhausted)' : ''}`
    );
    term.terminal = true;
    throw term;
  }
  throw new Error(`Webhook receiver responded HTTP ${response.status}; will retry`);
}

export async function webhookDeliveryJobHandler(job: OutboundJob) {
  const deliveryId = Number((job.payload as any)?.deliveryId);
  if (!Number.isInteger(deliveryId) || deliveryId <= 0) {
    const err: any = new Error('webhook_delivery job payload requires deliveryId');
    err.terminal = true;
    throw err;
  }
  const result = await deliverWebhookDelivery({
    organizationId: job.organizationId, deliveryId,
  });
  return { result: { ...result, deliveryId }, providerRef: null };
}

// ---------------------------------------------------------------------------
// Leads via public API (org-scoped, cross-org 404)
// ---------------------------------------------------------------------------

export function publicApiLead(row: any) {
  const isoOrNull = (v: any) => (v ? new Date(v).toISOString() : null);
  return {
    id: Number(row.id),
    leadId: row.leadId ?? null,
    businessName: row.businessName ?? null,
    contactName: row.contactName ?? null,
    phone: row.phone ?? null,
    phoneE164: row.phoneE164 ?? null,
    email: row.email ?? null,
    website: row.website ?? null,
    niche: row.niche ?? null,
    industry: row.industry ?? null,
    city: row.city ?? null,
    state: row.stateRegion ?? row.state ?? null,
    postalCode: row.postalCode ?? null,
    country: row.country ?? null,
    address: row.address ?? null,
    leadSource: row.leadSource ?? null,
    pipelineStage: row.leadStatus ?? null,
    leadScore: row.leadScore ?? null,
    estimatedValue: row.estimatedValue ?? null,
    estimatedRetainer: row.estimatedRetainer ?? null,
    isHotTarget: Boolean(row.isHotTarget),
    doNotContact: Boolean(row.doNotContact),
    assignedUserId: row.assignedUserId ?? null,
    assignedTo: row.assignedTo ?? null,
    createdAt: isoOrNull(row.createdAt),
    updatedAt: isoOrNull(row.updatedAt),
  };
}

const leadOrgId = (row: any) => Number(row?.organizationId ?? 1);

export async function apiListLeads(
  organizationId: number,
  query: { search?: string; status?: string; city?: string; niche?: string; limit?: number; offset?: number }
) {
  const limit = Math.min(Math.max(Number(query.limit ?? 100) || 100, 1), 500);
  const offset = Math.max(Number(query.offset ?? 0) || 0, 0);
  const params = {
    organizationId, search: query.search, status: query.status,
    city: query.city, niche: query.niche, limit, offset,
  };
  const [rows, total] = await Promise.all([getDbLeads(params), getDbLeadsCount(params)]);
  return { leads: rows.map(publicApiLead), total, limit, offset };
}

export async function apiGetLead(organizationId: number, id: string | number) {
  const row: any = await getDbLeadById(id);
  if (!row || row.deletedAt || leadOrgId(row) !== organizationId) {
    throw publicApiNotFound('Lead');
  }
  return { lead: publicApiLead(row) };
}

const LEAD_WRITE_FIELDS: Record<string, string> = {
  businessName: 'business_name', contactName: 'contact_name',
  phone: 'phone', email: 'email', website: 'website', niche: 'niche',
  industry: 'industry', city: 'city', state: 'state',
  postalCode: 'postal_code', address: 'address',
  leadSource: 'lead_source', pipelineStage: 'pipeline_stage',
  leadScore: 'lead_score', estimatedRetainer: 'estimated_retainer',
  isHotTarget: 'is_hot_target',
};

function leadWritePayload(input: any, { requireBusinessName }: { requireBusinessName: boolean }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw publicApiBad('Lead body must be a JSON object');
  }
  const payload: Record<string, unknown> = {};
  for (const [apiField, dbField] of Object.entries(LEAD_WRITE_FIELDS)) {
    if (input[apiField] !== undefined) payload[dbField] = input[apiField];
  }
  if (requireBusinessName && !String(payload.business_name || '').trim()) {
    throw publicApiBad('businessName is required');
  }
  if (payload.email !== undefined && payload.email !== null && payload.email !== '' &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(payload.email))) {
    throw publicApiBad('email must be a valid email address');
  }
  if (Object.keys(payload).length === 0) {
    throw publicApiBad(`No writable lead fields supplied. Writable: ${Object.keys(LEAD_WRITE_FIELDS).join(', ')}`);
  }
  return payload;
}

export async function apiCreateLead(
  actor: ApiActor, ctx: LeadManagementCtx, input: any
) {
  const payload = leadWritePayload(input, { requireBusinessName: true });
  const created: any = await createDbLead(payload, undefined, {
    organizationId: actor.organizationId,
  });
  if (created?._duplicate) {
    throw new PublicApiError(
      'LEAD_DUPLICATE', 409,
      `A lead in this organisation already matches (${created.matchReason || 'duplicate'})`,
      { classification: created.classification, existingLeadId: created.existingLead?.id ?? null }
    );
  }
  if (created?._dbSource === 'failed') {
    throw new PublicApiError('LEAD_CREATE_FAILED', 500, 'Lead could not be created');
  }
  const lead = publicApiLead(created);
  await auditApiMutation(actor, ctx, 'api.lead.create', 'lead', String(lead.id),
    { businessName: lead.businessName });
  const webhooks = await emitWebhookEvent({
    organizationId: actor.organizationId, eventType: 'lead.created',
    data: { lead }, idempotencySuffix: `lead-${lead.id}`,
  });
  return { lead, webhooksQueued: webhooks.queued };
}

export async function apiUpdateLead(
  actor: ApiActor, ctx: LeadManagementCtx, id: string | number, input: any
) {
  const existing: any = await getDbLeadById(id);
  if (!existing || existing.deletedAt || leadOrgId(existing) !== actor.organizationId) {
    throw publicApiNotFound('Lead');
  }
  const payload = leadWritePayload(input, { requireBusinessName: false });
  let updated: any;
  try {
    updated = await updateDbLead(existing.id, payload);
  } catch (err: any) {
    if (err instanceof LeadDuplicateConflictError) {
      throw new PublicApiError('LEAD_DUPLICATE', 409, err.message, {
        classification: (err as any).classification ?? null,
      });
    }
    throw err;
  }
  if (!updated) throw publicApiNotFound('Lead');
  const lead = publicApiLead(updated);
  await auditApiMutation(actor, ctx, 'api.lead.update', 'lead', String(lead.id),
    { fields: Object.keys(payload) });
  const webhooks = await emitWebhookEvent({
    organizationId: actor.organizationId, eventType: 'lead.updated',
    data: { lead, changedFields: Object.keys(payload) },
  });
  return { lead, webhooksQueued: webhooks.queued };
}
