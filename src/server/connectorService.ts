/**
 * Calendar + CRM connectors (Sprint 6 batch B, MCA-050).
 *
 * Connector framework: per-org connector configs with honest status
 * (not_configured / configured / error / disabled), sync logs for
 * every attempt (failures visible, never silent), and last-write-wins
 * conflict handling with the conflict recorded in the sync log.
 *
 * Google Calendar: env-configured OAuth client
 * (GOOGLE_CALENDAR_CLIENT_ID / GOOGLE_CALENDAR_CLIENT_SECRET /
 * GOOGLE_CALENDAR_REDIRECT_URI) + per-org refresh token stored only
 * as AES-256-GCM ciphertext under MCA_ENCRYPTION_MASTER_KEY. Without
 * env or encryption it is honestly not-configured and syncs record
 * skipped_unconfigured. The adapter uses Google's documented Calendar
 * API v3 shape:
 *   POST https://oauth2.googleapis.com/token
 *        (grant_type=refresh_token) -> { access_token }
 *   POST https://www.googleapis.com/calendar/v3/calendars/{calendarId}/events
 *        { summary, description, start:{dateTime,timeZone},
 *          end:{dateTime,timeZone}, attendees:[{email}] } -> { id }
 *   GET  https://www.googleapis.com/calendar/v3/calendars/{calendarId}/events
 *        ?timeMin&timeMax&singleEvents=true -> { items: [...] }
 * No credentials are invented; tests mock fetch.
 *
 * Generic CRM sync: outbound signed webhook + CSV export/import with
 * field-mapping config, inbound webhook with HMAC signature
 * verification (fail closed). HubSpot / Salesforce / GoHighLevel /
 * Zapier have NO invented provider integration: they are documented
 * extension points labelled not-configured (use generic webhook/CSV
 * or Zapier-style webhook subscriptions until a real adapter exists).
 *
 * Meeting booked: appointment_booked dispositions (power dialer +
 * Sophia sync) enqueue a connector_sync job via onMeetingBooked();
 * the calendar event row is created idempotently and the sync result
 * (synced / not_configured / failed) is recorded, never silent.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { getAuditStore } from '../db/sprint2Repository.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import {
  PublicApiStoreUnavailableError,
  getCalendarEvent,
  getConnectorConfig,
  insertCalendarEventIfAbsent,
  insertConnectorConfig,
  insertConnectorSyncLog,
  listCalendarEvents,
  listConnectorConfigs,
  listConnectorSyncLogs,
  updateCalendarEvent,
  updateConnectorConfig,
  type CalendarEvent,
  type ConnectorConfig,
  type ConnectorSyncLog,
} from '../db/publicApiRepository.js';
import { createDbLead, getDbLeadById, getDbLeads, updateDbLead } from '../db/repository.js';
import { recordAudit } from './auditLog.js';
import { UnknownOutcomeError, type OutboundJob } from './jobQueue.js';
import type { LeadManagementCtx } from './leadManagementService.js';
import {
  PublicApiError,
  decryptSecret,
  encryptSecret,
  generateSigningSecret,
  publicApiBad,
  publicApiNotFound,
  publicApiUnavailable,
  requireEncryption,
} from './publicApiCrypto.js';
import {
  emitWebhookEvent,
  publicApiLead,
  validatePublicHttpsUrl,
  type ManagementActor,
} from './publicApiService.js';

export const CONNECTOR_TYPES = [
  'google_calendar', 'generic_crm', 'hubspot', 'salesforce', 'gohighlevel', 'zapier',
] as const;

/** Provider connectors with no real adapter yet — extension points only. */
export const EXTENSION_POINT_CONNECTORS: Record<string, string> = {
  hubspot: 'No HubSpot adapter is built. Use the generic CRM webhook/CSV connector or webhook subscriptions; a HubSpot adapter is a documented extension point.',
  salesforce: 'No Salesforce adapter is built. Use the generic CRM webhook/CSV connector or webhook subscriptions; a Salesforce adapter is a documented extension point.',
  gohighlevel: 'No GoHighLevel adapter is built. Use the generic CRM webhook/CSV connector or webhook subscriptions; a GoHighLevel adapter is a documented extension point.',
  zapier: 'No Zapier app is published. Zapier can consume MCA webhook subscriptions (Catch Hook) and call the public API with an API key today.',
};

const iso = (d: Date | null) => d?.toISOString() ?? null;

export function googleCalendarEnvConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    String(env.GOOGLE_CALENDAR_CLIENT_ID || '').trim() &&
    String(env.GOOGLE_CALENDAR_CLIENT_SECRET || '').trim() &&
    String(env.GOOGLE_CALENDAR_REDIRECT_URI || '').trim()
  );
}

export function publicConnectorConfig(c: ConnectorConfig) {
  return {
    id: c.id, connectorType: c.connectorType, name: c.name, status: c.status,
    config: c.config ?? {}, secretPrefix: c.secretPrefix,
    hasSecret: Boolean(c.secretEncrypted),
    lastSyncAt: iso(c.lastSyncAt), lastSyncStatus: c.lastSyncStatus,
    lastError: c.lastError, createdByUserId: c.createdByUserId,
    archivedAt: iso(c.archivedAt), createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt),
  };
}

export function publicSyncLog(l: ConnectorSyncLog) {
  return {
    id: l.id, connectorConfigId: l.connectorConfigId, connectorType: l.connectorType,
    direction: l.direction, entityType: l.entityType, entityId: l.entityId,
    action: l.action, status: l.status, conflict: l.conflict, detail: l.detail,
    error: l.error, jobId: l.jobId, createdAt: iso(l.createdAt),
  };
}

