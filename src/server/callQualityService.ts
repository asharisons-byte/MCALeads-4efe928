/**
 * Call quality: AMD policy handling, human handoff queue, QA review
 * queue and cost-per-conversation (Sprint 5 batch B, MCA-042).
 * Disclosure enforcement/logging lives in sophiaConfigService
 * (recordDisclosure) and is applied at agent call-sync.
 *
 * AMD honesty: 'unknown' is NEVER treated as human. A machine result
 * follows the active Sophia config policy — hangup, or voicemail-drop
 * (speak the configured script, then hangup) — via documented Telnyx
 * Call Control actions. Without TELNYX_API_KEY no command is sent and
 * the decision records voicemail_drop_status='unavailable' instead of
 * pretending a message was left.
 *
 * Cost-per-conversation is computed ONLY from real metering
 * (usage_records) and operator-configured unit rates
 * (COST_PER_*_USD env). No rate configured = quantities only, cost
 * NULL with the reason stated. Nothing is estimated.
 */
import { getDbLeadById } from '../db/repository.js';
import { listUsageRecords, USAGE_METRICS } from '../db/usageRepository.js';
import {
  getHumanHandoffRequest,
  getInboundCall,
  getQaReview,
  insertAmdDecision,
  insertHumanHandoffRequest,
  insertQaReview,
  isUuidString,
  listAgentCallSyncs,
  listAmdDecisions,
  listHumanHandoffRequests,
  listInboundCalls,
  listQaReviews,
  updateHumanHandoffRequest,
  updateQaReview,
  type AmdDecision,
  type DialerQueueItem,
  type HumanHandoffRequest,
  type QaReview,
  type QaRubric,
} from '../db/callingRepository.js';
import {
  auditCalling,
  callingBad,
  callingConflict,
  callingNotFound,
  readDegradingCalling,
  type AmdResult,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';
import { activeSophiaConfig } from './sophiaConfigService.js';
import { sendCallControlCommand } from './inboundVoiceService.js';
import { usagePeriodFor } from './usageMetering.js';

// ---------------------------------------------------------------------------
// AMD policy (called from powerDialerService.handleDialerAmd)
// ---------------------------------------------------------------------------

export interface AmdPolicyOutcome {
  actionTaken: string;
  voicemailDropStatus: string;
  policy: string;
  configVersion: number | null;
  detail: string;
}

/**
 * Apply the active config AMD policy for a dialer item and record the
 * decision. Returns the item patch the dialer should persist.
 * - human: answered (agent conversation proceeds).
 * - machine: policy voicemail_drop + script -> speak + hangup attempt;
 *   policy hangup -> hangup attempt. Item goes to wrap-up either way.
 * - fax: hangup attempt, wrap-up.
 * - unknown: NO status change — never treated as human, never
 *   auto-redialled; the item stays for wrap-up/timeout handling.
 */
export async function applyAmdPolicy(params: {
  item: DialerQueueItem;
  amdResult: AmdResult;
  providerCallId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ patch: Partial<DialerQueueItem>; outcome: AmdPolicyOutcome }> {
  const { item, amdResult, providerCallId } = params;
  const env = params.env ?? process.env;
  const organizationId = item.organizationId;
  const config = await activeSophiaConfig(organizationId).catch(() => null);
  const policy = config?.amdPolicy ?? 'hangup';
  const patch: Partial<DialerQueueItem> = {
    amdResult,
    sophiaConfigVersion: config?.version ?? item.sophiaConfigVersion ?? null,
  };
  let actionTaken = 'none';
  let voicemailDropStatus = 'not_attempted';
  let detail = '';

  if (amdResult === 'human') {
    patch.status = 'answered';
    patch.answeredAt = new Date();
    actionTaken = 'continue_human';
    detail = 'AMD reported human; conversation proceeds.';
  } else if (amdResult === 'unknown') {
    actionTaken = 'none_unknown';
    detail = 'AMD result unknown; not treated as human and no policy action taken.';
  } else if (amdResult === 'fax') {
    patch.status = 'wrap_up';
    patch.disposition = item.disposition ?? 'voicemail_left';
    const hangup = await sendCallControlCommand(providerCallId, 'hangup', {}, env)
      .catch((err: any) => ({ sent: false, action: 'hangup', error: String(err?.message || err) }));
    actionTaken = hangup.sent ? 'hangup_sent' : 'hangup_unavailable';
    detail = hangup.sent
      ? 'Fax detected; hangup command sent.'
      : `Fax detected; hangup not sent (${hangup.error || 'provider unavailable'}).`;
  } else {
    // machine
    patch.status = 'wrap_up';
    patch.disposition = item.disposition ?? 'voicemail_left';
    if (policy === 'voicemail_drop' && config?.voicemailDropScript) {
      const speak = await sendCallControlCommand(providerCallId, 'speak', {
        payload: config.voicemailDropScript.slice(0, 3000),
        voice: config.voice || 'female',
      }, env).catch((err: any) => ({ sent: false, action: 'speak', error: String(err?.message || err) }));
      if (speak.sent) {
        voicemailDropStatus = 'sent';
        actionTaken = 'voicemail_drop_sent';
        detail = 'Machine detected; voicemail-drop script spoken per config policy.';
        await sendCallControlCommand(providerCallId, 'hangup', {}, env).catch(() => null);
      } else {
        voicemailDropStatus = 'unavailable';
        actionTaken = 'voicemail_drop_unavailable';
        detail = `Machine detected; voicemail drop NOT sent (${speak.error || 'provider unavailable'}). No message was left.`;
      }
    } else {
      const hangup = await sendCallControlCommand(providerCallId, 'hangup', {}, env)
        .catch((err: any) => ({ sent: false, action: 'hangup', error: String(err?.message || err) }));
      actionTaken = hangup.sent ? 'hangup_sent' : 'hangup_unavailable';
      detail = hangup.sent
        ? 'Machine detected; hangup command sent per config policy.'
        : `Machine detected; hangup not sent (${hangup.error || 'provider unavailable'}).`;
      if (policy === 'voicemail_drop' && !config?.voicemailDropScript) {
        detail += ' Voicemail-drop policy has no script configured, so hangup policy applied.';
      }
    }
  }

  const outcome: AmdPolicyOutcome = {
    actionTaken, voicemailDropStatus, policy,
    configVersion: config?.version ?? null, detail,
  };
  await insertAmdDecision({
    id: null, organizationId, dialerItemId: item.id, leadId: item.leadId,
    providerCallId, amdResult, policy, actionTaken, voicemailDropStatus,
    configVersion: outcome.configVersion, detail,
    createdAt: null, updatedAt: null,
  }).catch((err: any) => {
    console.warn('[amd] decision record failed:', err?.message || err);
    return null;
  });
  return { patch, outcome };
}

export function publicAmdDecision(d: AmdDecision) {
  return {
    id: d.id, dialerItemId: d.dialerItemId, leadId: d.leadId,
    providerCallId: d.providerCallId, amdResult: d.amdResult,
    policy: d.policy, actionTaken: d.actionTaken,
    voicemailDropStatus: d.voicemailDropStatus,
    configVersion: d.configVersion, detail: d.detail,
    createdAt: d.createdAt?.toISOString() ?? null,
  };
}

export async function listAmdDecisionsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const decisions = await listAmdDecisions(organizationId);
    const byResult: Record<string, number> = {};
    for (const d of decisions) byResult[d.amdResult] = (byResult[d.amdResult] ?? 0) + 1;
    return {
      decisions: [...decisions].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 200).map(publicAmdDecision),
      summary: { total: decisions.length, byResult },
    };
  }, { decisions: [] as any[], summary: { total: 0, byResult: {} } });
  return { storeAvailable, ...data };
}

