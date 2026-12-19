/**
 * Public API / OAuth / webhook subscriptions / connector framework
 * repositories (Sprint 6 batch B, MCA-049/050).
 *
 * Same pattern as costAttributionRepository / callingRepository: every
 * query is organisation-scoped (organization_id in every WHERE /
 * INSERT); migration 0014 (Batch D) adds FORCE RLS as the backstop.
 * In-memory mirrors keep tests/dev (no DB) on identical semantics.
 * Pre-migration (0014 not applied) DB access fails with a coded 503 —
 * never fabricated state. API-key / OAuth-client auth lookups are the
 * only service-context reads (named *ServiceLookup, mirroring
 * findSophiaAgentsByKeyServiceLookup): the credential itself resolves
 * the org, and every subsequent query is re-scoped to that org. When
 * the store is unavailable those lookups throw, so authentication
 * fails closed pre-migration.
 *
 * Secrets: API keys and OAuth client secrets are stored ONLY as
 * SHA-256 hashes (key_hash / client_secret_hash) plus a non-secret
 * prefix for identification. Webhook signing secrets and connector
 * secrets (Google refresh token, inbound-webhook secret) must be
 * recoverable to sign/verify, so they are stored ONLY as
 * AES-256-GCM ciphertext (secret_encrypted, see
 * src/server/publicApiCrypto.ts) under the env master key; creation
 * fails closed when that key is not configured. Plaintext secrets are
 * returned exactly once at creation and never logged or re-read.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import { isMissingTableOrColumnError } from './sprint2Repository.js';

export class PublicApiStoreUnavailableError extends Error {
  code = 'PUBLIC_API_STORE_UNAVAILABLE';
  httpStatus = 503;
  constructor(
    message = 'Public API / integrations storage is not available yet (database migration 0014 not applied)'
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface ApiKey {
  id: number | null;
  organizationId: number;
  name: string;
  /** Non-secret identifier shown in UI/logs, e.g. "mca_live_ab12cd34". */
  keyPrefix: string;
  /** SHA-256 hex of the full key. The plaintext is shown once, never stored. */
  keyHash: string;
  scopes: string[];
  rateLimitPerMinute: number;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  lastUsedIp: string | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface OAuthClient {
  id: number | null;
  organizationId: number;
  name: string;
  /** Public client identifier, e.g. "mca_client_ab12...". Globally unique. */
  clientId: string;
  /** SHA-256 hex of the client secret. Shown once, never stored plain. */
  clientSecretHash: string;
  scopes: string[];
  rateLimitPerMinute: number;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface WebhookSubscription {
  id: number | null;
  organizationId: number;
  name: string;
  url: string;
  events: string[];
  /** AES-256-GCM ciphertext of the HMAC signing secret (never plain). */
  secretEncrypted: string;
  /** Non-secret prefix of the signing secret for identification. */
  secretPrefix: string;
  isActive: boolean;
  lastDeliveryAt: Date | null;
  lastDeliveryStatus: string | null;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type WebhookDeliveryStatus =
  | 'pending' | 'delivered' | 'failed' | 'dead_letter' | 'unknown';

export interface WebhookDelivery {
  id: number | null;
  organizationId: number;
  subscriptionId: number;
  eventType: string;
  /** Stable event id sent as X-MCA-Event-Id; receivers dedupe on it. */
  eventId: string;
  payload: Record<string, unknown>;
  status: WebhookDeliveryStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  responseStatus: number | null;
  lastError: string | null;
  /** Durable queue job id (outbound_jobs.id) driving delivery, if queued. */
  jobId: number | null;
  deliveredAt: Date | null;
  /** Unique per (org, subscription, event) — enqueue is idempotent. */
  idempotencyKey: string;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type ConnectorType =
  | 'google_calendar' | 'generic_crm' | 'hubspot' | 'salesforce'
  | 'gohighlevel' | 'zapier';

export interface ConnectorConfig {
  id: number | null;
  organizationId: number;
  connectorType: ConnectorType | string;
  name: string;
  /** not_configured | configured | error | disabled — honest, never faked. */
  status: string;
  /** Non-secret config only: calendarId, fieldMapping, outboundUrl, ... */
  config: Record<string, unknown>;
  /** AES-256-GCM ciphertext of the connector secret (refresh token /
   *  inbound signing secret); NULL when none stored. Never plain. */
  secretEncrypted: string | null;
  secretPrefix: string | null;
  lastSyncAt: Date | null;
  lastSyncStatus: string | null;
  lastError: string | null;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface ConnectorSyncLog {
  id: number | null;
  organizationId: number;
  connectorConfigId: number | null;
  connectorType: string;
  direction: 'outbound' | 'inbound' | string;
  entityType: string; // lead | meeting | calendar_event | csv_import | ...
  entityId: string | null;
  action: string; // create | update | sync | import | export | conflict | ...
  /** success | failed | conflict | skipped_unconfigured | queued */
  status: string;
  /** Recorded last-write-wins conflict detail; NULL when no conflict. */
  conflict: Record<string, unknown> | null;
  detail: Record<string, unknown> | null;
  error: string | null;
  jobId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface CalendarEvent {
  id: number | null;
  organizationId: number;
  connectorConfigId: number | null;
  leadId: number | null;
  /** e.g. 'appointment_booked_disposition' | 'api' | 'manual' */
  sourceType: string;
  /** Source record id; unique per (org, source_type, source_id). */
  sourceId: string;
  title: string;
  description: string | null;
  startsAt: Date;
  endsAt: Date;
  timezone: string | null;
  attendees: Array<{ email?: string; name?: string }>;
  /** Provider event id once synced; NULL until a real sync succeeds. */
  externalEventId: string | null;
  externalCalendarId: string | null;
  /** pending_sync | synced | sync_failed | not_configured | cancelled */
  status: string;
  lastSyncedAt: Date | null;
  syncError: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Generic spec-driven store (mirrors costAttributionRepository, plus
// service-context lookups with organizationId=null like callingRepository)
// ---------------------------------------------------------------------------

interface TableSpec {
  table: string;
  columns: Record<string, string>;
  jsonFields: Set<string>;
  dateFields: Set<string>;
  boolFields: Set<string>;
  numericFields: Set<string>;
}

const snake = (field: string) =>
  field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

function spec(
  table: string,
  fields: string[],
  opts: { json?: string[]; dates?: string[]; bools?: string[]; numeric?: string[] } = {}
): TableSpec {
  const columns: Record<string, string> = {
    id: 'id',
    organizationId: 'organization_id',
  };
  for (const f of fields) columns[f] = snake(f);
  columns.createdAt = 'created_at';
  columns.updatedAt = 'updated_at';
  return {
    table,
    columns,
    jsonFields: new Set(opts.json ?? []),
    dateFields: new Set(['createdAt', 'updatedAt', ...(opts.dates ?? [])]),
    boolFields: new Set(opts.bools ?? []),
    numericFields: new Set(opts.numeric ?? []),
  };
}

const SPECS = {
  apiKeys: spec('api_keys',
    ['name', 'keyPrefix', 'keyHash', 'scopes', 'rateLimitPerMinute',
     'expiresAt', 'revokedAt', 'lastUsedAt', 'lastUsedIp', 'createdByUserId'],
    { json: ['scopes'], dates: ['expiresAt', 'revokedAt', 'lastUsedAt'] }),
  oauthClients: spec('oauth_clients',
    ['name', 'clientId', 'clientSecretHash', 'scopes', 'rateLimitPerMinute',
     'expiresAt', 'revokedAt', 'lastUsedAt', 'createdByUserId'],
    { json: ['scopes'], dates: ['expiresAt', 'revokedAt', 'lastUsedAt'] }),
  webhookSubscriptions: spec('webhook_subscriptions',
    ['name', 'url', 'events', 'secretEncrypted', 'secretPrefix', 'isActive',
     'lastDeliveryAt', 'lastDeliveryStatus', 'createdByUserId', 'archivedAt'],
    { json: ['events'], dates: ['lastDeliveryAt', 'archivedAt'], bools: ['isActive'] }),
  webhookDeliveries: spec('webhook_deliveries',
    ['subscriptionId', 'eventType', 'eventId', 'payload', 'status', 'attempts',
     'maxAttempts', 'nextAttemptAt', 'lastAttemptAt', 'responseStatus',
     'lastError', 'jobId', 'deliveredAt', 'idempotencyKey'],
    { json: ['payload'], dates: ['nextAttemptAt', 'lastAttemptAt', 'deliveredAt'] }),
  connectorConfigs: spec('connector_configs',
    ['connectorType', 'name', 'status', 'config', 'secretEncrypted',
     'secretPrefix', 'lastSyncAt', 'lastSyncStatus', 'lastError',
     'createdByUserId', 'archivedAt'],
    { json: ['config'], dates: ['lastSyncAt', 'archivedAt'] }),
  connectorSyncLogs: spec('connector_sync_logs',
    ['connectorConfigId', 'connectorType', 'direction', 'entityType',
     'entityId', 'action', 'status', 'conflict', 'detail', 'error', 'jobId'],
    { json: ['conflict', 'detail'] }),
  calendarEvents: spec('calendar_events',
    ['connectorConfigId', 'leadId', 'sourceType', 'sourceId', 'title',
     'description', 'startsAt', 'endsAt', 'timezone', 'attendees',
     'externalEventId', 'externalCalendarId', 'status', 'lastSyncedAt',
     'syncError'],
    { json: ['attendees'], dates: ['startsAt', 'endsAt', 'lastSyncedAt'] }),
} as const;

type TableName = keyof typeof SPECS;

const memory: Record<TableName, any[]> = {
  apiKeys: [], oauthClients: [], webhookSubscriptions: [],
  webhookDeliveries: [], connectorConfigs: [], connectorSyncLogs: [],
  calendarEvents: [],
};
const memorySeq: Record<TableName, number> = {
  apiKeys: 1, oauthClients: 1, webhookSubscriptions: 1,
  webhookDeliveries: 1, connectorConfigs: 1, connectorSyncLogs: 1,
  calendarEvents: 1,
};

export function __resetMemoryPublicApiForTest() {
  for (const table of Object.keys(memory) as TableName[]) {
    memory[table] = [];
    memorySeq[table] = 1;
  }
}

function rethrow(err: any): never {
  if (isMissingTableOrColumnError(err)) {
    throw new PublicApiStoreUnavailableError();
  }
  throw err;
}

function mapRow(table: TableName, row: any): any {
  const s = SPECS[table];
  const out: any = {};
  for (const [field, column] of Object.entries(s.columns)) {
    let v = row[column];
    if (v === undefined) v = null;
    if (s.dateFields.has(field)) v = v ? new Date(v) : null;
    else if (field === 'id' || field === 'organizationId') v = v == null ? null : Number(v);
    else if (s.numericFields.has(field)) v = v == null ? null : Number(v);
    else if (s.boolFields.has(field)) v = Boolean(v);
    else if (typeof v === 'string' && /^-?\d+$/.test(v) && column.endsWith('_id')) v = Number(v);
    out[field] = v;
  }
  return out;
}

function param(table: TableName, field: string, value: unknown) {
  const s = SPECS[table];
  if (value === undefined) value = null;
  if (s.jsonFields.has(field)) {
    return value === null ? sql`NULL` : sql`${JSON.stringify(value)}::jsonb`;
  }
  return sql`${value as any}`;
}

function clone<T>(v: T): T {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}
function memoryClone(row: any): any {
  const out: any = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? new Date(v) : clone(v);
  }
  return out;
}

/** organizationId=null is service-context only (auth lookups). */
async function listRows<T>(
  table: TableName,
  organizationId: number | null,
  where: Record<string, unknown> = {}
): Promise<T[]> {
  const s = SPECS[table];
  if (isDbConfigured && db) {
    try {
      const clauses: any[] = [];
      if (organizationId != null) {
        clauses.push(sql`"organization_id" = ${organizationId}`);
      }
      for (const [field, value] of Object.entries(where)) {
        clauses.push(sql`${sql.raw(`"${s.columns[field]}"`)} = ${param(table, field, value)}`);
      }
      const whereSql = clauses.length
        ? sql` WHERE ${sql.join(clauses, sql` AND `)}`
        : sql``;
      const res: any = await db.execute(
        sql`SELECT * FROM ${sql.raw(`"${s.table}"`)}${whereSql} ORDER BY "id" ASC`
      );
      return (res.rows || res).map((r: any) => mapRow(table, r));
    } catch (err: any) {
      rethrow(err);
    }
  }
  return memory[table]
    .filter(
      (r) =>
        (organizationId == null || r.organizationId === organizationId) &&
        Object.entries(where).every(([f, v]) => r[f] === v)
    )
    .sort((a, b) => a.id - b.id)
    .map(memoryClone);
}

async function getRow<T>(table: TableName, organizationId: number, id: number): Promise<T | null> {
  const rows = await listRows<T>(table, organizationId, { id });
  return rows[0] ?? null;
}

async function insertRow<T extends { id: number | null; organizationId: number }>(
  table: TableName,
  record: T,
  opts: { conflictFields?: string[]; conflictMode?: 'nothing' | 'update' } = {}
): Promise<T | null> {
  const s = SPECS[table];
  const now = new Date();
  const normalized: any = { ...record, createdAt: (record as any).createdAt ?? now, updatedAt: now };
  const fields = Object.keys(s.columns).filter(
    (f) => f !== 'id' && normalized[f] !== undefined
  );

  if (isDbConfigured && db) {
    try {
      const cols = fields.map((f) => sql.raw(`"${s.columns[f]}"`));
      const vals = fields.map((f) => param(table, f, normalized[f]));
      let conflict = sql``;
      if (opts.conflictFields?.length) {
        const target = opts.conflictFields.map((f) => sql.raw(`"${s.columns[f]}"`));
        if (opts.conflictMode === 'update') {
          const sets = fields
            .filter((f) => !opts.conflictFields!.includes(f) && f !== 'createdAt')
            .map((f) => sql`${sql.raw(`"${s.columns[f]}"`)} = EXCLUDED.${sql.raw(`"${s.columns[f]}"`)}`);
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO UPDATE SET ${sql.join(sets, sql`, `)}`;
        } else {
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO NOTHING`;
        }
      }
      const res: any = await db.execute(
        sql`INSERT INTO ${sql.raw(`"${s.table}"`)} (${sql.join(cols, sql`, `)})
            VALUES (${sql.join(vals, sql`, `)})${conflict} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }

  if (opts.conflictFields?.length) {
    const existing = memory[table].find((r) =>
      opts.conflictFields!.every((f) => r[f] === normalized[f])
    );
    if (existing) {
      if (opts.conflictMode !== 'update') return null;
      for (const f of fields) {
        if (!opts.conflictFields.includes(f) && f !== 'createdAt') {
          existing[f] = normalized[f] instanceof Date ? new Date(normalized[f]) : clone(normalized[f]);
        }
      }
      return memoryClone(existing);
    }
  }
  const saved = { ...normalized, id: normalized.id ?? memorySeq[table]++ };
  memory[table].push(saved);
  return memoryClone(saved);
}

async function updateRow<T>(
  table: TableName,
  organizationId: number,
  id: number,
  patch: Record<string, unknown>
): Promise<T | null> {
  const s = SPECS[table];
  const fields = Object.keys(patch).filter(
    (f) => f !== 'id' && f !== 'organizationId' && s.columns[f]
  );
  if (isDbConfigured && db) {
    try {
      const sets = fields.map(
        (f) => sql`${sql.raw(`"${s.columns[f]}"`)} = ${param(table, f, patch[f])}`
      );
      sets.push(sql`"updated_at" = now()`);
      const res: any = await db.execute(
        sql`UPDATE ${sql.raw(`"${s.table}"`)} SET ${sql.join(sets, sql`, `)}
            WHERE "id" = ${id} AND "organization_id" = ${organizationId} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }
  const row = memory[table].find((r) => r.id === id && r.organizationId === organizationId);
  if (!row) return null;
  for (const f of fields) {
    row[f] = patch[f] instanceof Date ? new Date(patch[f] as Date) : clone(patch[f]);
  }
  row.updatedAt = new Date();
  return memoryClone(row);
}

// ---------------------------------------------------------------------------
// Typed accessors (all org-scoped unless named *ServiceLookup)
// ---------------------------------------------------------------------------

export const listApiKeys = (org: number) => listRows<ApiKey>('apiKeys', org);
export const getApiKey = (org: number, id: number) => getRow<ApiKey>('apiKeys', org, id);
export const insertApiKey = (r: ApiKey) => insertRow('apiKeys', r);
export const updateApiKey = (org: number, id: number, patch: Partial<ApiKey>) =>
  updateRow<ApiKey>('apiKeys', org, id, patch as any);
/** Service-context only: API-key auth resolves the org from the key. */
export const findApiKeysByPrefixServiceLookup = (keyPrefix: string) =>
  listRows<ApiKey>('apiKeys', null, { keyPrefix });

export const listOAuthClients = (org: number) => listRows<OAuthClient>('oauthClients', org);
export const getOAuthClient = (org: number, id: number) =>
  getRow<OAuthClient>('oauthClients', org, id);
export const insertOAuthClient = (r: OAuthClient) =>
  insertRow('oauthClients', r, { conflictFields: ['clientId'], conflictMode: 'nothing' });
export const updateOAuthClient = (org: number, id: number, patch: Partial<OAuthClient>) =>
  updateRow<OAuthClient>('oauthClients', org, id, patch as any);
/** Service-context only: OAuth token endpoint resolves the org. */
export const findOAuthClientsByClientIdServiceLookup = (clientId: string) =>
  listRows<OAuthClient>('oauthClients', null, { clientId });

export const listWebhookSubscriptions = (org: number) =>
  listRows<WebhookSubscription>('webhookSubscriptions', org);
export const getWebhookSubscription = (org: number, id: number) =>
  getRow<WebhookSubscription>('webhookSubscriptions', org, id);
export const insertWebhookSubscription = (r: WebhookSubscription) =>
  insertRow('webhookSubscriptions', r);
export const updateWebhookSubscription = (
  org: number, id: number, patch: Partial<WebhookSubscription>
) => updateRow<WebhookSubscription>('webhookSubscriptions', org, id, patch as any);

export const listWebhookDeliveries = (org: number) =>
  listRows<WebhookDelivery>('webhookDeliveries', org);
export const getWebhookDelivery = (org: number, id: number) =>
  getRow<WebhookDelivery>('webhookDeliveries', org, id);
/** Idempotent per (org, idempotency_key): re-emitting an event never duplicates. */
export const insertWebhookDeliveryIfAbsent = (r: WebhookDelivery) =>
  insertRow('webhookDeliveries', r, {
    conflictFields: ['organizationId', 'idempotencyKey'],
    conflictMode: 'nothing',
  });
export const updateWebhookDelivery = (
  org: number, id: number, patch: Partial<WebhookDelivery>
) => updateRow<WebhookDelivery>('webhookDeliveries', org, id, patch as any);

export const listConnectorConfigs = (org: number) =>
  listRows<ConnectorConfig>('connectorConfigs', org);
export const getConnectorConfig = (org: number, id: number) =>
  getRow<ConnectorConfig>('connectorConfigs', org, id);
export const insertConnectorConfig = (r: ConnectorConfig) =>
  insertRow('connectorConfigs', r);
export const updateConnectorConfig = (
  org: number, id: number, patch: Partial<ConnectorConfig>
) => updateRow<ConnectorConfig>('connectorConfigs', org, id, patch as any);

export const listConnectorSyncLogs = (org: number) =>
  listRows<ConnectorSyncLog>('connectorSyncLogs', org);
export const insertConnectorSyncLog = (r: ConnectorSyncLog) =>
  insertRow('connectorSyncLogs', r);

export const listCalendarEvents = (org: number) =>
  listRows<CalendarEvent>('calendarEvents', org);
export const getCalendarEvent = (org: number, id: number) =>
  getRow<CalendarEvent>('calendarEvents', org, id);
/** Idempotent per (org, source_type, source_id): a meeting books once. */
export const insertCalendarEventIfAbsent = (r: CalendarEvent) =>
  insertRow('calendarEvents', r, {
    conflictFields: ['organizationId', 'sourceType', 'sourceId'],
    conflictMode: 'nothing',
  });
export const updateCalendarEvent = (
  org: number, id: number, patch: Partial<CalendarEvent>
) => updateRow<CalendarEvent>('calendarEvents', org, id, patch as any);
