/**
 * Sequences + unified inbox (Sprint 5 batch C, MCA-047).
 *
 * Sequences: multi-step (SMS / email / call-task) with per-step
 * delays and exit conditions (reply, opt-out, disposition, goal
 * stage/tag). Enrolment is from a segment/smart list or explicit
 * leads; execution is durable `sequence_step` jobs on the existing
 * queue (manual advance shares the same code path). EVERY step
 * re-checks exit conditions and channel gates immediately before
 * queueing anything: SMS consent + compliance (quiet hours/caps)
 * always, email through enqueueEmail's domain/consent/suppression
 * gates, call-task creates a follow-up task (no call is placed).
 * A reply stops the sequence both at reply time
 * (handleInboundReply, wired to the Telnyx SMS webhook) and again
 * at step execution (defence in depth).
 *
 * Unified inbox: one threaded conversation per lead. Items are a
 * deduplicated projection over SMS (inbound webhook + replies sent
 * here + lead-record SMS), email send attempts, inbound calls,
 * voicemail (metadata only; audio stays at Telnyx) and Sophia call
 * syncs. Unread counts are server counts over inbox_items.
 * Assignment is per conversation; reply actions route through the
 * same gated senders as everywhere else.
 */
import { randomUUID } from 'node:crypto';
import { listDbTeamUsers } from '../db/repository.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import {
  listEmailSendAttempts,
  listLeadTagAssignments,
  listLeadTags,
} from '../db/leadManagementRepository.js';
import {
  deleteSequenceSteps,
  getInboxConversation,
  getSequence,
  getSequenceEnrolment,
  insertCallFollowupTask,
  insertInboxConversation,
  insertInboxItem,
  insertSequence,
  insertSequenceEnrolment,
  insertSequenceStep,
  insertSequenceStepRun,
  listAgentCallSyncs,
  listCallDispositionRecords,
  listInboxConversations,
  listInboxItems,
  listInboundCalls,
  listSequenceEnrolments,
  listSequenceStepRuns,
  listSequenceSteps,
  listSequences,
  listVoicemailMessages,
  updateInboxConversation,
  updateInboxItem,
  updateSequence,
  updateSequenceEnrolment,
  type InboxConversation,
  type InboxItem,
  type Sequence,
  type SequenceEnrolment,
  type SequenceStep,
  type SequenceStepRun,
} from '../db/callingRepository.js';
import {
  auditCalling,
  callingBad,
  callingConflict,
  callingForbidden,
  callingNotFound,
  readDegradingCalling,
  validateDisposition,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';
import {
  checkSmsVoiceGates,
  findOrgLead,
  queueGatedEmail,
  queueGatedSms,
  renderTemplate,
  requireOrgLead,
  type AutomationLead,
} from './automationCore.js';
import {
  resolveLeadAudience,
  resolveSegmentAudience,
} from './leadManagementService.js';
import { checkInboundSmsAction } from '../utils/smsOptOut.js';
import type { OutboundJob } from './jobQueue.js';

export const SEQUENCE_STEP_TYPES = ['sms', 'email', 'call_task'] as const;
const MAX_SEQUENCE_STEPS = 25;
const MAX_ENROLMENT_LEADS = 2000;

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export function publicSequence(s: Sequence, steps: SequenceStep[] = []) {
  return {
    id: s.id, name: s.name, description: s.description, status: s.status,
    exitOnReply: s.exitOnReply, exitOnOptOut: s.exitOnOptOut,
    exitDispositions: s.exitDispositions ?? [], goal: s.goal,
    steps: [...steps].sort((a, b) => a.stepIndex - b.stepIndex).map((st) => ({
      id: st.id, stepIndex: st.stepIndex, stepType: st.stepType,
      delayMinutes: st.delayMinutes, config: st.config,
    })),
    createdByUserId: s.createdByUserId,
    archivedAt: s.archivedAt?.toISOString() ?? null,
    createdAt: s.createdAt?.toISOString() ?? null,
    updatedAt: s.updatedAt?.toISOString() ?? null,
  };
}

export function publicEnrolment(e: SequenceEnrolment) {
  return {
    id: e.id, sequenceId: e.sequenceId, leadId: e.leadId, status: e.status,
    currentStepIndex: e.currentStepIndex, source: e.source,
    segmentId: e.segmentId, exitReason: e.exitReason, jobId: e.jobId,
    enrolledByUserId: e.enrolledByUserId,
    enrolledAt: e.enrolledAt?.toISOString() ?? null,
    nextStepAt: e.nextStepAt?.toISOString() ?? null,
    completedAt: e.completedAt?.toISOString() ?? null,
    createdAt: e.createdAt?.toISOString() ?? null,
  };
}

export function publicStepRun(r: SequenceStepRun) {
  return {
    id: r.id, enrolmentId: r.enrolmentId, sequenceId: r.sequenceId,
    leadId: r.leadId, stepIndex: r.stepIndex, stepType: r.stepType,
    status: r.status, gateCode: r.gateCode, gateReason: r.gateReason,
    externalJobId: r.externalJobId, taskId: r.taskId, result: r.result,
    ranAt: r.ranAt?.toISOString() ?? null,
    createdAt: r.createdAt?.toISOString() ?? null,
  };
}

export function publicConversation(
  c: InboxConversation, unreadCount: number, lead?: AutomationLead | null
) {
  return {
    id: c.id, leadId: c.leadId,
    businessName: lead?.businessName ?? null,
    contactName: lead?.contactName ?? null,
    assignedUserId: c.assignedUserId, status: c.status,
    unreadCount,
    lastItemAt: c.lastItemAt?.toISOString() ?? null,
    lastInboundAt: c.lastInboundAt?.toISOString() ?? null,
    lastOutboundAt: c.lastOutboundAt?.toISOString() ?? null,
    lastChannel: c.lastChannel, lastPreview: c.lastPreview,
    createdAt: c.createdAt?.toISOString() ?? null,
    updatedAt: c.updatedAt?.toISOString() ?? null,
  };
}

export function publicInboxItem(i: InboxItem) {
  return {
    id: i.id, conversationId: i.conversationId, leadId: i.leadId,
    channel: i.channel, direction: i.direction,
    sourceType: i.sourceType, sourceId: i.sourceId,
    subject: i.subject, body: i.body, status: i.status,
    occurredAt: i.occurredAt?.toISOString() ?? null,
    readAt: i.readAt?.toISOString() ?? null,
    readByUserId: i.readByUserId,
  };
}

// ---------------------------------------------------------------------------
// Inbox projection
// ---------------------------------------------------------------------------

export async function ensureConversation(
  organizationId: number, leadId: number
): Promise<InboxConversation> {
  const existing = (await listInboxConversations(organizationId))
    .find((c) => c.leadId === leadId);
  if (existing) return existing;
  const created = await insertInboxConversation({
    id: null, organizationId, leadId, assignedUserId: null, status: 'open',
    lastItemAt: null, lastInboundAt: null, lastOutboundAt: null,
    lastChannel: null, lastPreview: null, createdAt: null, updatedAt: null,
  });
  if (created) return created;
  const again = (await listInboxConversations(organizationId))
    .find((c) => c.leadId === leadId);
  if (!again) throw callingConflict('Inbox conversation could not be created', 'INBOX_RACE');
  return again;
}

async function refreshConversationSummary(
  organizationId: number, conversationId: number
) {
  const items = await listInboxItems(organizationId, conversationId);
  if (!items.length) return;
  const sorted = [...items].sort((a, b) =>
    (a.occurredAt?.getTime() ?? 0) - (b.occurredAt?.getTime() ?? 0) ||
    (a.id ?? 0) - (b.id ?? 0));
  const last = sorted[sorted.length - 1];
  const lastInbound = [...sorted].reverse().find((i) => i.direction === 'inbound');
  const lastOutbound = [...sorted].reverse().find((i) => i.direction === 'outbound');
  await updateInboxConversation(organizationId, conversationId, {
    lastItemAt: last.occurredAt,
    lastInboundAt: lastInbound?.occurredAt ?? null,
    lastOutboundAt: lastOutbound?.occurredAt ?? null,
    lastChannel: last.channel,
    lastPreview: String(last.body || last.subject || '').slice(0, 200) || null,
  });
}

export async function recordInboxItem(params: {
  organizationId: number;
  leadId: number;
  channel: InboxItem['channel'];
  direction: InboxItem['direction'];
  sourceType: string;
  sourceId: string;
  subject?: string | null;
  body?: string | null;
  status?: string | null;
  occurredAt?: Date;
}): Promise<InboxItem | null> {
  const conversation = await ensureConversation(params.organizationId, params.leadId);
  const item = await insertInboxItem({
    id: null, organizationId: params.organizationId,
    conversationId: conversation.id!, leadId: params.leadId,
    channel: params.channel, direction: params.direction,
    sourceType: params.sourceType, sourceId: String(params.sourceId).slice(0, 200),
    subject: params.subject ? String(params.subject).slice(0, 300) : null,
    body: params.body ? String(params.body).slice(0, 10000) : null,
    status: params.status ?? null,
    occurredAt: params.occurredAt ?? new Date(),
    // Outbound/internal items are never unread; inbound starts unread.
    readAt: params.direction === 'inbound' ? null : (params.occurredAt ?? new Date()),
    readByUserId: null, createdAt: null, updatedAt: null,
  });
  if (item) {
    await refreshConversationSummary(params.organizationId, conversation.id!);
  }
  return item;
}

/**
 * Project existing channel records for one lead into the inbox.
 * Idempotent (source_type+source_id unique). Historical SMS in
 * sms_messages has no org-scoped list API, so SMS items come from
 * the inbound webhook projection, replies sent here, and any SMS
 * carried on the lead record — stated honestly in the UI/notes.
 */
export async function syncInboxForLead(
  organizationId: number, lead: AutomationLead
): Promise<{ conversation: InboxConversation; added: number }> {
  const conversation = await ensureConversation(organizationId, lead.id);
  let added = 0;
  const add = async (item: Parameters<typeof recordInboxItem>[0]) => {
    const created = await recordInboxItem(item);
    if (created) added += 1;
  };

  const leadSms: any[] = Array.isArray(lead.raw?.sms) ? lead.raw.sms : [];
  for (const [index, sms] of leadSms.entries()) {
    const direction = String(sms?.direction || 'outbound').toLowerCase() === 'inbound'
      ? 'inbound' : 'outbound';
    await add({
      organizationId, leadId: lead.id, channel: 'sms', direction,
      sourceType: 'lead_record_sms',
      sourceId: String(sms?.id ?? sms?.externalMessageId ?? `${lead.id}:${index}:${sms?.createdAt ?? sms?.sentAt ?? ''}`),
      body: String(sms?.message ?? sms?.text ?? sms?.content ?? '') || null,
      status: sms?.status ? String(sms.status) : null,
      occurredAt: sms?.createdAt || sms?.sentAt
        ? new Date(sms.createdAt || sms.sentAt) : new Date(),
    });
  }

  const [attempts, calls, voicemails, syncs] = await Promise.all([
    listEmailSendAttempts(organizationId).catch(() => []),
    listInboundCalls(organizationId).catch(() => []),
    listVoicemailMessages(organizationId).catch(() => []),
    listAgentCallSyncs(organizationId).catch(() => []),
  ]);
  for (const a of attempts.filter((x) => x.leadId === lead.id)) {
    await add({
      organizationId, leadId: lead.id, channel: 'email', direction: 'outbound',
      sourceType: 'email_attempt', sourceId: String(a.id),
      subject: a.subject, body: a.bodyText, status: a.status,
      occurredAt: a.sentAt ?? a.createdAt ?? new Date(),
    });
  }
  for (const c of calls.filter((x) => x.leadId === lead.id)) {
    await add({
      organizationId, leadId: lead.id, channel: 'call', direction: 'inbound',
      sourceType: 'inbound_call', sourceId: String(c.id),
      body: c.summary || `Inbound call (${c.routingDecision})${c.disposition ? ` — ${c.disposition}` : ''}`,
      status: c.status,
      occurredAt: c.startedAt ?? c.createdAt ?? new Date(),
    });
  }
  for (const v of voicemails.filter((x) => x.leadId === lead.id)) {
    await add({
      organizationId, leadId: lead.id, channel: 'voicemail', direction: 'inbound',
      sourceType: 'voicemail', sourceId: String(v.id),
      body: v.transcriptText ||
        `Voicemail${v.durationSeconds != null ? ` (${v.durationSeconds}s)` : ''} — audio stays at Telnyx; transcript ${v.transcriptStatus}`,
      status: v.status,
      occurredAt: v.receivedAt ?? v.createdAt ?? new Date(),
    });
  }
  for (const s of syncs.filter((x) => x.leadId === lead.id)) {
    await add({
      organizationId, leadId: lead.id, channel: 'call', direction: 'outbound',
      sourceType: 'agent_call_sync', sourceId: String(s.id),
      body: s.summary || `Sophia call${s.outcome ? ` — ${s.outcome}` : ''}${s.disposition ? ` (${s.disposition})` : ''}`,
      status: s.outcome,
      occurredAt: s.createdAt ?? new Date(),
    });
  }
  const refreshed = await getInboxConversation(organizationId, conversation.id!);
  return { conversation: refreshed ?? conversation, added };
}

function unreadByConversation(items: InboxItem[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const item of items) {
    if (item.direction === 'inbound' && !item.readAt) {
      counts.set(item.conversationId, (counts.get(item.conversationId) ?? 0) + 1);
    }
  }
  return counts;
}

export async function inboxListView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [conversations, items] = await Promise.all([
      listInboxConversations(organizationId),
      listInboxItems(organizationId),
    ]);
    const unread = unreadByConversation(items);
    const rows = [];
    for (const c of [...conversations].sort((a, b) =>
      (b.lastItemAt?.getTime() ?? 0) - (a.lastItemAt?.getTime() ?? 0))) {
      const lead = await findOrgLead(organizationId, c.leadId);
      rows.push(publicConversation(c, unread.get(c.id!) ?? 0, lead));
    }
    return {
      conversations: rows.slice(0, 200),
      totalUnread: [...unread.values()].reduce((a, b) => a + b, 0),
      note: 'Unread counts are server counts over projected inbox items (SMS inbound webhook + replies, email attempts, inbound calls, voicemail metadata, Sophia call syncs). Historical SMS rows are not backfilled.',
    };
  }, { conversations: [] as any[], totalUnread: 0, note: '' });
  return { storeAvailable, ...data };
}