// ---------------------------------------------------------------------------
// Human handoff queue
// ---------------------------------------------------------------------------

export function publicHandoff(h: HumanHandoffRequest) {
  return {
    id: h.id, leadId: h.leadId, inboundCallId: h.inboundCallId,
    dialerItemId: h.dialerItemId, conversationKey: h.conversationKey,
    reason: h.reason, priority: h.priority, status: h.status,
    requestedByLabel: h.requestedByLabel,
    assignedUserId: h.assignedUserId,
    acceptedByUserId: h.acceptedByUserId,
    acceptedAt: h.acceptedAt?.toISOString() ?? null,
    outcome: h.outcome,
    completedAt: h.completedAt?.toISOString() ?? null,
    createdAt: h.createdAt?.toISOString() ?? null,
    updatedAt: h.updatedAt?.toISOString() ?? null,
  };
}

export async function requestHandoff(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const leadId = input?.leadId != null ? Number(input.leadId) : null;
  if (leadId != null) {
    const lead: any = await getDbLeadById(leadId).catch(() => null);
    if (!lead || lead.deletedAt || Number(lead.organizationId ?? organizationId) !== organizationId) {
      throw callingNotFound('Lead');
    }
  }
  const inboundCallId =
    input?.inboundCallId != null ? String(input.inboundCallId).trim() : null;
  if (inboundCallId != null && !isUuidString(inboundCallId)) {
    throw callingBad('inboundCallId must be a UUID', 'INBOUND_CALL_ID_INVALID');
  }
  if (inboundCallId != null) {
    const call = await getInboundCall(organizationId, inboundCallId);
    if (!call) throw callingNotFound('Inbound call');
  }
  const priority = ['low', 'normal', 'high', 'urgent'].includes(String(input?.priority))
    ? (String(input.priority) as HumanHandoffRequest['priority']) : 'normal';
  const created = await insertHumanHandoffRequest({
    id: null, organizationId, leadId, inboundCallId,
    dialerItemId: input?.dialerItemId != null ? Number(input.dialerItemId) : null,
    conversationKey: String(input?.conversationKey || '').trim().slice(0, 200) || null,
    reason: String(input?.reason || '').trim().slice(0, 1000) || null,
    priority, status: 'queued',
    requestedByLabel: String(input?.requestedByLabel || actor.email || actor.role || 'operator').slice(0, 200),
    assignedUserId: input?.assignedUserId != null ? Number(input.assignedUserId) : null,
    acceptedByUserId: null, acceptedAt: null, outcome: null, completedAt: null,
    createdAt: null, updatedAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'handoff.request',
    'human_handoff_request', String(created!.id), 'success', null,
    { leadId, priority });
  return { handoff: publicHandoff(created!) };
}

export async function listHandoffsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const handoffs = await listHumanHandoffRequests(organizationId);
    const byStatus: Record<string, number> = {};
    for (const h of handoffs) byStatus[h.status] = (byStatus[h.status] ?? 0) + 1;
    return {
      handoffs: [...handoffs].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 200).map(publicHandoff),
      summary: { total: handoffs.length, byStatus, queued: byStatus.queued ?? 0 },
    };
  }, { handoffs: [] as any[], summary: { total: 0, byStatus: {}, queued: 0 } });
  return { storeAvailable, ...data };
}

