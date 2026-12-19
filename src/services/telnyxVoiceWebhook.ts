import type { Request, Response } from 'express';
import { eq, sql } from 'drizzle-orm';
import { db, isDbConfigured, schema } from '../db/index.js';
import {
  findLeadByPhone,
  getDbLeadById,
  markDbLeadContacted,
  recordDbWebhookEvent,
  updateDbWebhookEventStatus,
} from '../db/repository.js';
import { getAuthoritativeFromNumber } from '../config/telnyxConfig.js';
import { runWithServiceContext } from '../db/rls.js';
import { ingestRecordingWebhook } from '../server/recordingService.js';
import {
  handleInboundCallInitiated,
  handleInboundGatherEnded,
  handleInboundHangup,
  handleInboundRecordingSaved,
} from '../server/inboundVoiceService.js';
import { handleDialerAmd } from '../server/powerDialerService.js';
import {
  extractSipResponseCode,
  extractSipSignal,
} from '../server/callingCore.js';

export interface VoiceCallRecordState {
  id: number;
  organizationId?: number | null;
  externalCallId: string;
  leadId: number | null;
  phone: string;
  direction: 'Inbound' | 'Outbound';
  provider: string;
  status: string;
  durationSeconds: number;
  callOutcome?: string;
  recordingUrl?: string;
  recordingStatus?: string;
  transcript?: string;
  transcriptStatus?: string;
  startedAt: Date;
  endedAt?: Date | null;
}

const inMemoryVoiceCalls = new Map<string, VoiceCallRecordState>();
const processedVoiceEventIds = new Set<string>();
let nextInMemoryCallId = 900001;

export function __clearInMemoryVoiceCallsForTest(): void {
  inMemoryVoiceCalls.clear();
  processedVoiceEventIds.clear();
  nextInMemoryCallId = 900001;
}

export function __getInMemoryVoiceCallsForTest(): VoiceCallRecordState[] {
  return Array.from(inMemoryVoiceCalls.values());
}

function extractPhone(value: any): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractPhone(item);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value === 'object') {
    const candidate = value.phone_number || value.phoneNumber || value.number || value.address;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function decodeClientState(rawState?: string | null): Record<string, any> | null {
  if (!rawState || typeof rawState !== 'string') return null;
  const trimmed = rawState.trim();
  if (!trimmed) return null;

  const tryParseJson = (text: string): Record<string, any> | null => {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };

  const direct = tryParseJson(trimmed);
  if (direct) return direct;

  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    return tryParseJson(decoded);
  } catch {
    return null;
  }
}

function normalizeDigitsLast10(phone?: string | null): string {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function pickProspectPhone(
  direction: 'Inbound' | 'Outbound',
  fromPhone?: string,
  toPhone?: string
): string | undefined {
  const ourNumbers = new Set([
    normalizeDigitsLast10(getAuthoritativeFromNumber()),
    normalizeDigitsLast10(process.env.TELNYX_AGENT_PHONE_NUMBER),
  ].filter(Boolean));

  if (direction === 'Inbound') {
    if (fromPhone && !ourNumbers.has(normalizeDigitsLast10(fromPhone))) return fromPhone;
    if (toPhone && !ourNumbers.has(normalizeDigitsLast10(toPhone))) return toPhone;
    return fromPhone || toPhone;
  }

  if (toPhone && !ourNumbers.has(normalizeDigitsLast10(toPhone))) return toPhone;
  if (fromPhone && !ourNumbers.has(normalizeDigitsLast10(fromPhone))) return fromPhone;
  return toPhone || fromPhone;
}

function computeDurationSeconds(payload: any): number {
  const explicit = Number(payload?.duration_seconds ?? payload?.duration);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return Math.round(explicit);
  }
  if (payload?.start_time && payload?.end_time) {
    const startMs = new Date(payload.start_time).getTime();
    const endMs = new Date(payload.end_time).getTime();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      return Math.round((endMs - startMs) / 1000);
    }
  }
  return 0;
}

