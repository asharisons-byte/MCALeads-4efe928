/**
 * Power dialer + dispositions (Sprint 5 batch A, MCA-038).
 *
 * Queue is built from a segment/smart list or explicit lead ids and
 * executed on the Sprint 2 durable job queue (job type
 * 'power_dialer'). EVERY dial re-checks, immediately before dialling:
 * consent (voice, with the same sms-evidence fallback as
 * /api/ai-calls/start), compliance gate (quiet hours in the lead's
 * timezone, frequency/attempt caps, AI + recording disclosure), plan
 * usage cap (aiCallsPerMonth), number-pool selection (MCA-037,
 * fail-closed when all numbers are quarantined/flagged/capped),
 * session running + agent-ready, and the concurrency cap
 * (abandonment guardrail: never dial more lines than agents ready to
 * take them; no auto-dial without gates + agent ready).
 *
 * Dialling itself goes through the existing Sophia backend shape
 * (POST {AI_BACKEND_URL}/api/outbound/call with WEBAPP_SECRET header,
 * as in server.ts / telephony-server.ts). Unconfigured backend =
 * blocked item, never a simulated call. The selected pool number is
 * passed as fromNumber and recorded; the backend must honour it for
 * caller-ID rotation to take effect (stated in the API response).
 *
 * AMD: call.machine.detection.ended webhooks classify human/machine/
 * fax/unknown (unknown is never treated as human) and move machine
 * answers to wrap-up so they do not occupy an agent slot as a
 * "connected" call. Wrap-up dispositions use the shared taxonomy and
 * are reportable per session/org; do_not_call / wrong_number also
 * revoke voice consent so future gates block the number.
 */
import {
  checkOutboundConsentGate,
  getDbLeadById,
  normalizePhoneToE164,
  recordContactConsent,
} from '../db/repository.js';
import {
  getContactFrequencyCounts,
} from '../db/sprint2Repository.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import type { OutboundJob } from './jobQueue.js';
import {
  getDialerQueueItem,
  getDialerSession,
  insertCallDispositionRecord,
  insertDialerQueueItem,
  insertDialerSession,
  listCallDispositionRecords,
  listDialerQueueItems,
  listDialerSessions,
  listSophiaAgents,
  findDialerItemsByProviderCallIdServiceLookup,
  updateDialerQueueItem,
  updateDialerSession,
  type DialerQueueItem,
  type DialerSession,
} from '../db/callingRepository.js';
import {
  resolveLeadAudience,
  resolveSegmentAudience,
  type NormalizedLead,
} from './leadManagementService.js';
import {
  checkComplianceGate,
  complianceConfigFromEnv,
  complianceGateEnforced,
  timezoneForLead,
} from './complianceGate.js';
import { normalizeE164 } from './senderRegistry.js';
import {
  auditComplianceBypass, consentExemptionApplies, exemptionsFor, resolveActorCompliance,
} from './userComplianceOverrides.js';
import { selectPoolNumber } from './numberPoolService.js';
import { isAgentOnline } from './inboundVoiceService.js';
import { applyAmdPolicy } from './callQualityService.js';
import { activeSophiaConfig } from './sophiaConfigService.js';
import { checkUsageCap, meterAiCall, USAGE_METRICS } from './usageMetering.js';
import {
  auditCalling,
  callingBad,
  callingConflict,
  callingNotFound,
  callingConfigFromEnv,
  classifyAmd,
  readDegradingCalling,
  SUPPRESSING_DISPOSITIONS,
  validateDisposition,
  CALL_DISPOSITIONS,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';

export const MAX_DIALER_QUEUE = 2_000;

// Test seam: mocked Sophia backend fetch (no real calls in tests).
let fetchOverride: typeof fetch | null = null;
export function __setDialerFetchForTest(fn: typeof fetch | null) {
  fetchOverride = fn;
}
const doFetch = (input: any, init?: any) => (fetchOverride || fetch)(input, init);

function publicSession(session: DialerSession, items: DialerQueueItem[]) {
  const counts: Record<string, number> = {};
  const dispositions: Record<string, number> = {};
  for (const item of items) {
    counts[item.status] = (counts[item.status] ?? 0) + 1;
    if (item.disposition) {
      dispositions[item.disposition] = (dispositions[item.disposition] ?? 0) + 1;
    }
  }
  const total = items.length;
  const done = (counts.completed ?? 0) + (counts.blocked ?? 0) +
    (counts.failed ?? 0) + (counts.cancelled ?? 0) + (counts.skipped ?? 0);
  return {
    id: session.id, name: session.name, status: session.status,
    audienceType: session.audienceType, segmentId: session.segmentId,
    leadIds: session.leadIds ?? [], poolId: session.poolId,
    concurrencyCap: session.concurrencyCap, agentReady: session.agentReady,
    progress: { total, done, remaining: total - done, counts, dispositions },
    startedAt: session.startedAt?.toISOString() ?? null,
    pausedAt: session.pausedAt?.toISOString() ?? null,
    completedAt: session.completedAt?.toISOString() ?? null,
    cancelledAt: session.cancelledAt?.toISOString() ?? null,
    createdAt: session.createdAt?.toISOString() ?? null,
  };
}

function publicItem(item: DialerQueueItem) {
  return {
    id: item.id, sessionId: item.sessionId, leadId: item.leadId,
    phoneE164: item.phoneE164, status: item.status,
    blockCode: item.blockCode, blockReason: item.blockReason,
    jobId: item.jobId, poolMemberId: item.poolMemberId,
    fromNumber: item.fromNumber, disposition: item.disposition,
    dispositionNote: item.dispositionNote, amdResult: item.amdResult,
    sophiaConfigVersion: item.sophiaConfigVersion ?? null,
    providerCallId: item.providerCallId, attempts: item.attempts,
    dialedAt: item.dialedAt?.toISOString() ?? null,
    answeredAt: item.answeredAt?.toISOString() ?? null,
    completedAt: item.completedAt?.toISOString() ?? null,
  };
}

export async function listDialerSessionsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [sessions, items] = await Promise.all([
      listDialerSessions(organizationId),
      listDialerQueueItems(organizationId),
    ]);
    return sessions.map((s) =>
      publicSession(s, items.filter((i) => i.sessionId === s.id))
    );
  }, [] as ReturnType<typeof publicSession>[]);
  return {
    storeAvailable,
    sessions: data,
    dispositions: [...CALL_DISPOSITIONS],
    note:
      'No auto-dial without consent/compliance/plan gates, a ready agent ' +
      'and concurrency headroom. Blocked items carry the gate reason.',
  };
}