export async function acceptHandoff(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, handoffId: number
) {
  const handoff = await getHumanHandoffRequest(organizationId, handoffId);
  if (!handoff) throw callingNotFound('Handoff request');
  if (handoff.status !== 'queued') {
    throw callingConflict(`Handoff is ${handoff.status}; only queued handoffs can be accepted`, 'HANDOFF_STATE');
  }
  const updated = await updateHumanHandoffRequest(organizationId, handoffId, {
    status: 'accepted', acceptedByUserId: actor.userId,
    assignedUserId: actor.userId, acceptedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'handoff.accept',
    'human_handoff_request', String(handoffId));
  return { handoff: publicHandoff(updated!) };
}

export async function completeHandoff(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  handoffId: number, input: any
) {
  const handoff = await getHumanHandoffRequest(organizationId, handoffId);
  if (!handoff) throw callingNotFound('Handoff request');
  if (!['queued', 'accepted'].includes(handoff.status)) {
    throw callingConflict(`Handoff is ${handoff.status}`, 'HANDOFF_STATE');
  }
  const outcome = String(input?.outcome || '').trim().slice(0, 1000);
  if (!outcome) throw callingBad('outcome is required to complete a handoff');
  const updated = await updateHumanHandoffRequest(organizationId, handoffId, {
    status: 'completed', outcome, completedAt: new Date(),
    acceptedByUserId: handoff.acceptedByUserId ?? actor.userId,
    acceptedAt: handoff.acceptedAt ?? new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'handoff.complete',
    'human_handoff_request', String(handoffId), 'success', null, { outcome });
  return { handoff: publicHandoff(updated!) };
}

export async function cancelHandoff(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, handoffId: number
) {
  const handoff = await getHumanHandoffRequest(organizationId, handoffId);
  if (!handoff) throw callingNotFound('Handoff request');
  if (!['queued', 'accepted'].includes(handoff.status)) {
    throw callingConflict(`Handoff is ${handoff.status}`, 'HANDOFF_STATE');
  }
  const updated = await updateHumanHandoffRequest(organizationId, handoffId, {
    status: 'cancelled', completedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'handoff.cancel',
    'human_handoff_request', String(handoffId));
  return { handoff: publicHandoff(updated!) };
}

// ---------------------------------------------------------------------------
// QA review queue
// ---------------------------------------------------------------------------

export const QA_RUBRIC_DIMENSIONS = [
  'disclosure', 'accuracy', 'tone', 'compliance', 'resolution',
] as const;

export function publicQaReview(q: QaReview) {
  return {
    id: q.id, callRefType: q.callRefType, callRefId: q.callRefId,
    leadId: q.leadId, configVersion: q.configVersion,
    sampleReason: q.sampleReason, status: q.status,
    reviewerUserId: q.reviewerUserId, rubric: q.rubric,
    overallScore: q.overallScore, notes: q.notes,
    reviewedAt: q.reviewedAt?.toISOString() ?? null,
    createdAt: q.createdAt?.toISOString() ?? null,
    updatedAt: q.updatedAt?.toISOString() ?? null,
  };
}

const CALL_REF_TYPES = ['agent_sync', 'inbound_call', 'dialer_item', 'external'];

export async function addQaReview(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const callRefType = String(input?.callRefType || '');
  if (!CALL_REF_TYPES.includes(callRefType)) {
    throw callingBad(`callRefType must be one of: ${CALL_REF_TYPES.join(', ')}`);
  }
  const callRefId = String(input?.callRefId || '').trim().slice(0, 200);
  if (!callRefId) throw callingBad('callRefId is required');
  const leadId = input?.leadId != null ? Number(input.leadId) : null;
  if (leadId != null) {
    const lead: any = await getDbLeadById(leadId).catch(() => null);
    if (!lead || lead.deletedAt || Number(lead.organizationId ?? organizationId) !== organizationId) {
      throw callingNotFound('Lead');
    }
  }
  const created = await insertQaReview({
    id: null, organizationId, callRefType, callRefId, leadId,
    configVersion: input?.configVersion != null ? Number(input.configVersion) : null,
    sampleReason: ['manual', 'sampled', 'flagged'].includes(String(input?.sampleReason))
      ? String(input.sampleReason) : 'manual',
    status: 'pending', reviewerUserId: null, rubric: null,
    overallScore: null, notes: null, reviewedAt: null,
    createdAt: null, updatedAt: null,
  });
  if (!created) {
    const existing = (await listQaReviews(organizationId))
      .find((q) => q.callRefType === callRefType && q.callRefId === callRefId);
    return { review: existing ? publicQaReview(existing) : null, duplicate: true };
  }
  await auditCalling(organizationId, actor, ctx, 'qa.review_add',
    'qa_review', String(created.id), 'success', null, { callRefType, callRefId });
  return { review: publicQaReview(created), duplicate: false };
}

/**
 * Sample recent AI call syncs into the QA queue. Deterministic stride
 * sampling over the newest syncs (every Nth), skipping already-queued
 * references; the response states exactly what was sampled from.
 */
export async function sampleQaReviews(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const sampleSize = Math.min(Math.max(Number(input?.sampleSize ?? 5) || 5, 1), 100);
  const syncs = [...(await listAgentCallSyncs(organizationId))]
    .sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
  const queued = new Set(
    (await listQaReviews(organizationId))
      .filter((q) => q.callRefType === 'agent_sync')
      .map((q) => q.callRefId)
  );
  const candidates = syncs.filter((s) => !queued.has(String(s.id)));
  const stride = Math.max(1, Math.floor(candidates.length / sampleSize) || 1);
  const picked = candidates.filter((_, i) => i % stride === 0).slice(0, sampleSize);
  const created: any[] = [];
  for (const sync of picked) {
    const row = await insertQaReview({
      id: null, organizationId, callRefType: 'agent_sync',
      callRefId: String(sync.id), leadId: sync.leadId,
      configVersion: sync.sophiaConfigVersion ?? null,
      sampleReason: 'sampled', status: 'pending', reviewerUserId: null,
      rubric: null, overallScore: null, notes: null, reviewedAt: null,
      createdAt: null, updatedAt: null,
    }).catch(() => null);
    if (row) created.push(publicQaReview(row));
  }
  await auditCalling(organizationId, actor, ctx, 'qa.sample',
    'qa_review', 'sample', 'success', null,
    { sampleSize, candidates: candidates.length, created: created.length });
  return {
    sampledFrom: syncs.length,
    candidates: candidates.length,
    created: created.length,
    reviews: created,
    note: 'Stride sample over newest agent call syncs, skipping already-queued references.',
  };
}

export async function listQaReviewsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const reviews = await listQaReviews(organizationId);
    const completed = reviews.filter((q) => q.status === 'completed' && q.overallScore != null);
    return {
      reviews: [...reviews].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 200).map(publicQaReview),
      summary: {
        total: reviews.length,
        pending: reviews.filter((q) => q.status === 'pending').length,
        completed: completed.length,
        averageOverallScore: completed.length
          ? Math.round((completed.reduce((s, q) => s + (q.overallScore ?? 0), 0) / completed.length) * 100) / 100
          : null,
      },
      rubricDimensions: [...QA_RUBRIC_DIMENSIONS],
    };
  }, {
    reviews: [] as any[],
    summary: { total: 0, pending: 0, completed: 0, averageOverallScore: null },
    rubricDimensions: [...QA_RUBRIC_DIMENSIONS],
  });
  return { storeAvailable, ...data };
}

