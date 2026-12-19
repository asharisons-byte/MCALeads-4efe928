/**
 * Conversation first-response SLA (Sprint 5 batch B, MCA-040).
 *
 * A timer starts when a conversation needs a first human/AI response
 * (inbound SMS/email/voice), is assigned to a user, and is due after
 * the policy's first-response minutes. The sweep (authenticated
 * endpoint or CRON_SECRET cron route) marks overdue pending timers
 * breached, then escalated after the policy escalation window,
 * creating a call notification + audit entry each transition — flags
 * and records only, no message is sent by the sweep.
 *
 * Unread accuracy: the SLA view carries SERVER unread counts from
 * getDbUnreadSmsSummary (the same grouped COUNT the inbox uses),
 * never browser-derived numbers; when that read fails the view says
 * unreadAvailable=false instead of presenting zeros as real.
 */
import { getDbLeadById, getDbUnreadSmsSummary } from '../db/repository.js';
import {
  getConversationSlaPolicy,
  getConversationSlaTimer,
  insertCallNotification,
  insertConversationSlaPolicy,
  insertConversationSlaTimer,
  listConversationSlaPolicies,
  listConversationSlaTimers,
  listConversationSlaTimersByStatusServiceLookup,
  updateConversationSlaPolicy,
  updateConversationSlaTimer,
  type ConversationSlaPolicy,
  type ConversationSlaTimer,
} from '../db/callingRepository.js';
import {
  auditCalling,
  callingBad,
  callingConflict,
  callingNotFound,
  readDegradingCalling,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';

export const DEFAULT_FIRST_RESPONSE_MINUTES = 15;

function publicPolicy(p: ConversationSlaPolicy) {
  return {
    id: p.id, name: p.name, channel: p.channel,
    firstResponseMinutes: p.firstResponseMinutes,
    escalationAfterMinutes: p.escalationAfterMinutes,
    isActive: p.isActive, isDefault: p.isDefault,
    createdAt: p.createdAt?.toISOString() ?? null,
    updatedAt: p.updatedAt?.toISOString() ?? null,
  };
}

export function publicTimer(t: ConversationSlaTimer, now = new Date()) {
  const dueMs = t.dueAt ? t.dueAt.getTime() : null;
  return {
    id: t.id,
    conversationKey: t.conversationKey,
    leadId: t.leadId,
    channel: t.channel,
    policyId: t.policyId,
    assignedUserId: t.assignedUserId,
    status: t.status,
    startedAt: t.startedAt?.toISOString() ?? null,
    dueAt: t.dueAt?.toISOString() ?? null,
    lastInboundAt: t.lastInboundAt?.toISOString() ?? null,
    firstResponseAt: t.firstResponseAt?.toISOString() ?? null,
    respondedByUserId: t.respondedByUserId,
    breachedAt: t.breachedAt?.toISOString() ?? null,
    escalatedAt: t.escalatedAt?.toISOString() ?? null,
    escalationLevel: t.escalationLevel,
    closedAt: t.closedAt?.toISOString() ?? null,
    /** Negative = overdue by that many seconds (pending/breached only). */
    secondsToDue:
      dueMs != null && ['pending', 'breached'].includes(t.status)
        ? Math.round((dueMs - now.getTime()) / 1000)
        : null,
    createdAt: t.createdAt?.toISOString() ?? null,
    updatedAt: t.updatedAt?.toISOString() ?? null,
  };
}

function validatePolicyInput(input: any, partial = false) {
  const out: Record<string, unknown> = {};
  if (!partial || input?.name !== undefined) {
    const name = String(input?.name || '').trim().slice(0, 120);
    if (!name) throw callingBad('name is required');
    out.name = name;
  }
  if (input?.channel !== undefined || !partial) {
    const channel = String(input?.channel || 'any');
    if (!['sms', 'email', 'voice', 'any'].includes(channel)) {
      throw callingBad('channel must be sms|email|voice|any');
    }
    out.channel = channel;
  }
  if (input?.firstResponseMinutes !== undefined || !partial) {
    const minutes = Number(input?.firstResponseMinutes ?? DEFAULT_FIRST_RESPONSE_MINUTES);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
      throw callingBad('firstResponseMinutes must be an integer 1..10080');
    }
    out.firstResponseMinutes = minutes;
  }
  if (input?.escalationAfterMinutes !== undefined) {
    if (input.escalationAfterMinutes == null) out.escalationAfterMinutes = null;
    else {
      const minutes = Number(input.escalationAfterMinutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
        throw callingBad('escalationAfterMinutes must be an integer 1..10080 or null');
      }
      out.escalationAfterMinutes = minutes;
    }
  }
  if (input?.isActive !== undefined) out.isActive = input.isActive === true;
  if (input?.isDefault !== undefined) out.isDefault = input.isDefault === true;
  return out;
}