export async function inboxThreadView(
  organizationId: number, conversationId: number
) {
  const conversation = await getInboxConversation(organizationId, conversationId);
  if (!conversation) throw callingNotFound('Inbox conversation');
  const lead = await requireOrgLead(organizationId, conversation.leadId);
  const { conversation: synced, added } = await syncInboxForLead(organizationId, lead);
  const items = await listInboxItems(organizationId, synced.id!);
  const sorted = [...items].sort((a, b) =>
    (a.occurredAt?.getTime() ?? 0) - (b.occurredAt?.getTime() ?? 0) ||
    (a.id ?? 0) - (b.id ?? 0));
  const unread = sorted.filter((i) => i.direction === 'inbound' && !i.readAt).length;
  return {
    conversation: publicConversation(synced, unread, lead),
    lead: {
      id: lead.id, businessName: lead.businessName,
      contactName: lead.contactName, email: lead.email,
      phoneE164: lead.phoneE164, pipelineStage: lead.pipelineStage,
      assignedUserId: lead.assignedUserId, doNotContact: lead.doNotContact,
    },
    items: sorted.slice(-500).map(publicInboxItem),
    syncedItems: added,
  };
}

export async function openInboxForLead(
  organizationId: number, leadId: number
) {
  const lead = await requireOrgLead(organizationId, leadId);
  const { conversation } = await syncInboxForLead(organizationId, lead);
  return inboxThreadView(organizationId, conversation.id!);
}

