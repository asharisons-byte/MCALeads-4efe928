/**
 * Call recording metadata / playback / transcription (Sprint 4 batch C,
 * MCA-035) — USER OVERRIDE design:
 *
 * Telnyx already records and stores the audio. This app stores METADATA
 * / REFERENCES ONLY in call_recordings (Telnyx recording id when known,
 * call control/session/leg ids, duration, status, timestamps, org/lead
 * link, disclosure evidence). There is no audio, blob, base64 or
 * download-URL column anywhere in the new schema, and no code path here
 * persists media bytes or a Telnyx download URL.
 *
 * Playback is ON DEMAND: an authenticated, org-scoped,
 * recordings.access-gated request asks Telnyx for the recording
 * (GET {TELNYX_API_BASE_URL}/recordings/{id}, or a bounded list search
 * matched locally on call ids when the webhook did not carry a
 * recording id — both endpoints are the documented Telnyx Call
 * Recordings API, developers.telnyx.com/api-reference/call-recordings),
 * then the route proxy-streams the returned download URL to the user.
 * The URL is used for that one response and never stored or returned
 * to the client as data. Every playback/transcription attempt —
 * success, denial and failure — is audit-logged.
 *
 * Transcription is on demand only, via an env-configured provider
 * (TRANSCRIPTION_PROVIDER_URL + TRANSCRIPTION_PROVIDER_API_KEY,
 * optional TRANSCRIPTION_PROVIDER_NAME; POST {recordingId,
 * callControlId, format, downloadUrl} -> {transcript|text, language?,
 * confidence?}). Unconfigured = fail closed 503, nothing invented.
 * Transcript text is stored ONLY when the user explicitly requests
 * storage (storeTranscript: true); otherwise it is returned once and
 * not persisted.
 *
 * Sprint 2 recording-disclosure gate: disclosure evidence captured at
 * webhook time (client_state / payload) is stored as disclosureStatus.
 * Playback/transcription of a recording explicitly marked
 * not_included is blocked while COMPLIANCE_REQUIRE_RECORDING_DISCLOSURE
 * is on (default). 'unknown' (legacy webhooks carried no evidence) is
 * surfaced in the API/UI rather than silently treated as disclosed.
 */
import { getDbLeadById } from '../db/repository.js';
import { canUserAccessLead } from '../db/repositoryShared.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import {
  LeadManagementStoreUnavailableError,
  getCallRecording,
  insertCallRecording,
  listCallRecordings,
  listCallRecordingsForLead,
  updateCallRecording,
  type CallRecording,
} from '../db/leadManagementRepository.js';
import { recordAudit } from './auditLog.js';
import { complianceConfigFromEnv } from './complianceGate.js';
import {
  LeadManagementError,
  type LeadManagementActor,
  type LeadManagementCtx,
} from './leadManagementService.js';

export class RecordingError extends LeadManagementError {}

const bad = (msg: string, code = 'RECORDING_BAD_REQUEST') =>
  new RecordingError(code, 400, msg);
const notFound = () =>
  new RecordingError('NOT_FOUND', 404, 'Recording not found in this organisation');

// Test seam: mocked Telnyx/provider fetch (no real calls in tests).
let fetchOverride: typeof fetch | null = null;
export function __setRecordingFetchForTest(fn: typeof fetch | null) {
  fetchOverride = fn;
}
const doFetch = (input: any, init?: any) => (fetchOverride || fetch)(input, init);

// ---------------------------------------------------------------------------
// Telnyx recording lookup (documented Call Recordings API)
// ---------------------------------------------------------------------------

export interface TelnyxRecordingLookup {
  telnyxRecordingId: string;
  downloadUrl: string;
  format: 'mp3' | 'wav';
  durationSeconds: number | null;
  status: string | null;
  callControlId: string | null;
  callSessionId: string | null;
  callLegId: string | null;
  channels: string | null;
  recordingStartedAt: Date | null;
  recordingEndedAt: Date | null;
}