export async function getDialerSessionView(organizationId: number, id: number) {
  const session = await getDialerSession(organizationId, id);
  if (!session) throw callingNotFound('Dialer session');
  const items = await listDialerQueueItems(organizationId, id);
  return {
    session: publicSession(session, items),
    items: items.map(publicItem),
  };
}

function leadPhone(lead: NormalizedLead): string | null {
  const raw = lead.raw?.phoneE164 || lead.raw?.phone || null;
  return raw ? normalizeE164(String(raw)) || normalizePhoneToE164(String(raw)) : null;
}

export async function createDialerSession(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const name = String(input?.name || '').trim();
  if (!name || name.length > 120) throw callingBad('Session name is required (max 120 characters)');
  const audienceType = String(input?.audienceType || (input?.segmentId ? 'segment' : 'lead_ids'));
  if (!['segment', 'lead_ids'].includes(audienceType)) {
    throw callingBad('audienceType must be segment or lead_ids');
  }
  const config = callingConfigFromEnv();
  const concurrencyCapRaw = Number(input?.concurrencyCap ?? 1);
  if (!Number.isFinite(concurrencyCapRaw) || concurrencyCapRaw < 1) {
    throw callingBad('concurrencyCap must be at least 1');
  }
  const concurrencyCap = Math.min(
    Math.floor(concurrencyCapRaw), config.dialerMaxConcurrency
  );

  let leads: NormalizedLead[] = [];
  let segmentId: number | null = null;
  let truncated = false;
  let missingIds: string[] = [];
  if (audienceType === 'segment') {
    segmentId = Number(input?.segmentId);
    if (!Number.isFinite(segmentId) || segmentId <= 0) {
      throw callingBad('segmentId is required for a segment audience');
    }
    const resolved = await resolveSegmentAudience(organizationId, actor, segmentId);
    leads = resolved.leads;
    truncated = resolved.truncated;
  } else {
    const leadIds = Array.isArray(input?.leadIds) ? input.leadIds : [];
    if (leadIds.length === 0) throw callingBad('leadIds is required for a lead_ids audience');
    const resolved = await resolveLeadAudience(organizationId, actor, leadIds);
    leads = resolved.leads;
    missingIds = resolved.missingIds;
  }
  if (leads.length === 0) {
    throw callingBad('Audience resolved to zero leads visible to you', 'DIALER_EMPTY_AUDIENCE');
  }
  if (leads.length > MAX_DIALER_QUEUE) {
    throw callingBad(
      `Audience has ${leads.length} leads; dialer queue ceiling is ${MAX_DIALER_QUEUE}`,
      'DIALER_AUDIENCE_TOO_LARGE'
    );
  }

  const session = await insertDialerSession({
    id: null, organizationId, name, status: 'draft',
    audienceType: audienceType as DialerSession['audienceType'],
    segmentId,
    leadIds: leads.map((l) => l.id),
    poolId: input?.poolId != null ? Number(input.poolId) : null,
    concurrencyCap, agentReady: false,
    createdByUserId: actor.userId,
    startedAt: null, pausedAt: null, completedAt: null, cancelledAt: null,
    createdAt: null, updatedAt: null,
  });
  if (!session) throw callingConflict('Dialer session could not be created', 'DIALER_CREATE_FAILED');

  const items: DialerQueueItem[] = [];
  for (const lead of leads) {
    const item = await insertDialerQueueItem({
      id: null, organizationId, sessionId: session.id!, leadId: lead.id,
      phoneE164: leadPhone(lead), status: 'queued',
      blockCode: null, blockReason: null, jobId: null,
      poolMemberId: null, fromNumber: null, disposition: null,
      dispositionNote: null, amdResult: null, sophiaConfigVersion: null,
      providerCallId: null,
      attempts: 0, queuedAt: new Date(), dialedAt: null,
      answeredAt: null, completedAt: null,
      idempotencyKey: `dialer:${session.id}:${lead.id}`,
      createdAt: null, updatedAt: null,
    });
    if (item) items.push(item);
  }
  await auditCalling(organizationId, actor, ctx, 'dialer.session_create',
    'dialer_session', String(session.id), 'success', null,
    { name, audienceType, queued: items.length, poolId: session.poolId, concurrencyCap });
  return {
    session: publicSession(session, items),
    queued: items.length, truncated, missingIds,
  };
}