export function publicCalendarEvent(e: CalendarEvent) {
  return {
    id: e.id, connectorConfigId: e.connectorConfigId, leadId: e.leadId,
    sourceType: e.sourceType, sourceId: e.sourceId, title: e.title,
    description: e.description, startsAt: iso(e.startsAt), endsAt: iso(e.endsAt),
    timezone: e.timezone, attendees: e.attendees ?? [],
    externalEventId: e.externalEventId, externalCalendarId: e.externalCalendarId,
    status: e.status, lastSyncedAt: iso(e.lastSyncedAt), syncError: e.syncError,
    createdAt: iso(e.createdAt), updatedAt: iso(e.updatedAt),
  };
}

async function auditConnector(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx,
  action: string, resourceId: string, newData?: unknown
) {
  await recordAudit(getAuditStore(), {
    organizationId, userId: actor.userId, actorEmail: actor.email, actorRole: actor.role,
    ip: ctx.ip ?? null, userAgent: ctx.userAgent ?? null,
    action, resourceType: 'connector_config', resourceId, outcome: 'success', newData,
  });
}

async function syncLog(params: {
  organizationId: number;
  connectorConfigId?: number | null;
  connectorType: string;
  direction: string;
  entityType: string;
  entityId?: string | null;
  action: string;
  status: string;
  conflict?: Record<string, unknown> | null;
  detail?: Record<string, unknown> | null;
  error?: string | null;
  jobId?: number | null;
}) {
  try {
    return await insertConnectorSyncLog({
      id: null, organizationId: params.organizationId,
      connectorConfigId: params.connectorConfigId ?? null,
      connectorType: params.connectorType, direction: params.direction,
      entityType: params.entityType, entityId: params.entityId ?? null,
      action: params.action, status: params.status,
      conflict: params.conflict ?? null, detail: params.detail ?? null,
      error: params.error ?? null, jobId: params.jobId ?? null,
      createdAt: null, updatedAt: null,
    });
  } catch (err: any) {
    if (err instanceof PublicApiStoreUnavailableError) return null;
    console.error('[connectors] sync log failed', err?.message || err);
    return null;
  }
}

/** Honest status for a connector type in this environment/org. */
export function connectorStatusFor(
  connectorType: string,
  config: ConnectorConfig | null,
  env: NodeJS.ProcessEnv = process.env
): { status: string; reason: string } {
  if (connectorType in EXTENSION_POINT_CONNECTORS) {
    return { status: 'not_configured', reason: EXTENSION_POINT_CONNECTORS[connectorType] };
  }
  if (config?.archivedAt) return { status: 'disabled', reason: 'Connector config archived' };
  if (connectorType === 'google_calendar') {
    if (!googleCalendarEnvConfigured(env)) {
      return {
        status: 'not_configured',
        reason: 'Google Calendar OAuth client env is not configured (GOOGLE_CALENDAR_CLIENT_ID / GOOGLE_CALENDAR_CLIENT_SECRET / GOOGLE_CALENDAR_REDIRECT_URI)',
      };
    }
    if (!config?.secretEncrypted) {
      return { status: 'not_configured', reason: 'No per-org Google refresh token stored yet' };
    }
    return { status: config.status === 'error' ? 'error' : 'configured', reason: 'Google Calendar connected' };
  }
  if (connectorType === 'generic_crm') {
    if (!config) return { status: 'not_configured', reason: 'Generic CRM connector not set up for this organisation' };
    const hasOutbound = Boolean((config.config as any)?.outboundUrl);
    const hasInbound = Boolean(config.secretEncrypted);
    if (!hasOutbound && !hasInbound) {
      return { status: 'not_configured', reason: 'Set an outbound webhook URL and/or inbound signing secret' };
    }
    return { status: config.status === 'error' ? 'error' : 'configured', reason: 'Generic CRM webhook/CSV configured' };
  }
  return { status: 'not_configured', reason: 'Unknown connector type' };
}

export async function connectorsOverview(organizationId: number) {
  let configs: ConnectorConfig[] = [];
  let logs: ConnectorSyncLog[] = [];
  let events: CalendarEvent[] = [];
  let storeAvailable = true;
  try {
    [configs, logs, events] = await Promise.all([
      listConnectorConfigs(organizationId),
      listConnectorSyncLogs(organizationId),
      listCalendarEvents(organizationId),
    ]);
  } catch (err: any) {
    if (err instanceof PublicApiStoreUnavailableError) storeAvailable = false;
    else throw err;
  }
  const active = configs.filter((c) => !c.archivedAt);
  return {
    storeAvailable,
    googleCalendarEnvConfigured: googleCalendarEnvConfigured(),
    connectors: CONNECTOR_TYPES.map((type) => {
      const config = active.find((c) => c.connectorType === type) ?? null;
      const { status, reason } = connectorStatusFor(type, config);
      return {
        connectorType: type,
        status,
        reason,
        extensionPoint: type in EXTENSION_POINT_CONNECTORS,
        config: config ? publicConnectorConfig(config) : null,
      };
    }),
    syncLogs: [...logs].sort((a, b) => (b.id ?? 0) - (a.id ?? 0)).slice(0, 100).map(publicSyncLog),
    calendarEvents: [...events].sort((a, b) => (b.id ?? 0) - (a.id ?? 0)).slice(0, 100).map(publicCalendarEvent),
    note: storeAvailable
      ? 'Connector secrets are stored encrypted at rest and shown once. Unconfigured connectors never fake a sync.'
      : 'Connector storage is not available yet (migration 0014 not applied).',
  };
}

// ---------------------------------------------------------------------------
// Connector config upsert (one active config per type per org)
// ---------------------------------------------------------------------------

const FIELD_MAPPING_TARGETS = [
  'businessName', 'contactName', 'phone', 'email', 'website', 'niche',
  'industry', 'city', 'state', 'postalCode', 'address', 'leadSource',
  'pipelineStage', 'leadScore', 'estimatedRetainer',
];