export async function assignInboxConversation(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  conversationId: number, input: any
) {
  const conversation = await getInboxConversation(organizationId, conversationId);
  if (!conversation) throw callingNotFound('Inbox conversation');
  const patch: Partial<InboxConversation> = {};
  if (input?.assignedUserId !== undefined) {
    if (input.assignedUserId === null) {
      patch.assignedUserId = null;
    } else {
      const userId = Number(input.assignedUserId);
      const team = await listDbTeamUsers(organizationId);
      if (!team.some((u) => u.id === userId)) {
        throw callingBad(`Assignee user id ${input.assignedUserId} is not in this organisation`);
      }
      patch.assignedUserId = userId;
    }
  }
  if (input?.status !== undefined) {
    if (!['open', 'closed'].includes(String(input.status))) {
      throw callingBad('status must be open|closed');
    }
    patch.status = input.status;
  }
  if (Object.keys(patch).length === 0) throw callingBad('No assignment fields supplied');
  const updated = await updateInboxConversation(organizationId, conversationId, patch);
  await auditCalling(organizationId, actor, ctx, 'inbox.conversation.assign',
    'inbox_conversation', String(conversationId), 'success', null, patch);
  const items = await listInboxItems(organizationId, conversationId);
  const unread = unreadByConversation(items).get(conversationId) ?? 0;
  const lead = await findOrgLead(organizationId, conversation.leadId);
  return { conversation: publicConversation(updated!, unread, lead) };
}

export async function markInboxConversationRead(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  conversationId: number
) {
  const conversation = await getInboxConversation(organizationId, conversationId);
  if (!conversation) throw callingNotFound('Inbox conversation');
  const items = await listInboxItems(organizationId, conversationId);
  const now = new Date();
  let marked = 0;
  for (const item of items) {
    if (item.direction === 'inbound' && !item.readAt) {
      await updateInboxItem(organizationId, item.id!, {
        readAt: now, readByUserId: actor.userId,
      });
      marked += 1;
    }
  }
  await auditCalling(organizationId, actor, ctx, 'inbox.conversation.read',
    'inbox_conversation', String(conversationId), 'success', null, { marked });
  return { marked, unreadCount: 0 };
}