export function validateRubric(input: any): QaRubric {
  const rubric = input?.rubric ?? input;
  if (!rubric || typeof rubric !== 'object') {
    throw callingBad(`rubric is required with 1-5 scores for: ${QA_RUBRIC_DIMENSIONS.join(', ')}`);
  }
  const out = {} as QaRubric;
  for (const dim of QA_RUBRIC_DIMENSIONS) {
    const value = Number(rubric[dim]);
    if (!Number.isInteger(value) || value < 1 || value > 5) {
      throw callingBad(`rubric.${dim} must be an integer 1..5`, 'QA_RUBRIC_INVALID');
    }
    out[dim] = value;
  }
  return out;
}

export async function submitQaReview(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  reviewId: number, input: any
) {
  const review = await getQaReview(organizationId, reviewId);
  if (!review) throw callingNotFound('QA review');
  if (review.status === 'completed' && input?.allowRescore !== true) {
    throw callingConflict('QA review already completed (pass allowRescore to re-score)', 'QA_ALREADY_COMPLETED');
  }
  const rubric = validateRubric(input);
  const overallScore =
    Math.round(
      (QA_RUBRIC_DIMENSIONS.reduce((sum, dim) => sum + rubric[dim], 0) /
        QA_RUBRIC_DIMENSIONS.length) * 100
    ) / 100;
  const updated = await updateQaReview(organizationId, reviewId, {
    status: 'completed', reviewerUserId: actor.userId, rubric,
    overallScore,
    notes: String(input?.notes || '').trim().slice(0, 5000) || null,
    reviewedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'qa.review_submit',
    'qa_review', String(reviewId), 'success', null, { overallScore, rubric });
  return { review: publicQaReview(updated!) };
}

// ---------------------------------------------------------------------------
// Cost per conversation (real metering + configured rates only)
// ---------------------------------------------------------------------------

export const COST_RATE_ENV: Record<string, string> = {
  [USAGE_METRICS.SMS_SEGMENT]: 'COST_PER_SMS_SEGMENT_USD',
  [USAGE_METRICS.AI_CALL_MINUTE]: 'COST_PER_AI_CALL_MINUTE_USD',
  [USAGE_METRICS.AI_TOKENS]: 'COST_PER_AI_TOKEN_USD',
  [USAGE_METRICS.EMAIL_SENT]: 'COST_PER_EMAIL_USD',
};

export function costRatesFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const rates: Record<string, number | null> = {};
  for (const [metric, envName] of Object.entries(COST_RATE_ENV)) {
    const raw = String(env[envName] || '').trim();
    const value = raw ? Number(raw) : NaN;
    rates[metric] = Number.isFinite(value) && value >= 0 ? value : null;
  }
  return rates;
}