export function validateFieldMapping(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw publicApiBad('fieldMapping must be an object of externalField -> MCA lead field');
  }
  const mapping: Record<string, string> = {};
  for (const [external, target] of Object.entries(raw as Record<string, unknown>)) {
    const t = String(target).trim();
    if (!FIELD_MAPPING_TARGETS.includes(t)) {
      throw publicApiBad(
        `fieldMapping target "${t}" is not a writable lead field. Valid: ${FIELD_MAPPING_TARGETS.join(', ')}`
      );
    }
    mapping[String(external).trim().slice(0, 120)] = t;
  }
  return mapping;
}

export async function upsertConnectorConfig(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx,
  connectorType: string, input: any
) {
  if (!(CONNECTOR_TYPES as readonly string[]).includes(connectorType)) {
    throw publicApiBad(`connectorType must be one of: ${CONNECTOR_TYPES.join(', ')}`);
  }
  if (connectorType in EXTENSION_POINT_CONNECTORS) {
    // Honest refusal: no invented provider integration.
    throw new PublicApiError(
      'CONNECTOR_NOT_AVAILABLE', 501,
      EXTENSION_POINT_CONNECTORS[connectorType]
    );
  }
  const existing = (await listConnectorConfigs(organizationId))
    .find((c) => c.connectorType === connectorType && !c.archivedAt) ?? null;
  const config: Record<string, unknown> = { ...(existing?.config ?? {}) };
  let secretEncrypted = existing?.secretEncrypted ?? null;
  let secretPrefix = existing?.secretPrefix ?? null;
  let shownSecret: string | null = null;

  if (connectorType === 'google_calendar') {
    if (input?.calendarId !== undefined) {
      config.calendarId = String(input.calendarId).trim().slice(0, 200) || 'primary';
    }
    if (input?.refreshToken) {
      // Stored only encrypted; fail closed without the master key.
      requireEncryption();
      const token = String(input.refreshToken).trim();
      secretEncrypted = encryptSecret(token);
      secretPrefix = token.slice(0, 8);
    }
  }
  if (connectorType === 'generic_crm') {
    if (input?.outboundUrl !== undefined) {
      config.outboundUrl = input.outboundUrl
        ? validatePublicHttpsUrl(input.outboundUrl, 'outboundUrl')
        : null;
    }
    if (input?.fieldMapping !== undefined) {
      config.fieldMapping = validateFieldMapping(input.fieldMapping);
    }
    if (input?.rotateInboundSecret === true || (!existing && input?.generateInboundSecret !== false && input?.inboundSecret === undefined)) {
      requireEncryption();
      const generated = generateSigningSecret();
      secretEncrypted = encryptSecret(generated.secret);
      secretPrefix = generated.secretPrefix;
      shownSecret = generated.secret;
    } else if (input?.inboundSecret) {
      requireEncryption();
      const secret = String(input.inboundSecret).trim();
      if (secret.length < 16) throw publicApiBad('inboundSecret must be at least 16 characters');
      secretEncrypted = encryptSecret(secret);
      secretPrefix = secret.slice(0, 12);
    }
  }

  const name = String(input?.name || existing?.name || connectorType).trim().slice(0, 120);
  const draft: ConnectorConfig = {
    id: existing?.id ?? null, organizationId, connectorType, name,
    status: 'not_configured', config, secretEncrypted, secretPrefix,
    lastSyncAt: existing?.lastSyncAt ?? null,
    lastSyncStatus: existing?.lastSyncStatus ?? null,
    lastError: existing?.lastError ?? null,
    createdByUserId: existing?.createdByUserId ?? actor.userId,
    archivedAt: input?.archived === true ? new Date() : null,
    createdAt: existing?.createdAt ?? null, updatedAt: null,
  };
  draft.status = connectorStatusFor(connectorType, draft).status;
  const saved = existing
    ? await updateConnectorConfig(organizationId, existing.id!, {
        name: draft.name, status: draft.status, config: draft.config,
        secretEncrypted: draft.secretEncrypted, secretPrefix: draft.secretPrefix,
        archivedAt: draft.archivedAt,
      })
    : await insertConnectorConfig(draft);
  await auditConnector(organizationId, actor, ctx,
    existing ? 'connector.update' : 'connector.create', String(saved!.id),
    { connectorType, status: draft.status, secretRotated: Boolean(shownSecret) });
  const { status, reason } = connectorStatusFor(connectorType, saved!);
  return {
    connector: { ...publicConnectorConfig(saved!), status, reason },
    ...(shownSecret ? { inboundSigningSecret: shownSecret, shownOnce: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Google Calendar adapter (documented API v3 shape, mocked in tests)
// ---------------------------------------------------------------------------

let connectorFetchOverride: typeof fetch | null = null;
export function __setConnectorFetchForTest(fn: typeof fetch | null) {
  connectorFetchOverride = fn;
}
const connectorFetch = () => connectorFetchOverride ?? fetch;

async function googleAccessToken(
  config: ConnectorConfig, env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  if (!googleCalendarEnvConfigured(env)) {
    throw publicApiUnavailable(
      'Google Calendar OAuth client env is not configured (GOOGLE_CALENDAR_CLIENT_ID / GOOGLE_CALENDAR_CLIENT_SECRET / GOOGLE_CALENDAR_REDIRECT_URI)',
      'GOOGLE_CALENDAR_NOT_CONFIGURED'
    );
  }
  const refreshToken = decryptSecret(config.secretEncrypted, env);
  if (!refreshToken) {
    throw publicApiUnavailable(
      'No usable Google refresh token stored for this organisation (missing, or encryption master key unset/rotated)',
      'GOOGLE_CALENDAR_NOT_CONFIGURED'
    );
  }
  const res = await connectorFetch()('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: String(env.GOOGLE_CALENDAR_CLIENT_ID),
      client_secret: String(env.GOOGLE_CALENDAR_CLIENT_SECRET),
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new PublicApiError(
      'GOOGLE_CALENDAR_AUTH_FAILED', 502,
      `Google token refresh failed (HTTP ${res.status})${body.error ? `: ${body.error}` : ''}`
    );
  }
  return String(body.access_token);
}

export function googleCalendarEventBody(event: CalendarEvent) {
  return {
    summary: event.title,
    description: event.description ?? undefined,
    start: { dateTime: event.startsAt.toISOString(), timeZone: event.timezone ?? 'UTC' },
    end: { dateTime: event.endsAt.toISOString(), timeZone: event.timezone ?? 'UTC' },
    attendees: (event.attendees ?? [])
      .filter((a) => a.email)
      .map((a) => ({ email: a.email, displayName: a.name })),
  };
}

async function syncCalendarEventToGoogle(
  organizationId: number, event: CalendarEvent, jobId: number | null
): Promise<{ status: string; externalEventId: string | null }> {
  const config = (await listConnectorConfigs(organizationId))
    .find((c) => c.connectorType === 'google_calendar' && !c.archivedAt) ?? null;
  const { status, reason } = connectorStatusFor('google_calendar', config);
  if (!config || status === 'not_configured' || status === 'disabled') {
    await updateCalendarEvent(organizationId, event.id!, {
      status: 'not_configured', syncError: reason,
    });
    await syncLog({
      organizationId, connectorConfigId: config?.id ?? null,
      connectorType: 'google_calendar', direction: 'outbound',
      entityType: 'calendar_event', entityId: String(event.id),
      action: 'create', status: 'skipped_unconfigured', error: reason, jobId,
      detail: { leadId: event.leadId, title: event.title },
    });
    return { status: 'not_configured', externalEventId: null };
  }
  try {
    const accessToken = await googleAccessToken(config);
    const calendarId = String((config.config as any)?.calendarId || 'primary');
    const res = await connectorFetch()(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(googleCalendarEventBody(event)),
        signal: AbortSignal.timeout(15_000),
      }
    );
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || !body.id) {
      throw new Error(`Google Calendar create failed (HTTP ${res.status})${body?.error?.message ? `: ${body.error.message}` : ''}`);
    }
    await updateCalendarEvent(organizationId, event.id!, {
      status: 'synced', externalEventId: String(body.id),
      externalCalendarId: calendarId, lastSyncedAt: new Date(), syncError: null,
      connectorConfigId: config.id,
    });
    await updateConnectorConfig(organizationId, config.id!, {
      status: 'configured', lastSyncAt: new Date(), lastSyncStatus: 'success', lastError: null,
    });
    await syncLog({
      organizationId, connectorConfigId: config.id,
      connectorType: 'google_calendar', direction: 'outbound',
      entityType: 'calendar_event', entityId: String(event.id),
      action: 'create', status: 'success', jobId,
      detail: { externalEventId: String(body.id), calendarId, leadId: event.leadId },
    });
    return { status: 'synced', externalEventId: String(body.id) };
  } catch (err: any) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    await updateCalendarEvent(organizationId, event.id!, {
      status: 'sync_failed', syncError: String(err?.message || err).slice(0, 1000),
    });
    await updateConnectorConfig(organizationId, config.id!, {
      status: 'error', lastSyncAt: new Date(), lastSyncStatus: 'failed',
      lastError: String(err?.message || err).slice(0, 1000),
    }).catch(() => null);
    await syncLog({
      organizationId, connectorConfigId: config.id,
      connectorType: 'google_calendar', direction: 'outbound',
      entityType: 'calendar_event', entityId: String(event.id),
      action: 'create', status: timedOut ? 'unknown' : 'failed',
      error: String(err?.message || err).slice(0, 1000), jobId,
    });
    if (timedOut) {
      throw new UnknownOutcomeError(
        'Google Calendar create timed out; event may exist provider-side, parked for operator check',
        null
      );
    }
    throw err;
  }
}

/** List upcoming Google Calendar events (read path; honest when unconfigured). */
export async function listGoogleCalendarEvents(
  organizationId: number,
  opts: { timeMin?: string; timeMax?: string } = {}
) {
  const config = (await listConnectorConfigs(organizationId))
    .find((c) => c.connectorType === 'google_calendar' && !c.archivedAt) ?? null;
  const { status, reason } = connectorStatusFor('google_calendar', config);
  if (!config || status === 'not_configured' || status === 'disabled') {
    return { configured: false, status, reason, events: [] };
  }
  const accessToken = await googleAccessToken(config);
  const calendarId = String((config.config as any)?.calendarId || 'primary');
  const params = new URLSearchParams({
    singleEvents: 'true', orderBy: 'startTime', maxResults: '50',
    timeMin: opts.timeMin || new Date().toISOString(),
  });
  if (opts.timeMax) params.set('timeMax', opts.timeMax);
  const res = await connectorFetch()(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params}`,
    { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000) }
  );
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new PublicApiError('GOOGLE_CALENDAR_LIST_FAILED', 502,
      `Google Calendar list failed (HTTP ${res.status})`);
  }
  return {
    configured: true, status, calendarId,
    events: (body.items ?? []).map((item: any) => ({
      externalEventId: item.id ?? null,
      title: item.summary ?? null,
      startsAt: item.start?.dateTime ?? item.start?.date ?? null,
      endsAt: item.end?.dateTime ?? item.end?.date ?? null,
      status: item.status ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Meeting booked hook + calendar event creation
// ---------------------------------------------------------------------------

export async function createCalendarEventRecord(params: {
  organizationId: number;
  leadId?: number | null;
  sourceType: string;
  sourceId: string;
  title: string;
  description?: string | null;
  startsAt?: Date;
  durationMinutes?: number;
  timezone?: string | null;
  attendees?: Array<{ email?: string; name?: string }>;
  enqueueSync?: boolean;
}): Promise<{ event: CalendarEvent; duplicate: boolean; jobId: number | null }> {
  const startsAt = params.startsAt ?? new Date(Date.now() + 24 * 3600 * 1000);
  const endsAt = new Date(startsAt.getTime() + (params.durationMinutes ?? 30) * 60_000);
  const inserted = await insertCalendarEventIfAbsent({
    id: null, organizationId: params.organizationId, connectorConfigId: null,
    leadId: params.leadId ?? null, sourceType: params.sourceType,
    sourceId: params.sourceId, title: params.title.slice(0, 300),
    description: params.description ?? null, startsAt, endsAt,
    timezone: params.timezone ?? null, attendees: params.attendees ?? [],
    externalEventId: null, externalCalendarId: null,
    status: 'pending_sync', lastSyncedAt: null, syncError: null,
    createdAt: null, updatedAt: null,
  });
  if (!inserted) {
    const existing = (await listCalendarEvents(params.organizationId))
      .find((e) => e.sourceType === params.sourceType && e.sourceId === params.sourceId)!;
    return { event: existing, duplicate: true, jobId: null };
  }
  let jobId: number | null = null;
  if (params.enqueueSync !== false) {
    const { job } = await getJobStore().enqueue({
      organizationId: params.organizationId,
      jobType: 'connector_sync',
      idempotencyKey: `connector-sync:calendar-event:${inserted.id}`,
      payload: { kind: 'calendar_event', calendarEventId: inserted.id },
      maxAttempts: 5,
      leadId: params.leadId ?? null,
    });
    jobId = job.id;
    await syncLog({
      organizationId: params.organizationId, connectorType: 'google_calendar',
      direction: 'outbound', entityType: 'calendar_event',
      entityId: String(inserted.id), action: 'create', status: 'queued',
      jobId, detail: { leadId: params.leadId ?? null, title: inserted.title },
    });
  }
  return { event: inserted, duplicate: false, jobId };
}

/**
 * appointment_booked disposition hook. Creates the calendar event
 * (idempotent per disposition record) + queues connector sync + emits
 * meeting.booked webhook. Never throws into the disposition path;
 * failures land in sync logs / event status, visible in the UI.
 */
export async function onMeetingBooked(params: {
  organizationId: number;
  leadId: number | null;
  dispositionRecordId?: number | null;
  sourceRef: string;
  note?: string | null;
  startsAt?: Date;
}): Promise<{ calendarEventId: number | null; jobId: number | null; storeAvailable: boolean }> {
  try {
    let title = 'Meeting booked';
    const attendees: Array<{ email?: string; name?: string }> = [];
    if (params.leadId) {
      const lead: any = await getDbLeadById(params.leadId).catch(() => null);
      if (lead && Number(lead.organizationId ?? params.organizationId) === params.organizationId) {
        title = `Meeting with ${lead.businessName || lead.contactName || `lead ${lead.id}`}`;
        if (lead.email) attendees.push({ email: lead.email, name: lead.contactName ?? undefined });
      }
    }
    const { event, jobId } = await createCalendarEventRecord({
      organizationId: params.organizationId,
      leadId: params.leadId,
      sourceType: 'appointment_booked_disposition',
      sourceId: params.sourceRef,
      title,
      description: params.note ?? 'Booked via appointment_booked disposition in MCA Leads Suite.',
      startsAt: params.startsAt,
      attendees,
    });
    await emitWebhookEvent({
      organizationId: params.organizationId, eventType: 'meeting.booked',
      data: { leadId: params.leadId, calendarEvent: publicCalendarEvent(event) },
      idempotencySuffix: `meeting-${event.id}`,
    });
    return { calendarEventId: event.id, jobId, storeAvailable: true };
  } catch (err: any) {
    if (err instanceof PublicApiStoreUnavailableError) {
      return { calendarEventId: null, jobId: null, storeAvailable: false };
    }
    console.error('[connectors] meeting-booked hook failed', err?.message || err);
    return { calendarEventId: null, jobId: null, storeAvailable: false };
  }
}

// ---------------------------------------------------------------------------
// Generic CRM: outbound signed webhook, CSV export/import, inbound webhook
// ---------------------------------------------------------------------------

async function genericCrmConfig(organizationId: number): Promise<ConnectorConfig | null> {
  return (await listConnectorConfigs(organizationId))
    .find((c) => c.connectorType === 'generic_crm' && !c.archivedAt) ?? null;
}

function applyFieldMapping(
  lead: Record<string, any>, mapping: Record<string, string>, direction: 'out' | 'in'
): Record<string, unknown> {
  if (Object.keys(mapping).length === 0) return { ...lead };
  const out: Record<string, unknown> = {};
  for (const [external, target] of Object.entries(mapping)) {
    if (direction === 'out') out[external] = lead[target] ?? null;
    else if (lead[external] !== undefined) out[target] = lead[external];
  }
  return out;
}

/** Outbound lead sync to the generic CRM webhook (signed, fail closed). */
export async function syncLeadToGenericCrm(params: {
  organizationId: number; leadId: number; jobId?: number | null;
}): Promise<{ status: string }> {
  const config = await genericCrmConfig(params.organizationId);
  const outboundUrl = String((config?.config as any)?.outboundUrl || '');
  if (!config || !outboundUrl) {
    await syncLog({
      organizationId: params.organizationId, connectorConfigId: config?.id ?? null,
      connectorType: 'generic_crm', direction: 'outbound', entityType: 'lead',
      entityId: String(params.leadId), action: 'sync',
      status: 'skipped_unconfigured',
      error: 'Generic CRM outbound URL is not configured', jobId: params.jobId ?? null,
    });
    return { status: 'skipped_unconfigured' };
  }
  const secret = decryptSecret(config.secretEncrypted);
  if (!secret) {
    await syncLog({
      organizationId: params.organizationId, connectorConfigId: config.id,
      connectorType: 'generic_crm', direction: 'outbound', entityType: 'lead',
      entityId: String(params.leadId), action: 'sync', status: 'failed',
      error: 'Signing secret unavailable (encryption not configured); unsigned sync refused',
      jobId: params.jobId ?? null,
    });
    const err: any = new Error('Generic CRM signing secret unavailable');
    err.terminal = true;
    throw err;
  }
  const row: any = await getDbLeadById(params.leadId);
  if (!row || row.deletedAt || Number(row.organizationId ?? 1) !== params.organizationId) {
    await syncLog({
      organizationId: params.organizationId, connectorConfigId: config.id,
      connectorType: 'generic_crm', direction: 'outbound', entityType: 'lead',
      entityId: String(params.leadId), action: 'sync', status: 'failed',
      error: 'Lead not found in this organisation', jobId: params.jobId ?? null,
    });
    const err: any = new Error('Lead not found in this organisation');
    err.terminal = true;
    throw err;
  }
  const mapping = validateFieldMapping((config.config as any)?.fieldMapping ?? {});
  const payload = {
    type: 'lead.sync',
    organizationId: params.organizationId,
    sentAt: new Date().toISOString(),
    lead: applyFieldMapping(publicApiLead(row) as any, mapping, 'out'),
  };
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
  try {
    const res = await connectorFetch()(outboundUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MCA-Event': 'lead.sync',
        'X-MCA-Timestamp': timestamp,
        'X-MCA-Signature': signature,
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Generic CRM endpoint responded HTTP ${res.status}`);
    await updateConnectorConfig(params.organizationId, config.id!, {
      status: 'configured', lastSyncAt: new Date(), lastSyncStatus: 'success', lastError: null,
    });
    await syncLog({
      organizationId: params.organizationId, connectorConfigId: config.id,
      connectorType: 'generic_crm', direction: 'outbound', entityType: 'lead',
      entityId: String(params.leadId), action: 'sync', status: 'success',
      jobId: params.jobId ?? null, detail: { responseStatus: res.status },
    });
    return { status: 'success' };
  } catch (err: any) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    await syncLog({
      organizationId: params.organizationId, connectorConfigId: config.id,
      connectorType: 'generic_crm', direction: 'outbound', entityType: 'lead',
      entityId: String(params.leadId), action: 'sync',
      status: timedOut ? 'unknown' : 'failed',
      error: String(err?.message || err).slice(0, 1000), jobId: params.jobId ?? null,
    });
    if (timedOut) {
      throw new UnknownOutcomeError('Generic CRM sync timed out; outcome unknown', null);
    }
    throw err;
  }
}