export async function replyInInbox(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  conversationId: number, input: any,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {}
) {
  const conversation = await getInboxConversation(organizationId, conversationId);
  if (!conversation) throw callingNotFound('Inbox conversation');
  const lead = await requireOrgLead(organizationId, conversation.leadId);
  const channel = String(input?.channel || 'sms');
  if (!['sms', 'email'].includes(channel)) {
    throw callingBad('channel must be sms|email');
  }
  const content = String(input?.content || '').trim();
  if (!content) throw callingBad('content is required');
  const replyKey = `inbox-reply:${randomUUID()}`;

  if (channel === 'sms') {
    if (content.length > 1600) throw callingBad('SMS content exceeds 1600 characters');
    const gate = await checkSmsVoiceGates({
      organizationId, lead, channel: 'sms', now: opts.now, env: opts.env,
      transactional: true, actorUserId: actor.userId,
    });
    if (!gate.allowed) {
      await auditCalling(organizationId, actor, ctx, 'inbox.reply',
        'inbox_conversation', String(conversationId), 'denied', gate.code,
        { leadId: lead.id, channel });
      throw callingForbidden(`Reply cannot queue: ${gate.reason}`, gate.code);
    }
    const queued = await queueGatedSms({
      organizationId, actor, lead, content,
      idempotencyKey: replyKey, transactional: true, source: 'inbox_reply',
    });
    const item = await recordInboxItem({
      organizationId, leadId: lead.id, channel: 'sms', direction: 'outbound',
      sourceType: 'inbox_reply', sourceId: replyKey, body: content,
      status: 'queued',
    });
    await auditCalling(organizationId, actor, ctx, 'inbox.reply',
      'inbox_conversation', String(conversationId), 'success', null,
      { leadId: lead.id, channel, jobId: queued.jobId });
    return {
      queued: true, channel, jobId: queued.jobId,
      item: item ? publicInboxItem(item) : null, note: queued.note,
    };
  }

  const toEmail = String(input?.toEmail || lead.email || '').trim();
  const fromEmail = String(input?.fromEmail || '').trim();
  const subject = String(input?.subject || '').trim();
  if (!toEmail) throw callingBad('Lead has no email address; supply toEmail');
  if (!fromEmail) throw callingBad('fromEmail is required (verified sending domain)');
  if (!subject) throw callingBad('subject is required for email replies');
  const queued = await queueGatedEmail({
    organizationId, actor, ctx, lead, toEmail, fromEmail,
    subject, bodyText: content, kind: 'transactional',
    idempotencyKey: replyKey,
  });
  const item = await recordInboxItem({
    organizationId, leadId: lead.id, channel: 'email', direction: 'outbound',
    sourceType: 'inbox_reply', sourceId: replyKey,
    subject, body: content, status: 'queued',
  });
  await auditCalling(organizationId, actor, ctx, 'inbox.reply',
    'inbox_conversation', String(conversationId), 'success', null,
    { leadId: lead.id, channel, jobId: queued.jobId });
  return {
    queued: true, channel, jobId: queued.jobId,
    attemptId: queued.attemptId,
    item: item ? publicInboxItem(item) : null, note: queued.note,
  };
}

// ---------------------------------------------------------------------------
// Sequences
// ---------------------------------------------------------------------------

function validateSequenceSteps(input: any): Array<{
  stepType: SequenceStep['stepType']; delayMinutes: number;
  config: Record<string, unknown>;
}> {
  if (!Array.isArray(input) || input.length === 0) {
    throw callingBad('steps must be a non-empty array');
  }
  if (input.length > MAX_SEQUENCE_STEPS) {
    throw callingBad(`steps is limited to ${MAX_SEQUENCE_STEPS}`);
  }
  return input.map((raw: any, i: number) => {
    const stepType = String(raw?.stepType || raw?.type || '');
    if (!(SEQUENCE_STEP_TYPES as readonly string[]).includes(stepType)) {
      throw callingBad(
        `steps[${i}].stepType must be one of: ${SEQUENCE_STEP_TYPES.join(', ')}`,
        'SEQUENCE_STEP_TYPE_INVALID');
    }
    const delayMinutes = raw?.delayMinutes != null ? Number(raw.delayMinutes) : 0;
    if (!Number.isInteger(delayMinutes) || delayMinutes < 0 || delayMinutes > 525600) {
      throw callingBad(`steps[${i}].delayMinutes must be an integer 0..525600`);
    }
    const config: Record<string, unknown> = { ...(raw?.config || {}) };
    // Accept flat fields too (template/subject/fromEmail/taskTitle...).
    for (const key of ['template', 'subject', 'fromEmail', 'fromName', 'taskTitle', 'taskDescription', 'priority']) {
      if (raw?.[key] !== undefined && config[key] === undefined) config[key] = raw[key];
    }
    if (stepType === 'sms' && !String(config.template || '').trim()) {
      throw callingBad(`steps[${i}] sms step requires config.template`);
    }
    if (stepType === 'email') {
      if (!String(config.subject || '').trim()) {
        throw callingBad(`steps[${i}] email step requires config.subject`);
      }
      if (!String(config.template || '').trim()) {
        throw callingBad(`steps[${i}] email step requires config.template (body)`);
      }
      if (!String(config.fromEmail || '').trim()) {
        throw callingBad(`steps[${i}] email step requires config.fromEmail (verified domain)`);
      }
    }
    if (stepType === 'call_task' && !String(config.taskTitle || '').trim()) {
      config.taskTitle = 'Call lead (sequence step)';
    }
    return { stepType: stepType as SequenceStep['stepType'], delayMinutes, config };
  });
}

function validateExitConfig(input: any, existing?: Sequence) {
  const exitDispositions = input?.exitDispositions !== undefined
    ? (Array.isArray(input.exitDispositions)
        ? input.exitDispositions.map((d: any) => validateDisposition(d))
        : (() => { throw callingBad('exitDispositions must be an array'); })())
    : existing?.exitDispositions ?? [];
  let goal = existing?.goal ?? null;
  if (input?.goal !== undefined) {
    if (input.goal === null) goal = null;
    else {
      const type = String(input.goal?.type || '');
      const value = String(input.goal?.value || '').trim().slice(0, 200);
      if (!['stage', 'tag'].includes(type) || !value) {
        throw callingBad('goal must be {type: stage|tag, value} or null');
      }
      goal = { type: type as 'stage' | 'tag', value };
    }
  }
  return {
    exitOnReply: input?.exitOnReply !== undefined
      ? Boolean(input.exitOnReply) : existing?.exitOnReply ?? true,
    exitOnOptOut: input?.exitOnOptOut !== undefined
      ? Boolean(input.exitOnOptOut) : existing?.exitOnOptOut ?? true,
    exitDispositions,
    goal,
  };
}