function isFailedHangupCause(cause?: string): boolean {
  const norm = String(cause || '').trim().toLowerCase();
  if (!norm) return false;
  return [
    'no_answer',
    'timeout',
    'user_busy',
    'busy',
    'call_rejected',
    'rejected',
    'originator_cancel',
    'unallocated_number',
    'network_out_of_order',
    'failed',
  ].some((k) => norm.includes(k));
}

async function resolveTargetLead(params: {
  clientState: Record<string, any> | null;
  prospectPhone?: string;
}): Promise<{ id: number; leadId?: string; organizationId?: number | null } | null> {
  const candidateRef =
    params.clientState?.leadId ??
    params.clientState?.lead_id ??
    params.clientState?.serialNo;

  if (candidateRef !== undefined && candidateRef !== null && String(candidateRef).trim()) {
    const byId = await getDbLeadById(String(candidateRef).trim()).catch(() => null);
    if (byId && !byId.deletedAt) {
      return byId as any;
    }
  }

  if (params.prospectPhone) {
    const byPhone = await findLeadByPhone(params.prospectPhone).catch(() => null);
    if (byPhone && !byPhone.deletedAt) {
      return byPhone as any;
    }
  }

  return null;
}

async function resolveLeadOrganizationId(leadId: number | null): Promise<number> {
  if (leadId) {
    const lead: any = await getDbLeadById(leadId).catch(() => null);
    if (lead?.organizationId != null && Number(lead.organizationId) > 0) {
      return Number(lead.organizationId);
    }
  }
  // Legacy single-tenant rows only; tenant calls always resolve via lead.
  return 1;
}

async function upsertVoiceCallRecord(params: {
  externalCallId: string;
  organizationId?: number | null;
  leadId: number | null;
  phone: string;
  direction: 'Inbound' | 'Outbound';
  status?: string;
  durationSeconds?: number;
  callOutcome?: string;
  recordingUrl?: string;
  recordingStatus?: string;
  transcript?: string;
  transcriptStatus?: string;
  startedAt?: Date;
  endedAt?: Date | null;
}): Promise<VoiceCallRecordState> {
  const now = new Date();
  let mem = inMemoryVoiceCalls.get(params.externalCallId);
  if (!mem) {
    mem = {
      id: nextInMemoryCallId++,
      externalCallId: params.externalCallId,
      leadId: params.leadId,
      phone: params.phone || 'Unknown',
      direction: params.direction,
      provider: 'Telnyx Voice v2',
      status: params.status || 'Initiating',
      durationSeconds: params.durationSeconds ?? 0,
      callOutcome: params.callOutcome,
      recordingUrl: params.recordingUrl,
      recordingStatus: params.recordingStatus,
      transcript: params.transcript,
      transcriptStatus: params.transcriptStatus,
      startedAt: params.startedAt || now,
      endedAt: params.endedAt ?? null,
    };
    inMemoryVoiceCalls.set(params.externalCallId, mem);
  } else {
    if (params.leadId && !mem.leadId) mem.leadId = params.leadId;
    if (params.phone && mem.phone === 'Unknown') mem.phone = params.phone;
    if (params.status) mem.status = params.status;
    if (params.durationSeconds !== undefined && params.durationSeconds > 0) {
      mem.durationSeconds = params.durationSeconds;
    }
    if (params.callOutcome) mem.callOutcome = params.callOutcome;
    if (params.recordingUrl) mem.recordingUrl = params.recordingUrl;
    if (params.recordingStatus) mem.recordingStatus = params.recordingStatus;
    if (params.transcript) mem.transcript = params.transcript;
    if (params.transcriptStatus) mem.transcriptStatus = params.transcriptStatus;
    if (params.endedAt) mem.endedAt = params.endedAt;
  }

  if (isDbConfigured && db) {
    try {
      const existing = await db
        .select()
        .from(schema.calls)
        .where(eq(schema.calls.externalCallId, params.externalCallId))
        .limit(1);

      if (existing[0]) {
        const patch: Record<string, any> = {};
        if (params.leadId && !existing[0].leadId) patch.leadId = params.leadId;
        if (params.status) patch.status = params.status;
        if (params.durationSeconds !== undefined && params.durationSeconds > 0) {
          patch.durationSeconds = params.durationSeconds;
        }
        if (params.callOutcome) patch.callOutcome = params.callOutcome;
        if (params.recordingUrl) patch.recordingUrl = params.recordingUrl;
        if (params.transcript) patch.transcript = params.transcript;
        if (params.transcriptStatus) patch.transcriptStatus = params.transcriptStatus;
        if (params.endedAt) patch.endedAt = params.endedAt;

        if (Object.keys(patch).length > 0) {
          const [updated] = await db
            .update(schema.calls)
            .set(patch)
            .where(eq(schema.calls.id, existing[0].id))
            .returning();
          if (updated) {
            mem.id = updated.id;
            return { ...mem, ...updated } as VoiceCallRecordState;
          }
        }
        mem.id = existing[0].id;
        return { ...mem, ...existing[0] } as VoiceCallRecordState;
      }

      if (params.leadId) {
        const organizationId =
          params.organizationId != null && Number(params.organizationId) > 0
            ? Number(params.organizationId)
            : await resolveLeadOrganizationId(params.leadId);
        mem.organizationId = organizationId;
        const [inserted] = await db
          .insert(schema.calls)
          .values({
            organizationId,
            leadId: params.leadId,
            phone: params.phone || 'Unknown',
            contactPhone: params.phone || 'Unknown',
            direction: params.direction,
            provider: 'Telnyx Voice v2',
            externalCallId: params.externalCallId,
            status: params.status || 'Initiating',
            durationSeconds: params.durationSeconds ?? 0,
            callOutcome: params.callOutcome || null,
            recordingUrl: params.recordingUrl || null,
            transcript: params.transcript || null,
            transcriptStatus: params.transcriptStatus || 'NONE',
            startedAt: params.startedAt || now,
            endedAt: params.endedAt || null,
          })
          .returning();
        if (inserted) {
          mem.id = inserted.id;
          return { ...mem, ...inserted } as VoiceCallRecordState;
        }
      }
    } catch (err: any) {
      console.warn('[Voice Webhook] DB upsert warning:', err?.message || err);
    }
  }

  return mem;
}