export async function enqueueLeadCrmSync(organizationId: number, leadId: number) {
  const { job, duplicate } = await getJobStore().enqueue({
    organizationId, jobType: 'connector_sync',
    idempotencyKey: `connector-sync:generic-crm-lead:${leadId}:${randomUUID()}`,
    payload: { kind: 'generic_crm_lead', leadId },
    maxAttempts: 5, leadId,
  });
  await syncLog({
    organizationId, connectorType: 'generic_crm', direction: 'outbound',
    entityType: 'lead', entityId: String(leadId), action: 'sync',
    status: 'queued', jobId: job.id,
  });
  return { jobId: job.id, duplicate };
}

const csvEscape = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function exportLeadsCsv(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx,
  opts: { limit?: number } = {}
) {
  const config = await genericCrmConfig(organizationId);
  const mapping = validateFieldMapping((config?.config as any)?.fieldMapping ?? {});
  const limit = Math.min(Math.max(Number(opts.limit ?? 1000) || 1000, 1), 5000);
  const rows = await getDbLeads({ organizationId, limit, offset: 0 });
  const leads = rows.map((r: any) => applyFieldMapping(publicApiLead(r) as any, mapping, 'out'));
  const headers = leads.length
    ? Object.keys(leads[0])
    : Object.keys(mapping).length ? Object.keys(mapping) : ['id', 'businessName'];
  const csv = [
    headers.join(','),
    ...leads.map((lead) => headers.map((h) => csvEscape((lead as any)[h])).join(',')),
  ].join('\n');
  await syncLog({
    organizationId, connectorConfigId: config?.id ?? null,
    connectorType: 'generic_crm', direction: 'outbound', entityType: 'lead',
    action: 'export', status: 'success', detail: { rows: leads.length },
  });
  await auditConnector(organizationId, actor, ctx, 'connector.csv_export',
    String(config?.id ?? 'generic_crm'), { rows: leads.length });
  return { csv, rows: leads.length, headers };
}