export function telnyxApiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = String(env.TELNYX_API_BASE_URL || 'https://api.telnyx.com/v2').trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RecordingError(
      'RECORDING_PROVIDER_MISCONFIGURED', 503,
      'TELNYX_API_BASE_URL is not a valid URL; recording playback is unavailable'
    );
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new RecordingError(
      'RECORDING_PROVIDER_MISCONFIGURED', 503,
      'TELNYX_API_BASE_URL must be https; recording playback is unavailable'
    );
  }
  return raw.replace(/\/+$/, '');
}

function recordingSearchPages(env: NodeJS.ProcessEnv): number {
  const n = Number(env.TELNYX_RECORDING_SEARCH_PAGES);
  if (!Number.isFinite(n) || n < 1) return 3;
  return Math.min(Math.floor(n), 10);
}

function parseTelnyxRecording(
  data: any,
  format: 'mp3' | 'wav'
): TelnyxRecordingLookup | null {
  if (!data || typeof data !== 'object') return null;
  const urls = data.download_urls || data.recording_urls || {};
  const downloadUrl = String(urls[format] || urls.mp3 || urls.wav || '').trim();
  const id = data.id != null ? String(data.id).trim() : '';
  if (!id || !downloadUrl) return null;
  const usedFormat = urls[format] ? format : urls.mp3 ? 'mp3' : 'wav';
  const durationMillis = Number(data.duration_millis);
  const date = (v: any) => {
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d : null;
  };
  return {
    telnyxRecordingId: id,
    downloadUrl,
    format: usedFormat as 'mp3' | 'wav',
    durationSeconds: Number.isFinite(durationMillis)
      ? Math.round(durationMillis / 1000)
      : null,
    status: data.status ? String(data.status) : null,
    callControlId: data.call_control_id ? String(data.call_control_id) : null,
    callSessionId: data.call_session_id ? String(data.call_session_id) : null,
    callLegId: data.call_leg_id ? String(data.call_leg_id) : null,
    channels: data.channels ? String(data.channels) : null,
    recordingStartedAt: date(data.recording_started_at),
    recordingEndedAt: date(data.recording_ended_at),
  };
}

/**
 * Ask Telnyx for one recording, on demand. By recording id when known;
 * otherwise a bounded list search matched locally on the call ids we
 * stored (the list filter shape is not assumed). Never persists the
 * download URL. Throws coded RecordingError on any failure.
 */