export async function createSlaPolicy(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const fields = validatePolicyInput(input);
  if (fields.isDefault) {
    // One default per org: clear the previous default first.
    for (const p of await listConversationSlaPolicies(organizationId)) {
      if (p.isDefault && !p.archivedAt) {
        await updateConversationSlaPolicy(organizationId, p.id!, { isDefault: false });
      }
    }
  }
  const created = await insertConversationSlaPolicy({
    id: null, organizationId,
    name: fields.name as string,
    channel: fields.channel as ConversationSlaPolicy['channel'],
    firstResponseMinutes: fields.firstResponseMinutes as number,
    escalationAfterMinutes: (fields.escalationAfterMinutes as number | null) ?? null,
    isActive: fields.isActive !== false,
    isDefault: fields.isDefault === true,
    createdByUserId: actor.userId, archivedAt: null,
    createdAt: null, updatedAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'conversation_sla.policy_create',
    'conversation_sla_policy', String(created!.id), 'success', null, fields);
  return { policy: publicPolicy(created!) };
}

export async function updateSlaPolicy(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  policyId: number, input: any
) {
  const existing = await getConversationSlaPolicy(organizationId, policyId);
  if (!existing || existing.archivedAt) throw callingNotFound('SLA policy');
  const fields = validatePolicyInput(input, true);
  if (fields.isDefault) {
    for (const p of await listConversationSlaPolicies(organizationId)) {
      if (p.isDefault && p.id !== policyId && !p.archivedAt) {
        await updateConversationSlaPolicy(organizationId, p.id!, { isDefault: false });
      }
    }
  }
  const updated = await updateConversationSlaPolicy(
    organizationId, policyId, fields as Partial<ConversationSlaPolicy>
  );
  await auditCalling(organizationId, actor, ctx, 'conversation_sla.policy_update',
    'conversation_sla_policy', String(policyId), 'success', null, fields);
  return { policy: publicPolicy(updated!) };
}

export async function archiveSlaPolicy(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, policyId: number
) {
  const existing = await getConversationSlaPolicy(organizationId, policyId);
  if (!existing || existing.archivedAt) throw callingNotFound('SLA policy');
  const updated = await updateConversationSlaPolicy(organizationId, policyId, {
    archivedAt: new Date(), isActive: false, isDefault: false,
  });
  await auditCalling(organizationId, actor, ctx, 'conversation_sla.policy_archive',
    'conversation_sla_policy', String(policyId));
  return { policy: publicPolicy(updated!) };
}

async function resolvePolicy(
  organizationId: number,
  policyId: number | null,
  channel: string
): Promise<ConversationSlaPolicy | null> {
  const policies = (await listConversationSlaPolicies(organizationId))
    .filter((p) => p.isActive && !p.archivedAt);
  if (policyId != null) {
    const policy = policies.find((p) => p.id === policyId);
    if (!policy) throw callingNotFound('SLA policy');
    return policy;
  }
  return (
    policies.find((p) => p.isDefault && (p.channel === channel || p.channel === 'any')) ??
    policies.find((p) => p.channel === channel) ??
    policies.find((p) => p.isDefault) ??
    policies.find((p) => p.channel === 'any') ??
    null
  );
}

/**
 * Start (or refresh) a first-response timer. Idempotent per
 * (org, conversationKey): a repeat inbound on a still-open timer
 * updates lastInboundAt and keeps the original due time (the clock
 * does not restart); a responded/closed timer is reopened as a new
 * first-response obligation.
 */
export async function startSlaTimer(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any,
  now = new Date()
) {
  const conversationKey = String(input?.conversationKey || '').trim().slice(0, 200);
  if (!conversationKey) throw callingBad('conversationKey is required');
  const channel = ['sms', 'email', 'voice'].includes(String(input?.channel))
    ? String(input.channel) : 'sms';
  const leadId = input?.leadId != null ? Number(input.leadId) : null;
  if (leadId != null) {
    if (!Number.isInteger(leadId) || leadId <= 0) throw callingBad('leadId must be a positive integer');
    const lead: any = await getDbLeadById(leadId).catch(() => null);
    if (!lead || lead.deletedAt || Number(lead.organizationId ?? organizationId) !== organizationId) {
      throw callingNotFound('Lead');
    }
  }
  const assignedUserId =
    input?.assignedUserId != null ? Number(input.assignedUserId) : actor.userId;
  const policyId = input?.policyId != null ? Number(input.policyId) : null;
  const policy = await resolvePolicy(organizationId, policyId, channel);
  const minutes = policy?.firstResponseMinutes ?? DEFAULT_FIRST_RESPONSE_MINUTES;
  const startedAt = input?.startedAt ? new Date(input.startedAt) : now;
  if (Number.isNaN(startedAt.getTime())) throw callingBad('startedAt must be a valid date');
  const dueAt = new Date(startedAt.getTime() + minutes * 60_000);

  const inserted = await insertConversationSlaTimer({
    id: null, organizationId, conversationKey, leadId, channel,
    policyId: policy?.id ?? null, assignedUserId,
    status: 'pending', startedAt, dueAt, lastInboundAt: startedAt,
    firstResponseAt: null, respondedByUserId: null, breachedAt: null,
    escalatedAt: null, escalationLevel: 0, closedAt: null,
    createdAt: null, updatedAt: null,
  });
  if (inserted) {
    await auditCalling(organizationId, actor, ctx, 'conversation_sla.timer_start',
      'conversation_sla_timer', String(inserted.id), 'success', null,
      { conversationKey, channel, leadId, assignedUserId, dueAt: dueAt.toISOString() });
    return { timer: publicTimer(inserted, now), created: true, policyApplied: policy ? publicPolicy(policy) : null };
  }
  const existing = (await listConversationSlaTimers(organizationId))
    .find((t) => t.conversationKey === conversationKey);
  if (!existing) throw callingConflict('SLA timer conflict; retry', 'SLA_TIMER_CONFLICT');
  let updated: ConversationSlaTimer | null;
  if (['pending', 'breached', 'escalated'].includes(existing.status)) {
    updated = await updateConversationSlaTimer(organizationId, existing.id!, {
      lastInboundAt: now,
      ...(assignedUserId != null && existing.assignedUserId == null
        ? { assignedUserId } : {}),
    });
  } else {
    // Responded/closed conversation got a new inbound: reopen the clock.
    updated = await updateConversationSlaTimer(organizationId, existing.id!, {
      status: 'pending', startedAt, dueAt, lastInboundAt: startedAt,
      firstResponseAt: null, respondedByUserId: null, breachedAt: null,
      escalatedAt: null, escalationLevel: 0, closedAt: null,
      policyId: policy?.id ?? existing.policyId,
      assignedUserId: assignedUserId ?? existing.assignedUserId,
      leadId: leadId ?? existing.leadId, channel,
    });
  }
  return { timer: publicTimer(updated!, now), created: false, policyApplied: policy ? publicPolicy(policy) : null };
}

export async function respondSlaTimer(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  timerId: number, now = new Date()
) {
  const timer = await getConversationSlaTimer(organizationId, timerId);
  if (!timer) throw callingNotFound('SLA timer');
  if (timer.status === 'responded') {
    return { timer: publicTimer(timer, now), alreadyResponded: true };
  }
  if (timer.status === 'closed') {
    throw callingConflict('SLA timer is closed', 'SLA_TIMER_CLOSED');
  }
  const breached = timer.dueAt != null && now > timer.dueAt;
  const updated = await updateConversationSlaTimer(organizationId, timerId, {
    status: 'responded',
    firstResponseAt: now,
    respondedByUserId: actor.userId,
    breachedAt: timer.breachedAt ?? (breached ? timer.dueAt : null),
  });
  await auditCalling(organizationId, actor, ctx, 'conversation_sla.timer_respond',
    'conversation_sla_timer', String(timerId), 'success',
    breached ? 'First response after SLA due time' : null,
    { breached, conversationKey: timer.conversationKey });
  return { timer: publicTimer(updated!, now), breached };
}

export async function assignSlaTimer(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  timerId: number, input: any
) {
  const timer = await getConversationSlaTimer(organizationId, timerId);
  if (!timer) throw callingNotFound('SLA timer');
  const assignedUserId = input?.assignedUserId != null ? Number(input.assignedUserId) : null;
  if (assignedUserId != null && (!Number.isInteger(assignedUserId) || assignedUserId <= 0)) {
    throw callingBad('assignedUserId must be a positive integer or null');
  }
  const updated = await updateConversationSlaTimer(organizationId, timerId, { assignedUserId });
  await auditCalling(organizationId, actor, ctx, 'conversation_sla.timer_assign',
    'conversation_sla_timer', String(timerId), 'success', null, { assignedUserId });
  return { timer: publicTimer(updated!) };
}

export async function closeSlaTimer(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, timerId: number
) {
  const timer = await getConversationSlaTimer(organizationId, timerId);
  if (!timer) throw callingNotFound('SLA timer');
  const updated = await updateConversationSlaTimer(organizationId, timerId, {
    status: 'closed', closedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'conversation_sla.timer_close',
    'conversation_sla_timer', String(timerId));
  return { timer: publicTimer(updated!) };
}

/**
 * Breach/escalation sweep over one org's timers (or, with
 * organizationId=null in service context, every org — cron route).
 * Transitions: pending past due -> breached; breached past
 * due+escalationAfterMinutes (policy, default = first-response
 * minutes) -> escalated (level 1). Each transition writes a
 * notification record + audit; no external message is sent.
 */
export async function sweepConversationSla(params: {
  organizationId: number | null;
  now?: Date;
  actor?: CallingActor;
  ctx?: CallingCtx;
}) {
  const now = params.now ?? new Date();
  const actor = params.actor ?? { userId: null, email: null, role: 'system' };
  const ctx = params.ctx ?? { ip: null, userAgent: null };
  let timers: ConversationSlaTimer[];
  if (params.organizationId != null) {
    timers = await listConversationSlaTimers(params.organizationId);
  } else {
    const [pending, breached] = await Promise.all([
      listConversationSlaTimersByStatusServiceLookup('pending'),
      listConversationSlaTimersByStatusServiceLookup('breached'),
    ]);
    timers = [...pending, ...breached];
  }
  const policyCache = new Map<number, ConversationSlaPolicy[]>();
  const policiesFor = async (org: number) => {
    if (!policyCache.has(org)) {
      policyCache.set(org, await listConversationSlaPolicies(org).catch(() => []));
    }
    return policyCache.get(org)!;
  };

  let breachedCount = 0;
  let escalatedCount = 0;
  const transitions: Array<{ timerId: number; organizationId: number; from: string; to: string }> = [];
  for (const timer of timers) {
    if (!timer.dueAt || timer.id == null) continue;
    const org = timer.organizationId;
    if (timer.status === 'pending' && now > timer.dueAt) {
      const updated = await updateConversationSlaTimer(org, timer.id, {
        status: 'breached', breachedAt: now,
      }).catch(() => null);
      if (!updated) continue;
      breachedCount += 1;
      transitions.push({ timerId: timer.id, organizationId: org, from: 'pending', to: 'breached' });
      await insertCallNotification({
        id: null, organizationId: org, userId: timer.assignedUserId,
        type: 'conversation_sla_breach',
        title: 'Conversation SLA breached',
        message: `First response overdue for conversation ${timer.conversationKey} (${timer.channel}).`,
        status: 'unread', relatedType: 'conversation_sla_timer',
        relatedId: String(timer.id), readAt: null, createdAt: null, updatedAt: null,
      }).catch(() => null);
      await auditCalling(org, actor, ctx, 'conversation_sla.breach',
        'conversation_sla_timer', String(timer.id), 'success',
        'First-response SLA breached',
        { conversationKey: timer.conversationKey, assignedUserId: timer.assignedUserId });
      timer.status = 'breached';
      timer.breachedAt = now;
    }
    if (timer.status === 'breached') {
      const policies = await policiesFor(org);
      const policy = policies.find((p) => p.id === timer.policyId) ?? null;
      const escalationMinutes =
        policy?.escalationAfterMinutes ?? policy?.firstResponseMinutes ?? DEFAULT_FIRST_RESPONSE_MINUTES;
      const escalateAt = new Date(timer.dueAt.getTime() + escalationMinutes * 60_000);
      if (now > escalateAt) {
        const updated = await updateConversationSlaTimer(org, timer.id, {
          status: 'escalated', escalatedAt: now, escalationLevel: 1,
        }).catch(() => null);
        if (!updated) continue;
        escalatedCount += 1;
        transitions.push({ timerId: timer.id, organizationId: org, from: 'breached', to: 'escalated' });
        await insertCallNotification({
          id: null, organizationId: org, userId: null,
          type: 'conversation_sla_escalation',
          title: 'Conversation SLA escalated',
          message: `Conversation ${timer.conversationKey} (${timer.channel}) still has no first response; escalated for manager attention.`,
          status: 'unread', relatedType: 'conversation_sla_timer',
          relatedId: String(timer.id), readAt: null, createdAt: null, updatedAt: null,
        }).catch(() => null);
        await auditCalling(org, actor, ctx, 'conversation_sla.escalate',
          'conversation_sla_timer', String(timer.id), 'success',
          'First-response SLA escalated',
          { conversationKey: timer.conversationKey, assignedUserId: timer.assignedUserId });
      }
    }
  }
  return {
    sweptAt: now.toISOString(),
    checked: timers.length,
    breached: breachedCount,
    escalated: escalatedCount,
    transitions,
  };
}

export async function conversationSlaView(
  organizationId: number,
  actor: CallingActor,
  now = new Date()
) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [policies, timers] = await Promise.all([
      listConversationSlaPolicies(organizationId),
      listConversationSlaTimers(organizationId),
    ]);
    const byStatus: Record<string, number> = {};
    for (const t of timers) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
    const responded = timers.filter((t) => t.firstResponseAt && t.startedAt);
    const avgFirstResponseSeconds = responded.length
      ? Math.round(
          responded.reduce(
            (sum, t) => sum + (t.firstResponseAt!.getTime() - t.startedAt!.getTime()) / 1000, 0
          ) / responded.length
        )
      : null;
    return {
      policies: policies.filter((p) => !p.archivedAt).map(publicPolicy),
      timers: [...timers]
        .sort((a, b) => (a.dueAt?.getTime() ?? 0) - (b.dueAt?.getTime() ?? 0))
        .slice(0, 200)
        .map((t) => publicTimer(t, now)),
      summary: {
        total: timers.length,
        byStatus,
        overdue: timers.filter(
          (t) => ['pending', 'breached'].includes(t.status) && t.dueAt && t.dueAt < now
        ).length,
        avgFirstResponseSeconds,
      },
    };
  }, {
    policies: [] as any[], timers: [] as any[],
    summary: { total: 0, byStatus: {}, overdue: 0, avgFirstResponseSeconds: null },
  });

  // Server unread counts (same grouped COUNT as the inbox). Failure is
  // reported honestly, never as zero.
  let unread: { totalUnread: number; unreadByLead: Record<string, unknown> } | null = null;
  let unreadAvailable = true;
  try {
    const summary = await getDbUnreadSmsSummary(
      { id: actor.userId ?? 0, role: actor.role || '', organizationId },
      { countsOnly: false }
    );
    unread = { totalUnread: summary.totalUnread, unreadByLead: summary.unreadByLead };
  } catch (err: any) {
    console.warn('[conversation-sla] unread summary unavailable:', err?.message || err);
    unreadAvailable = false;
  }
  return { storeAvailable, ...data, unreadAvailable, unread };
}