export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((cells) =>
    Object.fromEntries(headers.map((h, i) => [h, (cells[i] ?? '').trim()]))
  );
}

/**
 * CSV import with field mapping + last-write-wins conflict recording:
 * a row matching an existing lead (same email/phone in org) updates it
 * (incoming wins) and the overwritten fields are recorded as a
 * conflict in the sync log; new rows create leads.
 */
export async function importLeadsCsv(
  organizationId: number, actor: ManagementActor, ctx: LeadManagementCtx,
  input: { csv?: string; fieldMapping?: unknown }
) {
  const csv = String(input?.csv || '');
  if (!csv.trim()) throw publicApiBad('csv body is required');
  if (csv.length > 2_000_000) throw publicApiBad('csv exceeds 2MB import limit');
  const config = await genericCrmConfig(organizationId);
  const mapping = input?.fieldMapping !== undefined
    ? validateFieldMapping(input.fieldMapping)
    : validateFieldMapping((config?.config as any)?.fieldMapping ?? {});
  const parsed = parseCsv(csv);
  if (parsed.length === 0) throw publicApiBad('csv has no data rows');
  if (parsed.length > 1000) throw publicApiBad('csv import is limited to 1000 rows per request');

  const existing = await getDbLeads({ organizationId, limit: 25000, offset: 0 });
  const byEmail = new Map<string, any>();
  const byPhone = new Map<string, any>();
  for (const lead of existing as any[]) {
    if (lead.email) byEmail.set(String(lead.email).toLowerCase(), lead);
    const phone = String(lead.phoneE164 || lead.phone || '').replace(/\D/g, '').slice(-10);
    if (phone) byPhone.set(phone, lead);
  }

  let created = 0;
  let updated = 0;
  let conflicts = 0;
  const errors: Array<{ row: number; error: string }> = [];
  for (let i = 0; i < parsed.length; i++) {
    const mapped = applyFieldMapping(parsed[i], mapping, 'in') as Record<string, any>;
    // Accept already-MCA-shaped CSVs when no mapping is configured.
    const leadInput: Record<string, any> = Object.keys(mapping).length ? mapped : { ...parsed[i] };
    try {
      const email = String(leadInput.email || '').trim().toLowerCase();
      const phoneKey = String(leadInput.phone || '').replace(/\D/g, '').slice(-10);
      const match = (email && byEmail.get(email)) || (phoneKey && byPhone.get(phoneKey)) || null;
      if (match) {
        const before = publicApiLead(match) as Record<string, any>;
        const overwritten: Record<string, { from: unknown; to: unknown }> = {};
        for (const [field, value] of Object.entries(leadInput)) {
          if (value !== '' && value !== undefined && String(before[field] ?? '') !== String(value)) {
            overwritten[field] = { from: before[field] ?? null, to: value };
          }
        }
        await updateDbLead(match.id, {
          businessName: leadInput.businessName || undefined,
          contactName: leadInput.contactName || undefined,
          phone: leadInput.phone || undefined,
          email: leadInput.email || undefined,
          website: leadInput.website || undefined,
          niche: leadInput.niche || undefined,
          city: leadInput.city || undefined,
          state: leadInput.state || undefined,
          leadStatus: leadInput.pipelineStage || undefined,
        }, { skipDuplicateCheck: true });
        updated += 1;
        if (Object.keys(overwritten).length) {
          conflicts += 1;
          await syncLog({
            organizationId, connectorConfigId: config?.id ?? null,
            connectorType: 'generic_crm', direction: 'inbound', entityType: 'lead',
            entityId: String(match.id), action: 'import', status: 'conflict',
            conflict: { resolution: 'last_write_wins', overwritten },
            detail: { row: i + 2 },
          });
        }
      } else {
        if (!String(leadInput.businessName || '').trim()) {
          throw new Error('businessName is required for new leads');
        }
        const lead: any = await createDbLead({
          business_name: leadInput.businessName,
          contact_name: leadInput.contactName,
          phone: leadInput.phone, email: leadInput.email,
          website: leadInput.website, niche: leadInput.niche,
          city: leadInput.city, state: leadInput.state,
          lead_source: leadInput.leadSource || 'CRM CSV import',
          pipeline_stage: leadInput.pipelineStage,
        }, undefined, { organizationId });
        if (lead?._duplicate) {
          errors.push({ row: i + 2, error: `duplicate: ${lead.matchReason || 'matches existing lead'}` });
        } else {
          created += 1;
          if (lead?.email) byEmail.set(String(lead.email).toLowerCase(), lead);
        }
      }
    } catch (err: any) {
      errors.push({ row: i + 2, error: String(err?.message || err).slice(0, 300) });
    }
  }
  await syncLog({
    organizationId, connectorConfigId: config?.id ?? null,
    connectorType: 'generic_crm', direction: 'inbound', entityType: 'csv_import',
    action: 'import', status: errors.length ? 'failed' : 'success',
    detail: { rows: parsed.length, created, updated, conflicts, errors: errors.length },
    error: errors.length ? `${errors.length} row(s) failed` : null,
  });
  await auditConnector(organizationId, actor, ctx, 'connector.csv_import',
    String(config?.id ?? 'generic_crm'), { rows: parsed.length, created, updated, conflicts });
  return { rows: parsed.length, created, updated, conflicts, errors };
}