async function requireSession(organizationId: number, id: number) {
  const session = await getDialerSession(organizationId, id);
  if (!session) throw callingNotFound('Dialer session');
  return session;
}

export async function startDialerSession(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number, input: any
) {
  const session = await requireSession(organizationId, id);
  if (!['draft', 'paused'].includes(session.status)) {
    throw callingConflict(
      `Session is ${session.status}; only draft/paused sessions can start`,
      'DIALER_SESSION_STATE'
    );
  }
  const agentReady = input?.agentReady === true;
  if (!agentReady) {
    await auditCalling(organizationId, actor, ctx, 'dialer.session_start',
      'dialer_session', String(id), 'denied', 'AGENT_NOT_READY');
    throw callingConflict(
      'An agent must be ready before dialling (agentReady=true). No auto-dial without a ready agent.',
      'AGENT_NOT_READY'
    );
  }
  const items = await listDialerQueueItems(organizationId, id);
  // Durable jobs per queued item (idempotent enqueue).
  const store = getJobStore();
  let enqueued = 0;
  for (const item of items.filter((i) => i.status === 'queued')) {
    const { job, duplicate } = await store.enqueue({
      organizationId, jobType: 'power_dialer',
      idempotencyKey: item.idempotencyKey,
      payload: { dialerSessionId: id, dialerItemId: item.id, leadId: item.leadId },
      campaignId: `dialer:${id}`,
      leadId: item.leadId,
      createdByUserId: actor.userId,
    });
    if (!duplicate) enqueued += 1;
    if (item.jobId !== job.id) {
      await updateDialerQueueItem(organizationId, item.id!, { jobId: job.id });
    }
  }
  const updated = await updateDialerSession(organizationId, id, {
    status: 'running', agentReady: true,
    startedAt: session.startedAt ?? new Date(), pausedAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'dialer.session_start',
    'dialer_session', String(id), 'success', null, { enqueued });
  const freshItems = await listDialerQueueItems(organizationId, id);
  return { session: publicSession(updated!, freshItems), enqueued };
}

export async function pauseDialerSession(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const session = await requireSession(organizationId, id);
  if (session.status !== 'running') {
    throw callingConflict(`Session is ${session.status}; only running sessions can pause`, 'DIALER_SESSION_STATE');
  }
  await getJobStore().setCampaignStatus(organizationId, `dialer:${id}`, 'PAUSED').catch(() => 0);
  const updated = await updateDialerSession(organizationId, id, {
    status: 'paused', agentReady: false, pausedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'dialer.session_pause', 'dialer_session', String(id));
  const items = await listDialerQueueItems(organizationId, id);
  return { session: publicSession(updated!, items) };
}

export async function cancelDialerSession(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const session = await requireSession(organizationId, id);
  if (['completed', 'cancelled'].includes(session.status)) {
    throw callingConflict(`Session is already ${session.status}`, 'DIALER_SESSION_STATE');
  }
  await getJobStore().setCampaignStatus(organizationId, `dialer:${id}`, 'CANCELLED').catch(() => 0);
  const items = await listDialerQueueItems(organizationId, id);
  for (const item of items.filter((i) => i.status === 'queued')) {
    await updateDialerQueueItem(organizationId, item.id!, {
      status: 'cancelled', completedAt: new Date(),
    });
  }
  const updated = await updateDialerSession(organizationId, id, {
    status: 'cancelled', agentReady: false, cancelledAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'dialer.session_cancel', 'dialer_session', String(id));
  const fresh = await listDialerQueueItems(organizationId, id);
  return { session: publicSession(updated!, fresh) };
}

export async function setDialerAgentReady(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number, input: any
) {
  await requireSession(organizationId, id);
  const agentReady = input?.agentReady === true;
  const updated = await updateDialerSession(organizationId, id, { agentReady });
  await auditCalling(organizationId, actor, ctx, 'dialer.agent_ready',
    'dialer_session', String(id), 'success', null, { agentReady });
  const items = await listDialerQueueItems(organizationId, id);
  return { session: publicSession(updated!, items) };
}

// ---------------------------------------------------------------------------
// Per-lead gate evaluation + dial execution (job handler + advance)
// ---------------------------------------------------------------------------

export interface DialGateResult {
  allowed: boolean;
  code: string;
  reason: string;
  fromNumber?: string | null;
  poolMemberId?: number | null;
}

export async function evaluateDialGates(params: {
  organizationId: number;
  session: DialerSession;
  item: DialerQueueItem;
  actor: CallingActor;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<DialGateResult> {
  const now = params.now ?? new Date();
  const env = params.env ?? process.env;
  const { organizationId, session, item } = params;

  if (session.status !== 'running') {
    return { allowed: false, code: 'SESSION_NOT_RUNNING', reason: `Session is ${session.status}` };
  }
  if (!session.agentReady) {
    return { allowed: false, code: 'AGENT_NOT_READY', reason: 'No agent is marked ready; not dialling' };
  }
  const items = await listDialerQueueItems(organizationId, session.id!);
  const inFlight = items.filter((i) =>
    ['dialing', 'answered', 'wrap_up'].includes(i.status)
  ).length;
  if (inFlight >= session.concurrencyCap) {
    return {
      allowed: false, code: 'CONCURRENCY_CAP',
      reason: `${inFlight} call(s) already in flight (cap ${session.concurrencyCap}); abandonment guardrail holds the next dial`,
    };
  }
  if (!item.phoneE164) {
    return { allowed: false, code: 'NO_PHONE', reason: 'Lead has no dialable phone number' };
  }
  const lead: any = await getDbLeadById(item.leadId).catch(() => null);
  if (!lead || lead.deletedAt || Number(lead.organizationId ?? organizationId) !== organizationId) {
    return { allowed: false, code: 'LEAD_NOT_FOUND', reason: 'Lead not found in this organisation' };
  }
  if (lead.doNotContact || lead.rawPayload?.do_not_contact === true) {
    return { allowed: false, code: 'DO_NOT_CONTACT', reason: 'Lead is marked do-not-contact' };
  }

  // Consent: voice first, sms evidence fallback (same as AI calls).
  const voiceGate = await checkOutboundConsentGate({
    phone: item.phoneE164, organizationId, channel: 'voice', lead,
  });
  const consentGate =
    voiceGate.allowed || voiceGate.code === 'OPTED_OUT'
      ? voiceGate
      : await checkOutboundConsentGate({
          phone: item.phoneE164, organizationId, channel: 'sms', lead,
        });
  const userCompliance = await resolveActorCompliance(organizationId, params.actor.userId);
  const consentExempt = !consentGate.allowed && userCompliance &&
    consentExemptionApplies(userCompliance.enforced, 'voice', consentGate.code);
  if (!consentGate.allowed && !consentExempt) {
    return {
      allowed: false,
      code: consentGate.code || 'CONSENT_REQUIRED',
      reason: consentGate.reason || 'No consent record for this recipient',
    };
  }

  // Compliance: quiet hours / frequency / disclosure (when enforced;
  // in production it is enforced by default).
  if (complianceGateEnforced(env)) {
    const counts = await getContactFrequencyCounts({
      organizationId, phoneE164: item.phoneE164, channel: 'voice', now,
    });
    const compliance = checkComplianceGate(
      {
        channel: 'voice', now,
        leadTimezone: timezoneForLead(lead || {}),
        ...counts,
        isAiGenerated: true, aiDisclosureIncluded: true,
        recordingPlanned: true, recordingDisclosureIncluded: true,
        exemptions: userCompliance ? exemptionsFor(userCompliance.enforced, 'voice') : undefined,
      },
      complianceConfigFromEnv(env)
    );
    if (!compliance.allowed) {
      return { allowed: false, code: compliance.code, reason: compliance.reason };
    }
  }

  if (userCompliance) {
    await auditComplianceBypass({
      organizationId, actorUserId: params.actor.userId,
      actorEmail: params.actor.email, actorRole: params.actor.role,
      channel: 'voice', resourceId: String(item.leadId),
      flagsUsed: userCompliance.exemptFlags.filter((f) => f.startsWith('call')),
    });
  }
  // Plan usage cap (aiCallsPerMonth), audited denial inside check.
  const cap = await checkUsageCap({
    organizationId, metric: USAGE_METRICS.AI_CALL_MINUTE, units: 1,
    actor: { userId: params.actor.userId, actorEmail: params.actor.email, actorRole: params.actor.role },
  });
  if (!cap.allowed) {
    return { allowed: false, code: cap.code, reason: cap.reason };
  }

  // Sophia backend must be configured AND (when agents are registered)
  // a home-PC agent must be online — otherwise the dial would go
  // nowhere. Fail closed, never simulate.
  const config = callingConfigFromEnv(env);
  if (!config.aiBackendUrl) {
    return {
      allowed: false, code: 'AI_BACKEND_NOT_CONFIGURED',
      reason: 'AI calling backend is not configured (AI_BACKEND_URL); not dialling',
    };
  }
  const agents = await listSophiaAgents(organizationId).catch(() => []);
  if (agents.length > 0 && !agents.some((a) => isAgentOnline(a, now, config.heartbeatFreshSeconds))) {
    return {
      allowed: false, code: 'SOPHIA_AGENT_OFFLINE',
      reason: 'Sophia home-PC agent is offline (no fresh heartbeat); not dialling',
    };
  }

  // Number pool selection (fail-closed when all quarantined etc.).
  if (session.poolId != null) {
    const selection = await selectPoolNumber({
      organizationId, poolId: session.poolId,
      destinationE164: item.phoneE164, now,
    });
    if (!selection.allowed) {
      return { allowed: false, code: selection.code, reason: selection.reason };
    }
    return {
      allowed: true, code: 'OK', reason: selection.reason,
      fromNumber: selection.member!.phoneE164,
      poolMemberId: selection.member!.id,
    };
  }
  return { allowed: true, code: 'OK', reason: 'All dial gates passed', fromNumber: null, poolMemberId: null };
}

export async function executeDialerItem(params: {
  organizationId: number;
  sessionId: number;
  itemId: number;
  actor: CallingActor;
  ctx?: CallingCtx;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<{ item: DialerQueueItem; gate: DialGateResult; dialed: boolean }> {
  const env = params.env ?? process.env;
  const session = await requireSession(params.organizationId, params.sessionId);
  const item = await getDialerQueueItem(params.organizationId, params.itemId);
  if (!item || item.sessionId !== params.sessionId) throw callingNotFound('Dialer queue item');
  if (item.status !== 'queued') {
    return {
      item, dialed: false,
      gate: { allowed: false, code: 'ITEM_NOT_QUEUED', reason: `Item is ${item.status}` },
    };
  }
  const gate = await evaluateDialGates({
    organizationId: params.organizationId, session, item,
    actor: params.actor, now: params.now, env,
  });
  if (!gate.allowed) {
    // Concurrency/agent/session holds are transient: keep the item
    // queued for the next advance instead of terminally blocking it.
    const transient = ['CONCURRENCY_CAP', 'AGENT_NOT_READY', 'SESSION_NOT_RUNNING'].includes(gate.code);
    const updated = transient
      ? item
      : (await updateDialerQueueItem(params.organizationId, item.id!, {
          status: 'blocked', blockCode: gate.code, blockReason: gate.reason,
          completedAt: new Date(),
        })) ?? item;
    await auditCalling(params.organizationId, params.actor,
      params.ctx ?? { ip: null, userAgent: null },
      'dialer.dial', 'dialer_queue_item', String(item.id),
      'denied', `${gate.code}: ${gate.reason}`,
      { sessionId: session.id, leadId: item.leadId });
    return { item: updated, gate, dialed: false };
  }

  const config = callingConfigFromEnv(env);
  const lead: any = await getDbLeadById(item.leadId).catch(() => null);
  // MCA-041: stamp the active published Sophia config version.
  const sophiaConfig = await activeSophiaConfig(params.organizationId).catch(() => null);
  const dialing = await updateDialerQueueItem(params.organizationId, item.id!, {
    status: 'dialing', attempts: item.attempts + 1, dialedAt: new Date(),
    fromNumber: gate.fromNumber ?? null, poolMemberId: gate.poolMemberId ?? null,
    sophiaConfigVersion: sophiaConfig?.version ?? null,
    blockCode: null, blockReason: null,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await doFetch(`${config.aiBackendUrl}/api/outbound/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env.WEBAPP_SECRET ? { 'X-MCA-Secret': env.WEBAPP_SECRET } : {}),
      },
      body: JSON.stringify({
        leadPhone: item.phoneE164,
        leadId: item.leadId,
        serialNo: lead?.leadId || String(item.leadId),
        leadName: lead?.contactName || lead?.businessName || '',
        // Pool caller-ID: recorded on the item; the Sophia backend
        // must honour fromNumber for rotation to take effect.
        ...(gate.fromNumber ? { fromNumber: gate.fromNumber } : {}),
        dialerSessionId: session.id,
        dialerItemId: item.id,
        sophiaConfigVersion: sophiaConfig?.version ?? null,
        disclosureRequired: sophiaConfig?.disclosureRequired ?? true,
        disclosureScript: sophiaConfig?.disclosureScript ?? null,
      }),
      signal: controller.signal,
    });
    const data: any = await res.json().catch(() => ({}));
    const providerCallId = data?.callControlId || data?.call_control_id || null;
    if (res.ok && providerCallId) {
      const updated = await updateDialerQueueItem(params.organizationId, item.id!, {
        status: 'dialing', providerCallId: String(providerCallId),
      });
      await meterAiCall({
        organizationId: params.organizationId,
        callControlId: String(providerCallId),
        actor: { userId: params.actor.userId, actorEmail: params.actor.email, actorRole: params.actor.role },
      }).catch(() => null);
      await auditCalling(params.organizationId, params.actor,
        params.ctx ?? { ip: null, userAgent: null },
        'dialer.dial', 'dialer_queue_item', String(item.id), 'success', null,
        { sessionId: session.id, leadId: item.leadId, fromNumber: gate.fromNumber, providerCallId });
      return { item: updated ?? dialing!, gate, dialed: true };
    }
    const ambiguous = res.status >= 500 || res.ok;
    const updated = await updateDialerQueueItem(params.organizationId, item.id!, {
      status: ambiguous ? 'wrap_up' : 'failed',
      blockCode: ambiguous ? 'DIAL_OUTCOME_UNKNOWN' : 'DIAL_REJECTED',
      blockReason: ambiguous
        ? `Backend HTTP ${res.status} without a confirmed call id; outcome unknown, not redialling automatically`
        : `Backend rejected the dial (HTTP ${res.status})`,
      completedAt: ambiguous ? null : new Date(),
    });
    await auditCalling(params.organizationId, params.actor,
      params.ctx ?? { ip: null, userAgent: null },
      'dialer.dial', 'dialer_queue_item', String(item.id), 'failed',
      updated?.blockReason ?? null, { sessionId: session.id, leadId: item.leadId });
    return { item: updated ?? dialing!, gate, dialed: false };
  } catch (err: any) {
    const updated = await updateDialerQueueItem(params.organizationId, item.id!, {
      status: 'wrap_up', blockCode: 'DIAL_OUTCOME_UNKNOWN',
      blockReason: `Dial outcome unconfirmed: ${err?.message || err}; not redialling automatically`,
    });
    return { item: updated ?? dialing!, gate, dialed: false };
  } finally {
    clearTimeout(timer);
    await maybeCompleteSession(params.organizationId, session.id!);
  }
}

async function maybeCompleteSession(organizationId: number, sessionId: number) {
  const session = await getDialerSession(organizationId, sessionId).catch(() => null);
  if (!session || session.status !== 'running') return;
  const items = await listDialerQueueItems(organizationId, sessionId);
  const open = items.some((i) =>
    ['queued', 'dialing', 'answered', 'wrap_up'].includes(i.status)
  );
  if (!open && items.length > 0) {
    await updateDialerSession(organizationId, sessionId, {
      status: 'completed', agentReady: false, completedAt: new Date(),
    }).catch(() => null);
  }
}

/** Advance: dial queued items while concurrency headroom exists. */
export async function advanceDialerSession(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const session = await requireSession(organizationId, id);
  if (session.status !== 'running') {
    throw callingConflict(`Session is ${session.status}; start it before advancing`, 'DIALER_SESSION_STATE');
  }
  if (!session.agentReady) {
    throw callingConflict('No agent is marked ready; not dialling', 'AGENT_NOT_READY');
  }
  const results: Array<{ itemId: number; dialed: boolean; code: string; reason: string }> = [];
  for (;;) {
    const items = await listDialerQueueItems(organizationId, id);
    const inFlight = items.filter((i) =>
      ['dialing', 'answered', 'wrap_up'].includes(i.status)
    ).length;
    if (inFlight >= session.concurrencyCap) break;
    const next = items.find((i) => i.status === 'queued');
    if (!next) break;
    const result = await executeDialerItem({
      organizationId, sessionId: id, itemId: next.id!, actor, ctx,
    });
    results.push({
      itemId: next.id!, dialed: result.dialed,
      code: result.gate.code, reason: result.gate.reason,
    });
    if (!result.dialed && result.item.status === 'queued') break; // transient hold
  }
  await maybeCompleteSession(organizationId, id);
  const freshSession = await requireSession(organizationId, id);
  const freshItems = await listDialerQueueItems(organizationId, id);
  return {
    session: publicSession(freshSession, freshItems),
    items: freshItems.map(publicItem),
    advanced: results,
    note: session.poolId
      ? 'Pool caller-ID is passed to the Sophia backend as fromNumber and recorded per item; the backend must honour it for rotation to take effect.'
      : undefined,
  };
}

/** Durable-queue handler for job type 'power_dialer'. */
export async function powerDialerJobHandler(job: OutboundJob) {
  const payload: any = job.payload || {};
  const sessionId = Number(payload.dialerSessionId);
  const itemId = Number(payload.dialerItemId);
  if (!sessionId || !itemId) {
    const err: any = new Error('power_dialer job missing dialerSessionId/dialerItemId');
    err.terminal = true;
    throw err;
  }
  const session = await getDialerSession(job.organizationId, sessionId).catch(() => null);
  if (!session || session.status !== 'running' || !session.agentReady) {
    // Not an error: the session is paused/not ready. Complete the job
    // as a no-op hold; advancing the session re-checks gates. (The
    // queue item stays queued.)
    return {
      result: { held: true, reason: `Session ${session?.status ?? 'missing'} / agentReady=${session?.agentReady ?? false}` },
      providerRef: null,
    };
  }
  const result = await executeDialerItem({
    organizationId: job.organizationId, sessionId, itemId,
    actor: { userId: job.createdByUserId, email: null, role: 'system' },
  });
  return {
    result: {
      dialed: result.dialed, code: result.gate.code,
      reason: result.gate.reason, itemStatus: result.item.status,
    },
    providerRef: result.item.providerCallId ?? null,
  };
}

// ---------------------------------------------------------------------------
// AMD hook + wrap-up dispositions + reporting
// ---------------------------------------------------------------------------

export async function handleDialerAmd(params: {
  providerCallId: string;
  payload: any;
}): Promise<{ handled: boolean; amdResult?: string; itemId?: number; outcome?: any }> {
  const amdResult = classifyAmd(params.payload);
  // Provider call id is unique per dial; this is a service-context
  // webhook lookup, immediately re-scoped by the matched row's org.
  const item = (await findDialerItemsByProviderCallIdServiceLookup(
    params.providerCallId
  ).catch(() => [] as DialerQueueItem[]))[0];
  if (!item) return { handled: false, amdResult };
  // MCA-042: active-config AMD policy (hangup / voicemail-drop),
  // unknown never human, decision recorded honestly.
  const { patch, outcome } = await applyAmdPolicy({
    item, amdResult, providerCallId: params.providerCallId,
  });
  await updateDialerQueueItem(item.organizationId, item.id!, patch);
  await auditCalling(item.organizationId,
    { userId: null, email: null, role: 'system' }, { ip: null, userAgent: null },
    'dialer.amd', 'dialer_queue_item', String(item.id), 'success',
    `AMD result: ${amdResult} (${outcome.actionTaken})`,
    { providerCallId: params.providerCallId, policy: outcome.policy,
      voicemailDropStatus: outcome.voicemailDropStatus,
      configVersion: outcome.configVersion });
  return { handled: true, amdResult, itemId: item.id!, outcome };
}

export async function recordDialerDisposition(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  itemId: number, input: any
) {
  const item = await getDialerQueueItem(organizationId, itemId);
  if (!item) throw callingNotFound('Dialer queue item');
  if (['queued', 'blocked', 'cancelled'].includes(item.status)) {
    throw callingConflict(
      `Item is ${item.status}; dispositions are recorded at wrap-up after a dial attempt`,
      'DIALER_ITEM_STATE'
    );
  }
  const disposition = validateDisposition(input?.disposition);
  const note = String(input?.note || '').trim().slice(0, 2000) || null;
  const updated = await updateDialerQueueItem(organizationId, itemId, {
    status: 'completed', disposition, dispositionNote: note,
    completedAt: new Date(),
  });
  const dispositionRecord = await insertCallDispositionRecord({
    id: null, organizationId, leadId: item.leadId,
    inboundCallId: null, dialerItemId: itemId,
    disposition, note, recordedByUserId: actor.userId,
    recordedByLabel: actor.email, createdAt: null, updatedAt: null,
  });
  // MCA-050: appointment_booked queues calendar/connector sync +
  // meeting.booked webhook (lazy import avoids a module cycle; the
  // hook never throws into the disposition path and records honest
  // not_configured/failed outcomes in connector sync logs).
  let meetingSync: { calendarEventId: number | null; jobId: number | null } | null = null;
  if (disposition === 'appointment_booked') {
    try {
      const { onMeetingBooked } = await import('./connectorService.js');
      meetingSync = await onMeetingBooked({
        organizationId, leadId: item.leadId,
        dispositionRecordId: dispositionRecord?.id ?? null,
        sourceRef: `dialer-item-${itemId}`,
        note,
        startsAt: input?.meetingStartsAt ? new Date(input.meetingStartsAt) : undefined,
      });
    } catch (err: any) {
      console.error('[connectors] meeting-booked hook failed', err?.message || err);
    }
  }
  let consentRevoked = false;
  if (SUPPRESSING_DISPOSITIONS.has(disposition) && item.phoneE164) {
    consentRevoked = await recordContactConsent({
      phone: item.phoneE164, organizationId, channel: 'voice',
      status: 'revoked', source: `power_dialer_disposition:${disposition}`,
    } as any).catch(() => false);
  }
  await auditCalling(organizationId, actor, ctx, 'dialer.disposition',
    'dialer_queue_item', String(itemId), 'success', null,
    { disposition, leadId: item.leadId, consentRevoked });
  await maybeCompleteSession(organizationId, item.sessionId);
  return { item: publicItem(updated!), consentRevoked, meetingSync };
}

export async function dialerOutcomesReport(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [records, items, sessions] = await Promise.all([
      listCallDispositionRecords(organizationId),
      listDialerQueueItems(organizationId),
      listDialerSessions(organizationId),
    ]);
    const byDisposition: Record<string, number> = {};
    for (const r of records) {
      byDisposition[r.disposition] = (byDisposition[r.disposition] ?? 0) + 1;
    }
    const byBlockCode: Record<string, number> = {};
    for (const i of items.filter((x) => x.status === 'blocked' && x.blockCode)) {
      byBlockCode[i.blockCode!] = (byBlockCode[i.blockCode!] ?? 0) + 1;
    }
    const amd: Record<string, number> = {};
    for (const i of items.filter((x) => x.amdResult)) {
      amd[i.amdResult!] = (amd[i.amdResult!] ?? 0) + 1;
    }
    return {
      totalDispositions: records.length,
      byDisposition, byBlockCode, amd,
      sessions: sessions.length,
      queueItems: items.length,
    };
  }, {
    totalDispositions: 0, byDisposition: {}, byBlockCode: {}, amd: {},
    sessions: 0, queueItems: 0,
  });
  return { storeAvailable, ...data };
}

export { publicItem as publicDialerItem, publicSession as publicDialerSession };