export async function sequencesView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [sequences, steps, enrolments] = await Promise.all([
      listSequences(organizationId),
      listSequenceSteps(organizationId),
      listSequenceEnrolments(organizationId),
    ]);
    return {
      sequences: sequences.map((s) => ({
        ...publicSequence(s, steps.filter((st) => st.sequenceId === s.id)),
        enrolments: {
          total: enrolments.filter((e) => e.sequenceId === s.id).length,
          active: enrolments.filter((e) => e.sequenceId === s.id && e.status === 'active').length,
          completed: enrolments.filter((e) => e.sequenceId === s.id && e.status === 'completed').length,
          exited: enrolments.filter((e) => e.sequenceId === s.id && e.status === 'exited').length,
          blocked: enrolments.filter((e) => e.sequenceId === s.id && e.status === 'blocked').length,
        },
      })),
      enrolments: [...enrolments].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 200).map(publicEnrolment),
    };
  }, { sequences: [] as any[], enrolments: [] as any[] });
  return { storeAvailable, stepTypes: SEQUENCE_STEP_TYPES, ...data };
}

export async function createSequence(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const name = String(input?.name || '').trim().slice(0, 200);
  if (!name) throw callingBad('name is required');
  const steps = validateSequenceSteps(input?.steps);
  const exit = validateExitConfig(input);
  const created = await insertSequence({
    id: null, organizationId, name,
    description: String(input?.description || '').trim().slice(0, 2000) || null,
    status: 'active', ...exit,
    createdByUserId: actor.userId, archivedAt: null,
    createdAt: null, updatedAt: null,
  });
  const savedSteps: SequenceStep[] = [];
  for (const [index, step] of steps.entries()) {
    const saved = await insertSequenceStep({
      id: null, organizationId, sequenceId: created!.id!,
      stepIndex: index, stepType: step.stepType,
      delayMinutes: step.delayMinutes, config: step.config,
      createdAt: null, updatedAt: null,
    });
    if (saved) savedSteps.push(saved);
  }
  await auditCalling(organizationId, actor, ctx, 'sequence.create',
    'sequence', String(created!.id), 'success', null,
    { name, steps: steps.length });
  return { sequence: publicSequence(created!, savedSteps) };
}

export async function updateSequenceRecord(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  sequenceId: number, input: any
) {
  const existing = await getSequence(organizationId, sequenceId);
  if (!existing || existing.archivedAt) throw callingNotFound('Sequence');
  const patch: Partial<Sequence> = {};
  if (input?.name !== undefined) {
    const name = String(input.name || '').trim().slice(0, 200);
    if (!name) throw callingBad('name is required');
    patch.name = name;
  }
  if (input?.description !== undefined) {
    patch.description = String(input.description || '').trim().slice(0, 2000) || null;
  }
  if (input?.status !== undefined) {
    if (!['active', 'paused', 'archived'].includes(String(input.status))) {
      throw callingBad('status must be active|paused|archived');
    }
    patch.status = input.status;
    if (input.status === 'archived') patch.archivedAt = new Date();
  }
  if (['exitOnReply', 'exitOnOptOut', 'exitDispositions', 'goal']
    .some((k) => input?.[k] !== undefined)) {
    Object.assign(patch, validateExitConfig(input, existing));
  }
  let steps: SequenceStep[] | null = null;
  if (input?.steps !== undefined) {
    const active = (await listSequenceEnrolments(organizationId, sequenceId))
      .filter((e) => e.status === 'active');
    if (active.length > 0) {
      throw callingConflict(
        'Steps cannot change while enrolments are active; pause/archive and let them finish, or create a new sequence',
        'SEQUENCE_STEPS_LOCKED');
    }
    steps = validateSequenceSteps(input.steps) as any;
  }
  const updated = Object.keys(patch).length
    ? await updateSequence(organizationId, sequenceId, patch)
    : existing;
  if (steps) {
    await deleteSequenceSteps(organizationId, sequenceId);
    for (const [index, step] of (steps as any[]).entries()) {
      await insertSequenceStep({
        id: null, organizationId, sequenceId, stepIndex: index,
        stepType: step.stepType, delayMinutes: step.delayMinutes,
        config: step.config, createdAt: null, updatedAt: null,
      });
    }
  }
  await auditCalling(organizationId, actor, ctx, 'sequence.update',
    'sequence', String(sequenceId), 'success', null,
    { patch: Object.keys(patch), stepsReplaced: Boolean(steps) });
  const currentSteps = await listSequenceSteps(organizationId, sequenceId);
  return { sequence: publicSequence(updated!, currentSteps) };
}

async function scheduleStepJob(params: {
  organizationId: number;
  actor: CallingActor;
  enrolment: SequenceEnrolment;
  stepIndex: number;
  delayMinutes: number;
  attemptTag: string;
}) {
  const runAfter = new Date(Date.now() + params.delayMinutes * 60000);
  const { job, duplicate } = await getJobStore().enqueue({
    organizationId: params.organizationId,
    jobType: 'sequence_step',
    idempotencyKey:
      `sequence-enrolment:${params.enrolment.id}:step:${params.stepIndex}:${params.attemptTag}`,
    payload: {
      enrolmentId: params.enrolment.id,
      sequenceId: params.enrolment.sequenceId,
      stepIndex: params.stepIndex,
      _actor: {
        id: params.actor.userId, email: params.actor.email,
        role: params.actor.role, organizationId: params.organizationId,
      },
    },
    leadId: params.enrolment.leadId,
    runAfter,
    createdByUserId: params.actor.userId,
  });
  await updateSequenceEnrolment(params.organizationId, params.enrolment.id!, {
    jobId: job.id, nextStepAt: runAfter,
  });
  return { jobId: job.id, duplicate, runAfter };
}