/**
 * Inbound generic-CRM webhook: HMAC verified against the org's
 * connector secret over "<timestamp>.<raw body>", fail closed when
 * unconfigured or signature invalid. Payload: { lead: {...external
 * fields} } upserted with field mapping + last-write-wins conflict log.
 */
export async function handleInboundCrmWebhook(params: {
  organizationId: number;
  rawBody: Buffer | string;
  signatureHeader?: string | null;
  timestampHeader?: string | null;
}) {
  const config = await genericCrmConfig(params.organizationId);
  const secret = config ? decryptSecret(config.secretEncrypted) : null;
  if (!config || !secret) {
    throw publicApiUnavailable(
      'Inbound CRM webhook is not configured for this organisation (no signing secret stored)',
      'CONNECTOR_NOT_CONFIGURED'
    );
  }
  const timestamp = String(params.timestampHeader || '').trim();
  const provided = String(params.signatureHeader || '').trim();
  const raw = Buffer.isBuffer(params.rawBody) ? params.rawBody.toString('utf8') : String(params.rawBody || '');
  if (!timestamp || !provided.startsWith('sha256=')) {
    throw new PublicApiError('WEBHOOK_SIGNATURE_INVALID', 401,
      'X-MCA-Signature (sha256=...) and X-MCA-Timestamp headers are required');
  }
  const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(ageSeconds) || ageSeconds > 300) {
    throw new PublicApiError('WEBHOOK_SIGNATURE_INVALID', 401, 'Webhook timestamp outside 5-minute window');
  }
  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex')}`;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    await syncLog({
      organizationId: params.organizationId, connectorConfigId: config.id,
      connectorType: 'generic_crm', direction: 'inbound', entityType: 'lead',
      action: 'webhook', status: 'failed', error: 'Signature verification failed',
    });
    throw new PublicApiError('WEBHOOK_SIGNATURE_INVALID', 401, 'Webhook signature verification failed');
  }
  let payload: any;
  try { payload = JSON.parse(raw); } catch { throw publicApiBad('Webhook body must be JSON'); }
  const external = payload?.lead && typeof payload.lead === 'object' ? payload.lead : payload;
  const mapping = validateFieldMapping((config.config as any)?.fieldMapping ?? {});
  const leadInput = (Object.keys(mapping).length
    ? applyFieldMapping(external, mapping, 'in')
    : external) as Record<string, any>;

  const existing = await getDbLeads({ organizationId: params.organizationId, limit: 25000, offset: 0 });
  const email = String(leadInput.email || '').trim().toLowerCase();
  const phoneKey = String(leadInput.phone || '').replace(/\D/g, '').slice(-10);
  const match = (existing as any[]).find((lead) =>
    (email && String(lead.email || '').toLowerCase() === email) ||
    (phoneKey && String(lead.phoneE164 || lead.phone || '').replace(/\D/g, '').slice(-10) === phoneKey)
  ) ?? null;

  if (match) {
    const before = publicApiLead(match) as Record<string, any>;
    const overwritten: Record<string, { from: unknown; to: unknown }> = {};
    for (const [field, value] of Object.entries(leadInput)) {
      if (value !== '' && value !== undefined && String(before[field] ?? '') !== String(value)) {
        overwritten[field] = { from: before[field] ?? null, to: value };
      }
    }
    await updateDbLead(match.id, {
      businessName: leadInput.businessName || undefined,
      contactName: leadInput.contactName || undefined,
      phone: leadInput.phone || undefined,
      email: leadInput.email || undefined,
      website: leadInput.website || undefined,
      niche: leadInput.niche || undefined,
      city: leadInput.city || undefined,
      state: leadInput.state || undefined,
      leadStatus: leadInput.pipelineStage || undefined,
    }, { skipDuplicateCheck: true });
    const hasConflict = Object.keys(overwritten).length > 0;
    await syncLog({
      organizationId: params.organizationId, connectorConfigId: config.id,
      connectorType: 'generic_crm', direction: 'inbound', entityType: 'lead',
      entityId: String(match.id), action: 'webhook',
      status: hasConflict ? 'conflict' : 'success',
      conflict: hasConflict ? { resolution: 'last_write_wins', overwritten } : null,
    });
    return { action: 'updated', leadId: match.id, conflict: hasConflict };
  }
  if (!String(leadInput.businessName || '').trim()) {
    throw publicApiBad('lead.businessName is required for a new lead');
  }
  const lead: any = await createDbLead({
    business_name: leadInput.businessName, contact_name: leadInput.contactName,
    phone: leadInput.phone, email: leadInput.email, website: leadInput.website,
    niche: leadInput.niche, city: leadInput.city, state: leadInput.state,
    lead_source: leadInput.leadSource || 'CRM inbound webhook',
    pipeline_stage: leadInput.pipelineStage,
  }, undefined, { organizationId: params.organizationId });
  if (lead?._duplicate) {
    await syncLog({
      organizationId: params.organizationId, connectorConfigId: config.id,
      connectorType: 'generic_crm', direction: 'inbound', entityType: 'lead',
      action: 'webhook', status: 'conflict',
      conflict: { resolution: 'kept_existing', reason: lead.matchReason ?? null },
    });
    return { action: 'duplicate', leadId: lead.existingLead?.id ?? null, conflict: true };
  }
  await syncLog({
    organizationId: params.organizationId, connectorConfigId: config.id,
    connectorType: 'generic_crm', direction: 'inbound', entityType: 'lead',
    entityId: String(lead.id), action: 'webhook', status: 'success',
  });
  await emitWebhookEvent({
    organizationId: params.organizationId, eventType: 'lead.created',
    data: { lead: publicApiLead(lead), source: 'crm_inbound_webhook' },
    idempotencySuffix: `lead-${lead.id}`,
  });
  return { action: 'created', leadId: lead.id, conflict: false };
}