export async function fetchTelnyxRecordingOnDemand(
  recording: Pick<
    CallRecording,
    'telnyxRecordingId' | 'callControlId' | 'callSessionId' | 'callLegId'
  >,
  opts: { format?: 'mp3' | 'wav'; env?: NodeJS.ProcessEnv } = {}
): Promise<TelnyxRecordingLookup> {
  const env = opts.env ?? process.env;
  const format = opts.format === 'wav' ? 'wav' : 'mp3';
  const apiKey = String(env.TELNYX_API_KEY || '').trim();
  if (!apiKey) {
    throw new RecordingError(
      'RECORDING_PROVIDER_NOT_CONFIGURED', 503,
      'Telnyx is not configured in this environment (TELNYX_API_KEY unset); recording playback is unavailable'
    );
  }
  const base = telnyxApiBaseUrl(env);
  const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
  const timeoutMs = Math.min(
    Math.max(Number(env.TELNYX_RECORDING_TIMEOUT_MS) || 15_000, 1_000),
    60_000
  );
  const getJson = async (url: string): Promise<{ status: number; json: any }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await doFetch(url, { method: 'GET', headers, signal: controller.signal });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json };
    } catch (err: any) {
      throw new RecordingError(
        'RECORDING_PROVIDER_UNREACHABLE', 502,
        `Could not reach Telnyx to fetch the recording (${err?.name === 'AbortError' ? 'timeout' : 'network error'}); nothing was stored`
      );
    } finally {
      clearTimeout(timer);
    }
  };

  if (recording.telnyxRecordingId) {
    const { status, json } = await getJson(
      `${base}/recordings/${encodeURIComponent(recording.telnyxRecordingId)}`
    );
    if (status === 404) {
      throw new RecordingError(
        'RECORDING_NOT_FOUND_AT_PROVIDER', 404,
        'Telnyx no longer has this recording (it may have expired or been deleted at Telnyx)'
      );
    }
    if (status < 200 || status >= 300) {
      throw new RecordingError(
        'RECORDING_PROVIDER_ERROR', 502,
        `Telnyx recording lookup failed (HTTP ${status}); playback is unavailable`
      );
    }
    const parsed = parseTelnyxRecording(json?.data ?? json, format);
    if (!parsed) {
      throw new RecordingError(
        'RECORDING_NOT_READY', 409,
        'Telnyx returned the recording without a download URL; it may not be ready yet'
      );
    }
    return parsed;
  }

  const wanted = [recording.callControlId, recording.callSessionId, recording.callLegId]
    .filter(Boolean)
    .map(String);
  if (wanted.length === 0) {
    throw new RecordingError(
      'RECORDING_REFERENCE_MISSING', 409,
      'No Telnyx recording id or call id is stored for this recording, so it cannot be fetched from Telnyx'
    );
  }
  const pages = recordingSearchPages(env);
  for (let page = 1; page <= pages; page++) {
    const { status, json } = await getJson(
      `${base}/recordings?page[size]=100&page[number]=${page}`
    );
    if (status < 200 || status >= 300) {
      throw new RecordingError(
        'RECORDING_PROVIDER_ERROR', 502,
        `Telnyx recording list failed (HTTP ${status}); playback is unavailable`
      );
    }
    const rows = Array.isArray(json?.data) ? json.data : [];
    for (const row of rows) {
      const ids = [row?.call_control_id, row?.call_session_id, row?.call_leg_id]
        .filter(Boolean)
        .map(String);
      if (ids.some((id) => wanted.includes(id))) {
        const parsed = parseTelnyxRecording(row, format);
        if (parsed) return parsed;
        throw new RecordingError(
          'RECORDING_NOT_READY', 409,
          'Telnyx has this recording but returned no download URL; it may not be ready yet'
        );
      }
    }
    if (rows.length < 100) break;
  }
  throw new RecordingError(
    'RECORDING_NOT_FOUND_AT_PROVIDER', 404,
    `Telnyx recording not found in the first ${pages} page(s) of recordings for this call; it may have expired at Telnyx`
  );
}

// ---------------------------------------------------------------------------
// Webhook metadata ingest (durable webhook infra records the event first)
// ---------------------------------------------------------------------------

export interface RecordingWebhookInput {
  organizationId: number;
  leadId: number | null;
  callId: number | null;
  eventType: string;
  eventId: string | null;
  payload: any;
  clientState?: Record<string, any> | null;
  direction?: string | null;
  fromNumber?: string | null;
  toNumber?: string | null;
}

function disclosureFrom(input: RecordingWebhookInput): CallRecording['disclosureStatus'] {
  const candidates = [
    input.clientState?.recordingDisclosureIncluded,
    input.clientState?.recording_disclosure_included,
    input.payload?.recording_disclosure_included,
    input.payload?.recordingDisclosureIncluded,
  ];
  for (const v of candidates) {
    if (v === true || v === 'true') return 'included';
    if (v === false || v === 'false') return 'not_included';
  }
  return 'unknown';
}

/**
 * Upsert recording METADATA from a Telnyx recording saved/completed/
 * failed webhook. The payload's recording_urls are deliberately NOT
 * stored (user override: Telnyx holds the media; we hold references).
 * Returns null when the store is unavailable (pre-migration) so the
 * webhook still succeeds and the durable webhook event remains the
 * replayable record.
 */