async function logVoiceActivity(params: {
  organizationId?: number | null;
  leadId: number | null;
  activityType: string;
  title: string;
  description: string;
  metadata?: Record<string, any>;
}): Promise<void> {
  if (!params.leadId || !isDbConfigured || !db) return;
  try {
    await db.insert(schema.activities).values({
      organizationId:
        params.organizationId != null && Number(params.organizationId) > 0
          ? Number(params.organizationId)
          : await resolveLeadOrganizationId(params.leadId),
      leadId: params.leadId,
      activityType: params.activityType,
      title: params.title,
      description: params.description,
      metadata: params.metadata || {},
      createdAt: new Date(),
    });
  } catch (err: any) {
    console.warn('[Voice Webhook] Activity log skipped:', err?.message || err);
  }
}

const HANDLED_VOICE_EVENTS = new Set([
  'call.initiated',
  'call.answered',
  'call.hangup',
  'call.recording.saved',
  'call.recording.completed',
  'call.recording.failed',
  'call.transcription.saved',
  // MCA-036 IVR + MCA-038 AMD (documented Telnyx Programmable Voice
  // webhooks for gather_using_speak / answering machine detection).
  'call.gather.ended',
  'call.machine.detection.ended',
]);

export async function processTelnyxVoiceWebhookPayload(payload: any): Promise<{
  statusCode: number;
  body: Record<string, any>;
}> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { statusCode: 400, body: { error: 'Expected JSON object payload' } };
  }

  const dataObj = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
  const eventType = String(dataObj?.event_type || payload?.event_type || '').trim().toLowerCase();
  const eventId = String(dataObj?.id || payload?.id || '').trim();
  const callPayload =
    dataObj?.payload && typeof dataObj.payload === 'object'
      ? dataObj.payload
      : payload?.payload && typeof payload.payload === 'object'
      ? payload.payload
      : null;

  if (!eventType || !callPayload) {
    await recordDbWebhookEvent({
      provider: 'telnyx_voice',
      eventType: eventType || 'empty_payload',
      externalEventId: eventId || undefined,
      payloadReference: { ignored: true },
      processingStatus: 'IGNORED',
    }).catch(() => {});
    return {
      statusCode: 200,
      body: { success: true, received: true, ignored: true, reason: 'empty_payload' },
    };
  }

  if (!HANDLED_VOICE_EVENTS.has(eventType)) {
    await recordDbWebhookEvent({
      provider: 'telnyx_voice',
      eventType,
      externalEventId: eventId || undefined,
      payloadReference: {
        callControlId: callPayload.call_control_id || null,
        ignored: true,
      },
      processingStatus: 'IGNORED',
    }).catch(() => {});
    return {
      statusCode: 200,
      body: { success: true, received: true, ignored: true, eventType },
    };
  }

  if (eventId && processedVoiceEventIds.has(eventId)) {
    return {
      statusCode: 200,
      body: { success: true, received: true, duplicate: true, eventType },
    };
  }

  const callControlId = String(
    callPayload.call_control_id ||
      callPayload.call_session_id ||
      callPayload.call_leg_id ||
      eventId ||
      `voice_${Date.now()}`
  ).trim();

  const rawDirection = String(callPayload.direction || '').toLowerCase();
  const direction: 'Inbound' | 'Outbound' =
    rawDirection === 'incoming' || rawDirection === 'inbound' ? 'Inbound' : 'Outbound';

  const fromPhone = extractPhone(callPayload.from);
  const toPhone = extractPhone(callPayload.to);
  const prospectPhone = pickProspectPhone(direction, fromPhone, toPhone);
  const clientState = decodeClientState(callPayload.client_state);

  const matchedLead = await resolveTargetLead({
    clientState,
    prospectPhone,
  });
  const numericLeadId = matchedLead?.id ? Number(matchedLead.id) : null;

  const eventRecord: any = await recordDbWebhookEvent({
    provider: 'telnyx_voice',
    eventType,
    externalEventId: eventId || `${eventType}_${callControlId}`,
    payloadReference: {
      callControlId,
      direction: direction.toLowerCase(),
      from: fromPhone || null,
      to: toPhone || null,
      matchedLeadId: numericLeadId,
    },
    processingStatus: 'RECEIVED',
  });
  const durableVoiceEventId = eventId || `${eventType}_${callControlId}`;

  if (
    eventRecord?.duplicate &&
    ['PROCESSED', 'UNMATCHED_LEAD', 'IGNORED'].includes(
      String(eventRecord.processingStatus || '').toUpperCase()
    )
  ) {
    return {
      statusCode: 200,
      body: {
        success: true,
        received: true,
        duplicate: true,
        eventType,
        callControlId,
        matchedLeadId: numericLeadId,
      },
    };
  }
  if (eventId) {
    processedVoiceEventIds.add(eventId);
  }

  let savedCall: VoiceCallRecordState;

  if (eventType === 'call.initiated') {
    savedCall = await upsertVoiceCallRecord({
      externalCallId: callControlId,
      leadId: numericLeadId,
      phone: prospectPhone || 'Unknown',
      direction,
      status: 'Initiating',
      startedAt: callPayload.start_time ? new Date(callPayload.start_time) : new Date(),
    });
    if (direction === 'Inbound') {
      // MCA-036: org by called number, lead by caller, Sophia-online
      // vs IVR/voicemail fallback. Failure here must not lose the
      // webhook ack; the decision is logged inside the service.
      await handleInboundCallInitiated({
        callControlId,
        callSessionId: callPayload.call_session_id || null,
        callLegId: callPayload.call_leg_id || null,
        fromNumber: fromPhone || null,
        toNumber: toPhone || null,
        eventId: eventId || null,
        // Batch D: SIP-trunk indications read defensively from the
        // payload (fields/headers); shape to verify in Telnyx portal.
        sip: extractSipSignal(callPayload),
        payload: callPayload,
      }).catch((err: any) =>
        console.warn('[Voice Webhook] inbound routing warning:', err?.message || err)
      );
    }
  } else if (eventType === 'call.answered') {
    const answeredAt = new Date();
    savedCall = await upsertVoiceCallRecord({
      externalCallId: callControlId,
      leadId: numericLeadId,
      phone: prospectPhone || 'Unknown',
      direction,
      status: 'Answered',
      startedAt: callPayload.start_time ? new Date(callPayload.start_time) : answeredAt,
    });
    if (numericLeadId) {
      await markDbLeadContacted(numericLeadId, {
        channel: 'Call',
        timestamp: answeredAt.toISOString(),
        reason: 'Telnyx voice call answered',
      }).catch(() => null);
      await logVoiceActivity({
        leadId: numericLeadId,
        activityType: 'call_connected',
        title: `${direction} Call Answered`,
        description: `Call connected with ${prospectPhone || 'prospect'}.`,
        metadata: { callControlId, direction },
      });
    }
  } else if (eventType === 'call.hangup') {
    const durationSeconds = computeDurationSeconds(callPayload);
    const hangupCause = String(
      callPayload.hangup_cause || callPayload.cause ||
      callPayload.hangup_reason || callPayload.sip_reason || 'NORMAL_CLEARING'
    );
    const failed = isFailedHangupCause(hangupCause);
    const status = failed ? 'Failed' : 'Completed';
    const endedAt = callPayload.end_time ? new Date(callPayload.end_time) : new Date();
    savedCall = await upsertVoiceCallRecord({
      externalCallId: callControlId,
      leadId: numericLeadId,
      phone: prospectPhone || 'Unknown',
      direction,
      status,
      durationSeconds,
      callOutcome: hangupCause,
      endedAt,
    });
    await logVoiceActivity({
      leadId: numericLeadId,
      activityType: 'call_completed',
      title: `${direction} Call ${status} (${durationSeconds}s)`,
      description: `Hangup cause: ${hangupCause}.`,
      metadata: { callControlId, durationSeconds, hangupCause, status },
    });
    if (direction === 'Inbound') {
      await handleInboundHangup({
        callControlId, durationSeconds, hangupCause,
        // Batch D: SIP response code (480/486/408/503...) + trunk
        // signal, read defensively; drives missed-call handling.
        sipResponseCode: extractSipResponseCode(callPayload),
        sip: extractSipSignal(callPayload),
        payload: callPayload,
      }).catch((err: any) =>
        console.warn('[Voice Webhook] inbound hangup warning:', err?.message || err)
      );
    }
  } else if (
    eventType === 'call.recording.saved' ||
    eventType === 'call.recording.completed' ||
    eventType === 'call.recording.failed'
  ) {
    const recordingUrl =
      callPayload.recording_urls?.mp3 ||
      callPayload.recording_urls?.wav ||
      callPayload.public_recording_urls?.mp3 ||
      callPayload.public_recording_urls?.wav ||
      callPayload.recording_url ||
      '';
    savedCall = await upsertVoiceCallRecord({
      externalCallId: callControlId,
      leadId: numericLeadId,
      phone: prospectPhone || 'Unknown',
      direction,
      recordingUrl: recordingUrl ? String(recordingUrl) : undefined,
      recordingStatus:
        eventType === 'call.recording.failed'
          ? 'Not Available'
          : recordingUrl
            ? 'Available'
            : 'Not Available',
    });
    // MCA-035 (user override): store recording METADATA/REFERENCES
    // only in call_recordings — Telnyx holds the audio; the payload's
    // recording_urls are deliberately not copied into the new table.
    // Org comes from the matched lead; an unmatched recording is not
    // assigned to a guessed tenant (the durable webhook event above
    // remains the replayable record).
    const recordingOrgId =
      matchedLead?.organizationId != null && Number(matchedLead.organizationId) > 0
        ? Number(matchedLead.organizationId)
        : savedCall.organizationId != null && Number(savedCall.organizationId) > 0
          ? Number(savedCall.organizationId)
          : null;
    if (eventType !== 'call.recording.failed') {
      // MCA-036 voicemail: metadata row + callback task (idempotent;
      // also covers a recording arriving after a SIP no-answer).
      await handleInboundRecordingSaved({
        callControlId,
        telnyxRecordingId:
          callPayload.recording_id || callPayload.recordingId || null,
        durationSeconds: computeDurationSeconds(callPayload) || null,
      }).catch((err: any) =>
        console.warn('[Voice Webhook] inbound voicemail warning:', err?.message || err)
      );
    }
    if (recordingOrgId && numericLeadId) {
      await ingestRecordingWebhook({
        organizationId: recordingOrgId,
        leadId: numericLeadId,
        callId: isDbConfigured && savedCall.id ? savedCall.id : null,
        eventType,
        eventId: eventId || null,
        payload: { ...callPayload, call_control_id: callControlId },
        clientState,
        direction,
        fromNumber: fromPhone || null,
        toNumber: toPhone || null,
      }).catch((err: any) =>
        console.warn('[Voice Webhook] recording metadata ingest warning:', err?.message || err)
      );
    }
  } else if (eventType === 'call.gather.ended') {
    // MCA-036 IVR digit (documented gather_using_speak webhook).
    savedCall = await upsertVoiceCallRecord({
      externalCallId: callControlId,
      leadId: numericLeadId,
      phone: prospectPhone || 'Unknown',
      direction,
    });
    await handleInboundGatherEnded({
      callControlId,
      digits: String(
        callPayload.digits ?? callPayload.gather_result ??
        callPayload.dtmf ?? callPayload.result ?? ''
      ) || null,
    }).catch((err: any) =>
      console.warn('[Voice Webhook] inbound gather warning:', err?.message || err)
    );
  } else if (eventType === 'call.machine.detection.ended') {
    // MCA-038/042 AMD classification + policy (unknown never human).
    savedCall = await upsertVoiceCallRecord({
      externalCallId: callControlId,
      leadId: numericLeadId,
      phone: prospectPhone || 'Unknown',
      direction,
    });
    await handleDialerAmd({
      providerCallId: callControlId,
      payload: callPayload,
    }).catch((err: any) =>
      console.warn('[Voice Webhook] AMD warning:', err?.message || err)
    );
  } else {
    // call.transcription.saved
    const transcript = String(
      callPayload.transcription_data?.transcript || callPayload.transcript || ''
    ).trim();
    savedCall = await upsertVoiceCallRecord({
      externalCallId: callControlId,
      leadId: numericLeadId,
      phone: prospectPhone || 'Unknown',
      direction,
      transcript: transcript || undefined,
      transcriptStatus: transcript ? 'COMPLETED' : 'NONE',
    });
    if (transcript && isDbConfigured && db && savedCall.id) {
      try {
        await db.insert(schema.callTranscripts).values({
          organizationId:
            savedCall.organizationId != null && Number(savedCall.organizationId) > 0
              ? Number(savedCall.organizationId)
              : await resolveLeadOrganizationId(numericLeadId),
          callId: savedCall.id,
          speaker: 'Call Recording',
          text: transcript,
          confidence: String(callPayload.transcription_data?.confidence ?? '0.95'),
        });
      } catch (err: any) {
        console.warn('[Voice Webhook] call_transcripts insert skipped:', err?.message || err);
      }
    }
  }

  await updateDbWebhookEventStatus({
    externalEventId: durableVoiceEventId,
    processingStatus: numericLeadId ? 'PROCESSED' : 'UNMATCHED_LEAD',
  }).catch(() => null);

  return {
    statusCode: 200,
    body: {
      success: true,
      received: true,
      eventType,
      callControlId,
      callId: savedCall.id,
      matchedLeadId: numericLeadId,
      status: savedCall.status,
    },
  };
}

export async function handleTelnyxVoiceWebhook(req: Request, res: Response) {
  // Provider webhook: no authenticated tenant. Service RLS context for
  // pre-routing bookkeeping; rows are org-stamped from the matched lead
  // and app-level filtering is preserved.
  return runWithServiceContext(() => handleTelnyxVoiceWebhookInner(req, res));
}

async function handleTelnyxVoiceWebhookInner(req: Request, res: Response) {
  try {
    let payload: any = req.body;
    if (Buffer.isBuffer(payload)) {
      payload = JSON.parse(payload.toString('utf8'));
    } else if (typeof payload === 'string') {
      payload = JSON.parse(payload);
    }

    const result = await processTelnyxVoiceWebhookPayload(payload);
    return res.status(result.statusCode).json(result.body);
  } catch (err: any) {
    console.error('[Voice Webhook] Processing error:', err?.message || err);
    return res.status(400).json({ error: 'Invalid voice webhook payload' });
  }
}