export async function enrolInSequence(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  sequenceId: number, input: any
) {
  const sequence = await getSequence(organizationId, sequenceId);
  if (!sequence || sequence.archivedAt) throw callingNotFound('Sequence');
  if (sequence.status !== 'active') {
    throw callingConflict(`Sequence is ${sequence.status}; enrolment requires active`,
      'SEQUENCE_NOT_ACTIVE');
  }
  const steps = await listSequenceSteps(organizationId, sequenceId);
  if (!steps.length) throw callingConflict('Sequence has no steps', 'SEQUENCE_NO_STEPS');

  let leadIds: number[] = [];
  let source = 'lead_ids';
  let segmentId: number | null = null;
  if (input?.segmentId != null) {
    segmentId = Number(input.segmentId);
    const audience = await resolveSegmentAudience(organizationId, actor, segmentId);
    leadIds = audience.leads.map((l) => l.id);
    source = 'segment';
  } else if (Array.isArray(input?.leadIds) && input.leadIds.length) {
    const audience = await resolveLeadAudience(organizationId, actor, input.leadIds);
    if (audience.missingIds.length) {
      throw callingNotFound(`Lead(s) ${audience.missingIds.join(', ')}`);
    }
    leadIds = audience.leads.map((l) => l.id);
  } else {
    throw callingBad('Supply segmentId or leadIds to enrol');
  }
  if (leadIds.length > MAX_ENROLMENT_LEADS) {
    throw callingBad(`Enrolment is limited to ${MAX_ENROLMENT_LEADS} leads per call`);
  }

  const existing = await listSequenceEnrolments(organizationId, sequenceId);
  const activeLeadIds = new Set(
    existing.filter((e) => e.status === 'active').map((e) => e.leadId));
  const enrolled: any[] = [];
  const skipped: any[] = [];
  const firstStep = [...steps].sort((a, b) => a.stepIndex - b.stepIndex)[0];
  for (const leadId of leadIds) {
    if (activeLeadIds.has(leadId)) {
      skipped.push({ leadId, reason: 'already_active' });
      continue;
    }
    const enrolment = await insertSequenceEnrolment({
      id: null, organizationId, sequenceId, leadId, status: 'active',
      currentStepIndex: 0, source, segmentId, exitReason: null,
      jobId: null, enrolledByUserId: actor.userId,
      enrolledAt: new Date(), nextStepAt: null, completedAt: null,
      createdAt: null, updatedAt: null,
    });
    const scheduled = await scheduleStepJob({
      organizationId, actor, enrolment: enrolment!,
      stepIndex: 0, delayMinutes: firstStep.delayMinutes,
      attemptTag: 'initial',
    });
    enrolled.push({
      ...publicEnrolment(enrolment!),
      jobId: scheduled.jobId,
      nextStepAt: scheduled.runAfter.toISOString(),
    });
  }
  await auditCalling(organizationId, actor, ctx, 'sequence.enrol',
    'sequence', String(sequenceId), 'success', null,
    { source, segmentId, enrolled: enrolled.length, skipped: skipped.length });
  return {
    enrolled: enrolled.length, skipped,
    enrolments: enrolled,
    note: 'Steps execute on the durable queue (cron drain) and re-check exit conditions + gates at each step. Nothing has been sent yet.',
  };
}