export async function ingestRecordingWebhook(
  input: RecordingWebhookInput
): Promise<CallRecording | null> {
  const p = input.payload || {};
  const telnyxRecordingId = String(
    p.recording_id || p.recordingId || ''
  ).trim() || null;
  const callControlId = String(p.call_control_id || '').trim() || null;
  const callSessionId = String(p.call_session_id || '').trim() || null;
  const callLegId = String(p.call_leg_id || '').trim() || null;
  const status: CallRecording['status'] =
    input.eventType === 'call.recording.failed'
      ? 'failed'
      : input.eventType === 'call.recording.completed'
        ? 'completed'
        : 'saved';
  const durationRaw = Number(p.duration_seconds ?? p.duration);
  const durationMillis = Number(p.duration_millis);
  const durationSeconds = Number.isFinite(durationRaw) && durationRaw > 0
    ? Math.round(durationRaw)
    : Number.isFinite(durationMillis) && durationMillis > 0
      ? Math.round(durationMillis / 1000)
      : null;
  const date = (v: any) => {
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d : null;
  };

  try {
    const existing = (await listCallRecordings(input.organizationId)).find(
      (r) =>
        (telnyxRecordingId && r.telnyxRecordingId === telnyxRecordingId) ||
        (callControlId && r.callControlId === callControlId) ||
        (callSessionId && r.callSessionId === callSessionId) ||
        (callLegId && r.callLegId === callLegId)
    );
    if (existing?.id) {
      return await updateCallRecording(input.organizationId, existing.id, {
        leadId: existing.leadId ?? input.leadId,
        callId: existing.callId ?? input.callId,
        telnyxRecordingId: existing.telnyxRecordingId ?? telnyxRecordingId,
        callControlId: existing.callControlId ?? callControlId,
        callSessionId: existing.callSessionId ?? callSessionId,
        callLegId: existing.callLegId ?? callLegId,
        direction: existing.direction ?? input.direction ?? null,
        fromNumber: existing.fromNumber ?? input.fromNumber ?? null,
        toNumber: existing.toNumber ?? input.toNumber ?? null,
        status,
        durationSeconds: durationSeconds ?? existing.durationSeconds,
        disclosureStatus:
          existing.disclosureStatus !== 'unknown'
            ? existing.disclosureStatus
            : disclosureFrom(input),
        recordingStartedAt:
          existing.recordingStartedAt ?? date(p.recording_started_at || p.start_time),
        recordingEndedAt:
          existing.recordingEndedAt ?? date(p.recording_ended_at || p.end_time),
        sourceEventId: input.eventId ?? existing.sourceEventId,
      });
    }
    return await insertCallRecording({
      id: null,
      organizationId: input.organizationId,
      leadId: input.leadId,
      callId: input.callId,
      provider: 'telnyx',
      telnyxRecordingId,
      callControlId,
      callSessionId,
      callLegId,
      direction: input.direction ?? null,
      fromNumber: input.fromNumber ?? null,
      toNumber: input.toNumber ?? null,
      status,
      durationSeconds,
      channels: p.channels ? String(p.channels) : null,
      disclosureStatus: disclosureFrom(input),
      recordingStartedAt: date(p.recording_started_at || p.start_time),
      recordingEndedAt: date(p.recording_ended_at || p.end_time),
      transcriptStatus: 'none',
      transcriptText: null,
      transcriptProvider: null,
      transcriptRequestedByUserId: null,
      transcriptStoredAt: null,
      lastPlaybackAt: null,
      lastPlaybackByUserId: null,
      sourceEventId: input.eventId,
      createdAt: null,
      updatedAt: null,
    });
  } catch (err: any) {
    if (err instanceof LeadManagementStoreUnavailableError) {
      console.warn('[recordings] metadata store unavailable (0012 not applied); webhook event remains durable');
      return null;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Read / playback / transcription (org-scoped, lead-access checked, audited)
// ---------------------------------------------------------------------------

export function publicRecording(r: CallRecording) {
  return {
    id: r.id,
    leadId: r.leadId,
    callId: r.callId,
    provider: r.provider,
    telnyxRecordingId: r.telnyxRecordingId,
    callControlId: r.callControlId,
    status: r.status,
    durationSeconds: r.durationSeconds,
    channels: r.channels,
    direction: r.direction,
    fromNumber: r.fromNumber,
    toNumber: r.toNumber,
    disclosureStatus: r.disclosureStatus,
    recordingStartedAt: r.recordingStartedAt?.toISOString() ?? null,
    recordingEndedAt: r.recordingEndedAt?.toISOString() ?? null,
    transcriptStatus: r.transcriptStatus,
    // Stored transcript text is returned only because the user asked to
    // store it; unstored transcriptions are never persisted.
    transcriptText: r.transcriptStatus === 'stored' ? r.transcriptText : null,
    transcriptProvider: r.transcriptProvider,
    transcriptStoredAt: r.transcriptStoredAt?.toISOString() ?? null,
    lastPlaybackAt: r.lastPlaybackAt?.toISOString() ?? null,
    playbackAvailable:
      r.status === 'saved' || r.status === 'completed',
    storageNote:
      'Audio is stored by Telnyx only; this app keeps metadata and fetches on demand.',
    createdAt: r.createdAt?.toISOString() ?? null,
    updatedAt: r.updatedAt?.toISOString() ?? null,
  };
}

async function assertLeadAccess(
  organizationId: number,
  actor: LeadManagementActor,
  leadId: number | null
): Promise<void> {
  if (leadId == null) return;
  const lead: any = await getDbLeadById(leadId).catch(() => null);
  if (!lead || lead.deletedAt) throw notFound();
  if (
    !canUserAccessLead(
      { id: actor.userId, role: actor.role, organizationId },
      {
        assignedUserId: lead.assignedUserId,
        organizationId: lead.organizationId,
        deletedAt: lead.deletedAt,
      }
    )
  ) {
    throw notFound();
  }
}

export async function listRecordings(
  organizationId: number,
  actor: LeadManagementActor,
  opts: { leadId?: number | null; limit?: number } = {}
) {
  const limit = Math.min(Math.max(Number(opts.limit ?? 50) || 50, 1), 200);
  try {
    let rows: CallRecording[];
    if (opts.leadId != null) {
      await assertLeadAccess(organizationId, actor, opts.leadId);
      rows = await listCallRecordingsForLead(organizationId, opts.leadId);
    } else {
      rows = await listCallRecordings(organizationId);
      // Restricted sales roles only see recordings on their own leads.
      const visible: CallRecording[] = [];
      const leadCache = new Map<number, boolean>();
      for (const row of rows) {
        if (row.leadId == null) continue;
        if (!leadCache.has(row.leadId)) {
          try {
            await assertLeadAccess(organizationId, actor, row.leadId);
            leadCache.set(row.leadId, true);
          } catch {
            leadCache.set(row.leadId, false);
          }
        }
        if (leadCache.get(row.leadId)) visible.push(row);
      }
      rows = visible;
    }
    const sorted = [...rows].sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
    return {
      recordings: sorted.slice(0, limit).map(publicRecording),
      total: sorted.length,
      storeAvailable: true,
      transcriptionConfigured: transcriptionProviderConfigured(),
    };
  } catch (err: any) {
    if (err instanceof LeadManagementStoreUnavailableError) {
      return {
        recordings: [],
        total: 0,
        storeAvailable: false,
        transcriptionConfigured: transcriptionProviderConfigured(),
        note: 'Recording metadata storage is not available yet (migration 0012 not applied). Audio remains at Telnyx.',
      };
    }
    throw err;
  }
}

async function auditRecording(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  action: string,
  recordingId: number,
  outcome: 'success' | 'denied' | 'failed',
  reason: string | null,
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
    resourceType: 'call_recording',
    resourceId: String(recordingId),
    outcome,
    reason,
    ...(newData !== undefined ? { newData } : {}),
  });
}

async function requireRecording(
  organizationId: number,
  actor: LeadManagementActor,
  id: number
): Promise<CallRecording> {
  if (!Number.isInteger(id) || id <= 0) throw bad('A numeric recording id is required');
  const recording = await getCallRecording(organizationId, id);
  if (!recording) throw notFound();
  await assertLeadAccess(organizationId, actor, recording.leadId);
  return recording;
}

function assertDisclosureGate(recording: CallRecording) {
  const config = complianceConfigFromEnv();
  if (config.requireRecordingDisclosure && recording.disclosureStatus === 'not_included') {
    throw new RecordingError(
      'RECORDING_DISCLOSURE_NOT_INCLUDED', 403,
      'This recording has no recording-disclosure evidence (Sprint 2 gate); playback/transcription is blocked'
    );
  }
}

/**
 * Resolve on-demand playback: gate + audit + Telnyx lookup. Returns the
 * one-time download URL for the route to proxy-stream; the URL is never
 * stored and never returned to the client as data.
 */
export async function resolveRecordingPlayback(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  id: number,
  opts: { format?: 'mp3' | 'wav' } = {}
): Promise<{ downloadUrl: string; format: 'mp3' | 'wav'; recording: ReturnType<typeof publicRecording> }> {
  let recording: CallRecording;
  try {
    recording = await requireRecording(organizationId, actor, id);
    assertDisclosureGate(recording);
    if (recording.status === 'failed' || recording.status === 'unavailable') {
      throw new RecordingError(
        'RECORDING_UNAVAILABLE', 409,
        `Recording status is ${recording.status}; there is no audio to play at Telnyx`
      );
    }
  } catch (err: any) {
    if (err?.code && err.code !== 'NOT_FOUND') {
      await auditRecording(organizationId, actor, ctx, 'recording.playback', id, 'denied', err.code);
    }
    throw err;
  }
  try {
    const lookup = await fetchTelnyxRecordingOnDemand(recording, { format: opts.format });
    const updated = await updateCallRecording(organizationId, recording.id!, {
      telnyxRecordingId: recording.telnyxRecordingId ?? lookup.telnyxRecordingId,
      callControlId: recording.callControlId ?? lookup.callControlId,
      callSessionId: recording.callSessionId ?? lookup.callSessionId,
      callLegId: recording.callLegId ?? lookup.callLegId,
      durationSeconds: lookup.durationSeconds ?? recording.durationSeconds,
      channels: lookup.channels ?? recording.channels,
      status: lookup.status === 'completed' ? 'completed' : recording.status,
      recordingStartedAt: recording.recordingStartedAt ?? lookup.recordingStartedAt,
      recordingEndedAt: recording.recordingEndedAt ?? lookup.recordingEndedAt,
      lastPlaybackAt: new Date(),
      lastPlaybackByUserId: actor.userId,
    }).catch(() => recording);
    await auditRecording(organizationId, actor, ctx, 'recording.playback', id, 'success', null, {
      format: lookup.format,
      disclosureStatus: recording.disclosureStatus,
      fetchedOnDemandFrom: 'telnyx',
    });
    return {
      downloadUrl: lookup.downloadUrl,
      format: lookup.format,
      recording: publicRecording(updated ?? recording),
    };
  } catch (err: any) {
    await auditRecording(
      organizationId, actor, ctx, 'recording.playback', id, 'failed',
      err?.code || 'RECORDING_PLAYBACK_FAILED'
    );
    throw err;
  }
}

/** Proxy-stream helper for the route: fetch media bytes, store nothing. */
export async function fetchRecordingMedia(
  downloadUrl: string,
  rangeHeader?: string | null
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(downloadUrl);
  } catch {
    throw new RecordingError('RECORDING_PROVIDER_ERROR', 502, 'Telnyx returned an invalid download URL');
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new RecordingError('RECORDING_PROVIDER_ERROR', 502, 'Telnyx returned a non-https download URL; refusing to fetch');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    return await doFetch(downloadUrl, {
      method: 'GET',
      headers: rangeHeader ? { Range: rangeHeader } : {},
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Transcription (on demand, env-configured provider, fail closed)
// ---------------------------------------------------------------------------

export function transcriptionProviderConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(
    String(env.TRANSCRIPTION_PROVIDER_URL || '').trim() &&
      String(env.TRANSCRIPTION_PROVIDER_API_KEY || '').trim()
  );
}

export async function transcribeRecording(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  id: number,
  opts: { storeTranscript?: boolean } = {}
) {
  const recording = await requireRecording(organizationId, actor, id);
  try {
    assertDisclosureGate(recording);
  } catch (err: any) {
    await auditRecording(organizationId, actor, ctx, 'recording.transcribe', id, 'denied', err.code);
    throw err;
  }
  const env = process.env;
  const url = String(env.TRANSCRIPTION_PROVIDER_URL || '').trim();
  const apiKey = String(env.TRANSCRIPTION_PROVIDER_API_KEY || '').trim();
  const providerName = String(env.TRANSCRIPTION_PROVIDER_NAME || 'env-configured').trim();
  if (!url || !apiKey) {
    await auditRecording(
      organizationId, actor, ctx, 'recording.transcribe', id, 'denied',
      'TRANSCRIPTION_PROVIDER_NOT_CONFIGURED'
    );
    throw new RecordingError(
      'TRANSCRIPTION_PROVIDER_NOT_CONFIGURED', 503,
      'Transcription provider is not configured (TRANSCRIPTION_PROVIDER_URL + TRANSCRIPTION_PROVIDER_API_KEY); no transcript was created'
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new RecordingError('TRANSCRIPTION_PROVIDER_MISCONFIGURED', 503, 'TRANSCRIPTION_PROVIDER_URL is not a valid URL');
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(parsedUrl.hostname);
  if (parsedUrl.protocol !== 'https:' && !(local && parsedUrl.protocol === 'http:')) {
    throw new RecordingError('TRANSCRIPTION_PROVIDER_MISCONFIGURED', 503, 'TRANSCRIPTION_PROVIDER_URL must be https');
  }

  // On-demand Telnyx lookup for the one-time download URL handed to the
  // operator-configured provider; the URL is not stored here either.
  const lookup = await fetchTelnyxRecordingOnDemand(recording, { format: 'mp3' });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  let transcript = '';
  let language: string | null = null;
  let confidence: number | null = null;
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        recordingId: lookup.telnyxRecordingId,
        callControlId: recording.callControlId,
        format: lookup.format,
        downloadUrl: lookup.downloadUrl,
      }),
      signal: controller.signal,
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new RecordingError(
        'TRANSCRIPTION_PROVIDER_ERROR', 502,
        `Transcription provider failed (HTTP ${res.status}); no transcript was stored`
      );
    }
    transcript = String(json?.transcript || json?.text || '').trim();
    language = json?.language ? String(json.language) : null;
    confidence = Number.isFinite(Number(json?.confidence)) ? Number(json.confidence) : null;
    if (!transcript) {
      throw new RecordingError(
        'TRANSCRIPTION_EMPTY', 502,
        'Transcription provider returned no transcript text; nothing was stored'
      );
    }
  } catch (err: any) {
    await auditRecording(
      organizationId, actor, ctx, 'recording.transcribe', id, 'failed',
      err?.code || 'TRANSCRIPTION_FAILED'
    );
    if (err instanceof RecordingError) throw err;
    throw new RecordingError(
      'TRANSCRIPTION_PROVIDER_UNREACHABLE', 502,
      'Could not reach the transcription provider; no transcript was stored'
    );
  } finally {
    clearTimeout(timer);
  }

  const store = opts.storeTranscript === true;
  let updated = recording;
  if (store) {
    updated =
      (await updateCallRecording(organizationId, recording.id!, {
        telnyxRecordingId: recording.telnyxRecordingId ?? lookup.telnyxRecordingId,
        transcriptStatus: 'stored',
        transcriptText: transcript.slice(0, 100_000),
        transcriptProvider: providerName,
        transcriptRequestedByUserId: actor.userId,
        transcriptStoredAt: new Date(),
      })) ?? recording;
  }
  await auditRecording(organizationId, actor, ctx, 'recording.transcribe', id, 'success', null, {
    provider: providerName,
    stored: store,
    transcriptChars: transcript.length,
  });
  return {
    recording: publicRecording(updated),
    transcript,
    language,
    confidence,
    provider: providerName,
    stored: store,
    note: store
      ? 'Transcript stored at your request.'
      : 'Transcript returned once and NOT stored. Re-run with storeTranscript to keep it.',
  };
}

export async function getRecording(
  organizationId: number,
  actor: LeadManagementActor,
  id: number
) {
  const recording = await requireRecording(organizationId, actor, id);
  return {
    recording: publicRecording(recording),
    transcriptionConfigured: transcriptionProviderConfigured(),
  };
}