// ---------------------------------------------------------------------------
// Durable job handler
// ---------------------------------------------------------------------------

export async function connectorSyncJobHandler(job: OutboundJob) {
  const payload: any = job.payload || {};
  if (payload.kind === 'calendar_event') {
    const event = await getCalendarEvent(job.organizationId, Number(payload.calendarEventId));
    if (!event) {
      const err: any = new Error('Calendar event not found in this organisation');
      err.terminal = true;
      throw err;
    }
    if (event.status === 'synced') {
      return { result: { status: 'synced', duplicate: true }, providerRef: event.externalEventId };
    }
    const result = await syncCalendarEventToGoogle(job.organizationId, event, job.id);
    // not_configured is a recorded, honest outcome — not a job failure
    // to retry forever. Configuring the connector + manual re-sync is
    // the operator path.
    return { result: { ...result }, providerRef: result.externalEventId };
  }
  if (payload.kind === 'generic_crm_lead') {
    const result = await syncLeadToGenericCrm({
      organizationId: job.organizationId, leadId: Number(payload.leadId), jobId: job.id,
    });
    return { result: { ...result }, providerRef: null };
  }
  const err: any = new Error(`Unknown connector_sync kind: ${String(payload.kind)}`);
  err.terminal = true;
  throw err;
}

/** Manual re-sync of a calendar event (UI/API), audited by caller route. */
export async function resyncCalendarEvent(organizationId: number, eventId: number) {
  const event = await getCalendarEvent(organizationId, eventId);
  if (!event) throw publicApiNotFound('Calendar event');
  const { job } = await getJobStore().enqueue({
    organizationId, jobType: 'connector_sync',
    idempotencyKey: `connector-sync:calendar-event:${event.id}:resync:${randomUUID()}`,
    payload: { kind: 'calendar_event', calendarEventId: event.id },
    maxAttempts: 5, leadId: event.leadId,
  });
  await updateCalendarEvent(organizationId, event.id!, { status: 'pending_sync', syncError: null });
  await syncLog({
    organizationId, connectorType: 'google_calendar', direction: 'outbound',
    entityType: 'calendar_event', entityId: String(event.id),
    action: 'resync', status: 'queued', jobId: job.id,
  });
  return { event: publicCalendarEvent(event), jobId: job.id };
}