export async function costPerConversationView(
  organizationId: number,
  opts: { periodKey?: string; now?: Date; env?: NodeJS.ProcessEnv } = {}
) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const period = usagePeriodFor(now);
  const periodKey = opts.periodKey || period.key;
  if (!/^\d{4}-\d{2}$/.test(periodKey)) {
    throw callingBad('period must be YYYY-MM');
  }
  const rates = costRatesFromEnv(env);
  let records: Awaited<ReturnType<typeof listUsageRecords>> = [];
  let usageAvailable = true;
  try {
    records = await listUsageRecords(organizationId, periodKey);
  } catch (err: any) {
    console.warn('[cost] usage records unavailable:', err?.message || err);
    usageAvailable = false;
  }

  const metrics = Object.keys(COST_RATE_ENV).map((metric) => {
    const rows = records.filter((r) => r.metric === metric);
    const quantity = rows.reduce((sum, r) => sum + r.quantity, 0);
    const rate = rates[metric];
    return {
      metric,
      quantity: Math.round(quantity * 1000) / 1000,
      eventCount: rows.length,
      unitRateUsd: rate,
      rateEnv: COST_RATE_ENV[metric],
      costUsd: rate != null ? Math.round(quantity * rate * 10000) / 10000 : null,
    };
  });
  const rated = metrics.filter((m) => m.costUsd != null);
  const unratedWithUsage = metrics.filter((m) => m.costUsd == null && m.quantity > 0);
  const totalCostUsd = rated.length
    ? Math.round(rated.reduce((sum, m) => sum + (m.costUsd ?? 0), 0) * 10000) / 10000
    : null;

  // Conversation denominator from real call records in the period:
  // agent call syncs + inbound calls not already represented by a sync.
  const [syncs, inbound] = await Promise.all([
    listAgentCallSyncs(organizationId).catch(() => []),
    listInboundCalls(organizationId).catch(() => []),
  ]);
  const inPeriod = (d: Date | null) =>
    d != null && usagePeriodFor(d).key === periodKey;
  const periodSyncs = syncs.filter((s) => inPeriod(s.createdAt));
  const syncedInboundIds = new Set(
    periodSyncs.map((s) => s.inboundCallId).filter((id) => id != null)
  );
  const periodInbound = inbound.filter(
    (c) => inPeriod(c.createdAt) && !syncedInboundIds.has(c.id)
  );
  const conversations = periodSyncs.length + periodInbound.length;

  const costAvailable = totalCostUsd != null && unratedWithUsage.length === 0;
  return {
    periodKey,
    usageAvailable,
    metrics,
    totalCostUsd,
    costComplete: costAvailable,
    conversations: {
      agentCallSyncs: periodSyncs.length,
      inboundCalls: periodInbound.length,
      total: conversations,
      definition:
        'Agent call syncs + inbound calls in the period (syncs referencing an inbound call counted once).',
    },
    costPerConversationUsd:
      costAvailable && conversations > 0
        ? Math.round((totalCostUsd! / conversations) * 10000) / 10000
        : null,
    note: !usageAvailable
      ? 'Usage store unavailable; no cost can be computed.'
      : totalCostUsd == null
        ? 'No unit rates configured (COST_PER_*_USD env); quantities are real metering, cost is not estimated.'
        : unratedWithUsage.length
          ? `Partial cost only: no rate configured for ${unratedWithUsage.map((m) => m.metric).join(', ')}; cost-per-conversation withheld until every used metric is rated.`
          : conversations === 0
            ? 'No conversations recorded in this period; cost-per-conversation undefined.'
            : 'Computed from metered usage × configured unit rates only.',
  };
}