export async function cancelEnrolment(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  enrolmentId: number
) {
  const enrolment = await getSequenceEnrolment(organizationId, enrolmentId);
  if (!enrolment) throw callingNotFound('Sequence enrolment');
  if (enrolment.status !== 'active') {
    throw callingConflict(`Enrolment is ${enrolment.status}`, 'ENROLMENT_STATE');
  }
  const updated = await updateSequenceEnrolment(organizationId, enrolmentId, {
    status: 'cancelled', exitReason: 'cancelled_by_operator',
    completedAt: new Date(), nextStepAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'sequence.enrolment.cancel',
    'sequence_enrolment', String(enrolmentId));
  return { enrolment: publicEnrolment(updated!) };
}

async function leadTagKeys(organizationId: number, leadId: number): Promise<Set<string>> {
  const [tags, assignments] = await Promise.all([
    listLeadTags(organizationId).catch(() => []),
    listLeadTagAssignments(organizationId).catch(() => []),
  ]);
  const mine = new Set(assignments.filter((a) => a.leadId === leadId).map((a) => a.tagId));
  const keys = new Set<string>();
  for (const tag of tags) {
    if (mine.has(tag.id!)) {
      keys.add(String(tag.id));
      keys.add(String((tag as any).slug || '').toLowerCase());
      keys.add(String(tag.name || '').toLowerCase());
    }
  }
  return keys;
}

/** Exit-condition check, run before every step and on reply. */
export async function sequenceExitReason(params: {
  organizationId: number;
  sequence: Sequence;
  enrolment: SequenceEnrolment;
  lead: AutomationLead;
}): Promise<string | null> {
  const { organizationId, sequence, enrolment, lead } = params;
  const enrolledAt = enrolment.enrolledAt?.getTime() ?? 0;
  if (sequence.exitOnOptOut && lead.doNotContact) return 'opt_out';
  if (sequence.exitOnReply) {
    const items = await listInboxItems(organizationId);
    const replied = items.some((i) =>
      i.leadId === lead.id && i.direction === 'inbound' &&
      (i.occurredAt?.getTime() ?? 0) > enrolledAt);
    if (replied) return 'reply_received';
    const leadSms: any[] = Array.isArray(lead.raw?.sms) ? lead.raw.sms : [];
    const smsReply = leadSms.some((sms) =>
      String(sms?.direction || '').toLowerCase() === 'inbound' &&
      new Date(sms?.createdAt || sms?.sentAt || 0).getTime() > enrolledAt);
    if (smsReply) return 'reply_received';
  }
  if ((sequence.exitDispositions ?? []).length) {
    const records = await listCallDispositionRecords(organizationId).catch(() => []);
    const hit = records.find((r) =>
      r.leadId === lead.id &&
      (sequence.exitDispositions ?? []).includes(r.disposition) &&
      (r.createdAt?.getTime() ?? 0) > enrolledAt);
    if (hit) return `disposition:${hit.disposition}`;
  }
  if (sequence.goal?.type === 'stage' &&
      lead.pipelineStage === sequence.goal.value) {
    return `goal_stage:${sequence.goal.value}`;
  }
  if (sequence.goal?.type === 'tag') {
    const keys = await leadTagKeys(organizationId, lead.id);
    if (keys.has(sequence.goal.value.toLowerCase()) || keys.has(sequence.goal.value)) {
      return `goal_tag:${sequence.goal.value}`;
    }
  }
  return null;
}

export async function executeSequenceStep(params: {
  organizationId: number;
  enrolmentId: number;
  actor: CallingActor;
  ctx?: CallingCtx;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<{ enrolment: SequenceEnrolment; held: boolean; reason: string }> {
  const { organizationId, actor } = params;
  const ctx = params.ctx ?? { ip: 'job-queue', userAgent: null };
  const enrolment = await getSequenceEnrolment(organizationId, params.enrolmentId);
  if (!enrolment) throw callingNotFound('Sequence enrolment');
  if (enrolment.status !== 'active') {
    return { enrolment, held: false, reason: `enrolment_${enrolment.status}` };
  }
  const sequence = await getSequence(organizationId, enrolment.sequenceId);
  if (!sequence) throw callingNotFound('Sequence');
  if (sequence.status !== 'active') {
    // Held, not failed: resume with manual advance once re-activated.
    await updateSequenceEnrolment(organizationId, enrolment.id!, { nextStepAt: null });
    return { enrolment, held: true, reason: `sequence_${sequence.status}` };
  }
  const steps = [...await listSequenceSteps(organizationId, sequence.id!)]
    .sort((a, b) => a.stepIndex - b.stepIndex);
  const step = steps.find((s) => s.stepIndex === enrolment.currentStepIndex);
  if (!step) {
    const done = await updateSequenceEnrolment(organizationId, enrolment.id!, {
      status: 'completed', completedAt: new Date(), nextStepAt: null,
    });
    return { enrolment: done!, held: false, reason: 'completed' };
  }
  const lead = await requireOrgLead(organizationId, enrolment.leadId);

  const recordRun = (patch: Partial<SequenceStepRun>) =>
    insertSequenceStepRun({
      id: null, organizationId, enrolmentId: enrolment.id!,
      sequenceId: sequence.id!, leadId: lead.id,
      stepIndex: step.stepIndex, stepType: step.stepType,
      status: 'queued', gateCode: null, gateReason: null,
      externalJobId: null, taskId: null, result: null, jobId: null,
      ranAt: new Date(), createdAt: null, updatedAt: null, ...patch,
    });

  const exit = await sequenceExitReason({ organizationId, sequence, enrolment, lead });
  if (exit) {
    await recordRun({ status: 'exited', gateCode: 'SEQUENCE_EXIT', gateReason: exit });
    const exited = await updateSequenceEnrolment(organizationId, enrolment.id!, {
      status: 'exited', exitReason: exit,
      completedAt: new Date(), nextStepAt: null,
    });
    await auditCalling(organizationId, actor, ctx, 'sequence.enrolment.exit',
      'sequence_enrolment', String(enrolment.id), 'success', exit,
      { sequenceId: sequence.id, leadId: lead.id });
    return { enrolment: exited!, held: false, reason: exit };
  }

  const block = async (code: string, reason: string) => {
    await recordRun({ status: 'blocked', gateCode: code, gateReason: reason });
    const blocked = await updateSequenceEnrolment(organizationId, enrolment.id!, {
      status: 'blocked', exitReason: code,
      completedAt: new Date(), nextStepAt: null,
    });
    await auditCalling(organizationId, actor, ctx, 'sequence.step.blocked',
      'sequence_enrolment', String(enrolment.id), 'denied', code,
      { sequenceId: sequence.id, leadId: lead.id, stepIndex: step.stepIndex });
    return { enrolment: blocked!, held: false, reason: code };
  };

  try {
    if (step.stepType === 'sms') {
      const content = renderTemplate(String(step.config.template || ''), lead);
      const gate = await checkSmsVoiceGates({
        organizationId, lead, channel: 'sms',
        now: params.now, env: params.env, actorUserId: actor.userId,
      });
      if (!gate.allowed) return block(gate.code, gate.reason);
      const queued = await queueGatedSms({
        organizationId, actor, lead, content,
        idempotencyKey: `sequence-enrolment:${enrolment.id}:step:${step.stepIndex}:sms`,
        source: 'sequence_step',
      });
      await recordRun({
        status: 'sent_queued', externalJobId: queued.jobId,
        gateCode: 'OK', gateReason: 'Consent and compliance gates passed',
        result: { content, duplicate: queued.duplicate, note: queued.note },
      });
      await recordInboxItem({
        organizationId, leadId: lead.id, channel: 'sms', direction: 'outbound',
        sourceType: 'sequence_step',
        sourceId: `enrolment:${enrolment.id}:step:${step.stepIndex}`,
        body: content, status: 'queued',
      }).catch(() => null);
    } else if (step.stepType === 'email') {
      if (!lead.email) return block('NO_EMAIL', 'Lead has no email address');
      const queued = await queueGatedEmail({
        organizationId, actor, ctx, lead,
        toEmail: lead.email,
        fromEmail: String(step.config.fromEmail || ''),
        fromName: step.config.fromName ? String(step.config.fromName) : null,
        subject: renderTemplate(String(step.config.subject || ''), lead),
        bodyText: renderTemplate(String(step.config.template || ''), lead),
        kind: 'marketing',
        idempotencyKey: `sequence-enrolment:${enrolment.id}:step:${step.stepIndex}:email`,
      });
      await recordRun({
        status: 'sent_queued', externalJobId: queued.jobId,
        gateCode: 'OK', gateReason: 'Email gates passed at enqueue; re-checked at send',
        result: { attemptId: queued.attemptId, duplicate: queued.duplicate, note: queued.note },
      });
    } else {
      const task = await insertCallFollowupTask({
        id: null, organizationId, leadId: lead.id,
        inboundCallId: null, voicemailId: null,
        title: renderTemplate(String(step.config.taskTitle || 'Call lead'), lead),
        description: step.config.taskDescription
          ? renderTemplate(String(step.config.taskDescription), lead) : null,
        status: 'open',
        priority: ['low', 'normal', 'high', 'urgent'].includes(String(step.config.priority))
          ? step.config.priority as any : 'normal',
        dueAt: new Date(Date.now() + 4 * 3600 * 1000),
        assignedUserId: lead.assignedUserId,
        completedAt: null, completedByUserId: null,
        createdAt: null, updatedAt: null,
      });
      await recordRun({
        status: 'task_created', taskId: task!.id,
        gateCode: 'OK', gateReason: 'Call task created; no call was placed',
        result: { taskId: task!.id },
      });
    }
  } catch (err: any) {
    // Gate-style failures (email provider/domain/consent) block the
    // enrolment honestly instead of silently skipping the step.
    return block(err?.code || 'SEQUENCE_STEP_FAILED', String(err?.message || err));
  }

  const nextIndex = enrolment.currentStepIndex + 1;
  const nextStep = steps.find((s) => s.stepIndex === nextIndex);
  await auditCalling(organizationId, actor, ctx, 'sequence.step.executed',
    'sequence_enrolment', String(enrolment.id), 'success', null,
    { sequenceId: sequence.id, leadId: lead.id, stepIndex: step.stepIndex, stepType: step.stepType });
  if (!nextStep) {
    const done = await updateSequenceEnrolment(organizationId, enrolment.id!, {
      status: 'completed', currentStepIndex: nextIndex,
      completedAt: new Date(), nextStepAt: null,
    });
    return { enrolment: done!, held: false, reason: 'completed' };
  }
  const advanced = await updateSequenceEnrolment(organizationId, enrolment.id!, {
    currentStepIndex: nextIndex,
  });
  const runs = await listSequenceStepRuns(organizationId, enrolment.id!);
  await scheduleStepJob({
    organizationId, actor, enrolment: advanced!,
    stepIndex: nextIndex, delayMinutes: nextStep.delayMinutes,
    attemptTag: `after-${runs.length}`,
  });
  const refreshed = await getSequenceEnrolment(organizationId, enrolment.id!);
  return { enrolment: refreshed!, held: false, reason: 'step_executed' };
}

/** Durable-queue handler for job type 'sequence_step'. */
export async function sequenceStepJobHandler(job: OutboundJob) {
  const enrolmentId = Number((job.payload as any)?.enrolmentId);
  if (!enrolmentId) {
    const err: any = new Error('sequence_step job missing enrolmentId');
    err.terminal = true;
    throw err;
  }
  const actorRaw: any = (job.payload as any)?._actor || {};
  const { enrolment, held, reason } = await executeSequenceStep({
    organizationId: job.organizationId, enrolmentId,
    actor: {
      userId: Number(actorRaw.id ?? job.createdByUserId ?? 0) || null,
      email: actorRaw.email ?? null,
      role: actorRaw.role ?? 'system',
    } as CallingActor,
  });
  return {
    result: { enrolmentId, status: enrolment.status, held, reason },
    providerRef: null,
  };
}

export async function enrolmentDetailView(
  organizationId: number, enrolmentId: number
) {
  const enrolment = await getSequenceEnrolment(organizationId, enrolmentId);
  if (!enrolment) throw callingNotFound('Sequence enrolment');
  const runs = await listSequenceStepRuns(organizationId, enrolmentId);
  return {
    enrolment: publicEnrolment(enrolment),
    stepRuns: [...runs].sort((a, b) => (a.id ?? 0) - (b.id ?? 0)).map(publicStepRun),
  };
}

/**
 * Inbound reply seam: record the inbox item, stop sequences, and
 * emit workflow reply triggers. Wired to the Telnyx SMS webhook in
 * server.ts and exposed via the automation API for other channels.
 * Idempotent per externalRef. Store-unavailable (pre-migration)
 * degrades to a no-op result instead of breaking the webhook.
 */
export async function handleInboundReply(params: {
  organizationId: number;
  leadId: number;
  channel: 'sms' | 'email' | 'call' | 'voicemail';
  body: string;
  externalRef: string;
  occurredAt?: Date;
  actor?: CallingActor;
}): Promise<{
  recorded: boolean; duplicate: boolean; optOut: boolean;
  exitedEnrolments: number; workflowRuns: number; storeAvailable: boolean;
}> {
  const actor: CallingActor = params.actor ??
    ({ userId: null, email: null, role: 'system' } as CallingActor);
  const ctx: CallingCtx = { ip: 'inbound-reply', userAgent: null };
  try {
    const lead = await requireOrgLead(params.organizationId, params.leadId);
    const item = await recordInboxItem({
      organizationId: params.organizationId, leadId: lead.id,
      channel: params.channel, direction: 'inbound',
      sourceType: `inbound_${params.channel}`,
      sourceId: params.externalRef,
      body: params.body, status: 'received',
      occurredAt: params.occurredAt ?? new Date(),
    });
    const optOut = params.channel === 'sms' &&
      checkInboundSmsAction(params.body).isOptOut;

    let exited = 0;
    const enrolments = await listSequenceEnrolments(params.organizationId);
    for (const enrolment of enrolments.filter(
      (e) => e.leadId === lead.id && e.status === 'active')) {
      const sequence = await getSequence(params.organizationId, enrolment.sequenceId);
      if (!sequence) continue;
      const shouldExit = optOut
        ? sequence.exitOnOptOut || sequence.exitOnReply
        : sequence.exitOnReply;
      if (!shouldExit) continue;
      await updateSequenceEnrolment(params.organizationId, enrolment.id!, {
        status: 'exited',
        exitReason: optOut ? 'opt_out' : 'reply_received',
        completedAt: new Date(), nextStepAt: null,
      });
      exited += 1;
      await auditCalling(params.organizationId, actor, ctx,
        'sequence.enrolment.exit', 'sequence_enrolment', String(enrolment.id),
        'success', optOut ? 'opt_out' : 'reply_received',
        { sequenceId: sequence.id, leadId: lead.id, channel: params.channel });
    }

    // Workflow reply triggers (lazy import avoids a module cycle:
    // workflowService does not import this file).
    let workflowRuns = 0;
    try {
      const { emitWorkflowTriggerForLead } = await import('./workflowService.js');
      const emitted = await emitWorkflowTriggerForLead({
        organizationId: params.organizationId, actor, ctx,
        triggerType: 'reply_received', lead,
        context: {
          channel: params.channel, body: params.body,
          externalRef: params.externalRef, optOut,
        },
        idempotencyKey: `reply:${params.channel}:${params.externalRef}`,
      });
      workflowRuns = emitted.runs.length;
    } catch (err: any) {
      console.error('[automation] reply workflow trigger failed', err?.message || err);
    }

    // MCA-049: conversation.reply webhook (lazy import; never throws
    // into the inbound path, idempotent per external ref).
    if (item) {
      try {
        const { emitWebhookEvent } = await import('./publicApiService.js');
        await emitWebhookEvent({
          organizationId: params.organizationId, eventType: 'conversation.reply',
          data: {
            leadId: lead.id, channel: params.channel, body: params.body,
            externalRef: params.externalRef, optOut,
          },
          idempotencySuffix: `reply-${params.channel}-${params.externalRef}`,
        });
      } catch (err: any) {
        console.error('[webhooks] conversation.reply emit failed', err?.message || err);
      }
    }

    return {
      recorded: Boolean(item), duplicate: !item, optOut,
      exitedEnrolments: exited, workflowRuns, storeAvailable: true,
    };
  } catch (err: any) {
    if (err?.code === 'CALLING_STORE_UNAVAILABLE') {
      return {
        recorded: false, duplicate: false, optOut: false,
        exitedEnrolments: 0, workflowRuns: 0, storeAvailable: false,
      };
    }
    throw err;
  }
}
