/**
 * Native workflow builder (Sprint 5 batch C, MCA-048).
 *
 * Definitions (trigger + conditions + actions) are versioned per
 * workflow: draft -> publish (previous published superseded) ->
 * rollback re-publishes a superseded version; published versions are
 * immutable. Triggers: lead_created, stage_changed, reply_received,
 * no_reply_timer, tag_added, segment_entry. Trigger handling is
 * idempotent per (org, idempotency_key) — a duplicate emit returns
 * the existing run and never re-executes.
 *
 * Actions: internal (add_tag, assign_lead, create_task, set_stage)
 * execute in-process org-scoped; external (send_sms, send_email,
 * place_ai_call, webhook_out) run via a recorded manager approval
 * (default) or, when the action is configured approvalMode:'gates',
 * through the same consent/compliance gates immediately — either
 * way the durable dispatchers re-check gates at send time.
 * webhook_out is HMAC-SHA256 signed with
 * WORKFLOW_WEBHOOK_SIGNING_SECRET and refused (fail-closed) when
 * the secret is unset or the URL is not public https.
 *
 * Dry-run evaluates trigger match + conditions and reports the
 * planned actions with NO effects (no tags, tasks, jobs, approvals
 * or webhook calls). Every run/step is logged.
 *
 * Trigger emission: reply_received is wired to the inbound SMS
 * webhook (sequenceInboxService.handleInboundReply) and the
 * automation API; no_reply_timer runs from the cron sweep over
 * inbox conversations; the remaining triggers emit through the
 * authenticated API / emitWorkflowTrigger service seam (callers in
 * lead-creation/stage/tag paths can adopt it without changing the
 * definition format) — stated honestly in SPRINT-5-NOTES.
 */
import { createHmac } from 'node:crypto';
import { listDbTeamUsers, updateDbLead } from '../db/repository.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import {
  listLeadTagAssignments,
  listLeadTags,
} from '../db/leadManagementRepository.js';
import {
  getWorkflow,
  getWorkflowApproval,
  getWorkflowRun,
  getWorkflowVersion,
  insertCallFollowupTask,
  insertWorkflow,
  insertWorkflowVersion,
  insertWorkflowApproval,
  insertWorkflowRun,
  insertWorkflowRunStep,
  listInboxConversations,
  listWorkflowApprovals,
  listWorkflowRunSteps,
  listWorkflowRuns,
  listWorkflowVersions,
  listWorkflows,
  listWorkflowsServiceLookup,
  updateWorkflow,
  updateWorkflowApproval,
  updateWorkflowRun,
  updateWorkflowRunStep,
  updateWorkflowVersion,
  type Workflow,
  type WorkflowApproval,
  type WorkflowRun,
  type WorkflowRunStep,
  type WorkflowVersion,
} from '../db/callingRepository.js';
import {
  auditCalling,
  callingBad,
  callingConflict,
  callingForbidden,
  callingNotFound,
  readDegradingCalling,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';
import {
  checkSmsVoiceGates,
  findOrgLead,
  queueGatedAiCall,
  queueGatedEmail,
  queueGatedSms,
  renderTemplate,
  requireOrgLead,
  type AutomationLead,
} from './automationCore.js';
import {
  assignTags,
  resolveSegmentAudience,
} from './leadManagementService.js';
import type { OutboundJob } from './jobQueue.js';

export const WORKFLOW_TRIGGER_TYPES = [
  'lead_created', 'stage_changed', 'reply_received',
  'no_reply_timer', 'tag_added', 'segment_entry',
] as const;

export const WORKFLOW_CONDITION_FIELDS = [
  'pipeline_stage', 'city', 'state', 'niche', 'lead_score',
  'assigned_user_id', 'do_not_contact', 'has_email', 'has_phone',
  'tag', 'reply_text',
] as const;

export const WORKFLOW_CONDITION_OPERATORS = [
  'eq', 'neq', 'contains', 'not_contains', 'in', 'gt', 'gte', 'lt', 'lte',
  'is_empty', 'is_not_empty',
] as const;

export const WORKFLOW_INTERNAL_ACTIONS = [
  'add_tag', 'assign_lead', 'create_task', 'set_stage',
] as const;
export const WORKFLOW_EXTERNAL_ACTIONS = [
  'send_sms', 'send_email', 'place_ai_call', 'webhook_out',
] as const;
export const WORKFLOW_ACTION_TYPES = [
  ...WORKFLOW_INTERNAL_ACTIONS, ...WORKFLOW_EXTERNAL_ACTIONS,
] as const;

const MAX_WORKFLOW_ACTIONS = 25;
const MAX_WORKFLOW_CONDITIONS = 25;
const APPROVAL_TTL_HOURS = 72;

export interface WorkflowTriggerDef {
  type: string;
  config: Record<string, unknown>;
}
export interface WorkflowConditionDef {
  field: string;
  operator: string;
  value?: unknown;
}
export interface WorkflowActionDef {
  type: string;
  config: Record<string, unknown>;
}
export interface WorkflowDefinition {
  trigger: WorkflowTriggerDef;
  conditions: WorkflowConditionDef[];
  actions: WorkflowActionDef[];
}

// ---------------------------------------------------------------------------
// Definition validation
// ---------------------------------------------------------------------------

export function validateWorkflowDefinition(input: any): WorkflowDefinition {
  const triggerType = String(input?.trigger?.type || '');
  if (!(WORKFLOW_TRIGGER_TYPES as readonly string[]).includes(triggerType)) {
    throw callingBad(
      `trigger.type must be one of: ${WORKFLOW_TRIGGER_TYPES.join(', ')}`,
      'WORKFLOW_TRIGGER_INVALID');
  }
  const triggerConfig: Record<string, unknown> = { ...(input?.trigger?.config || {}) };
  if (triggerType === 'no_reply_timer') {
    const hours = Number(triggerConfig.hours ?? 72);
    if (!Number.isFinite(hours) || hours < 1 || hours > 8760) {
      throw callingBad('trigger.config.hours must be 1..8760 for no_reply_timer');
    }
    triggerConfig.hours = hours;
  }
  if (triggerType === 'segment_entry' && triggerConfig.segmentId != null &&
      !Number.isInteger(Number(triggerConfig.segmentId))) {
    throw callingBad('trigger.config.segmentId must be an integer');
  }

  const conditionsIn = input?.conditions ?? [];
  if (!Array.isArray(conditionsIn) || conditionsIn.length > MAX_WORKFLOW_CONDITIONS) {
    throw callingBad(`conditions must be an array of at most ${MAX_WORKFLOW_CONDITIONS}`);
  }
  const conditions: WorkflowConditionDef[] = conditionsIn.map((raw: any, i: number) => {
    const field = String(raw?.field || '');
    const operator = String(raw?.operator || '');
    if (!(WORKFLOW_CONDITION_FIELDS as readonly string[]).includes(field)) {
      throw callingBad(
        `conditions[${i}].field must be one of: ${WORKFLOW_CONDITION_FIELDS.join(', ')}`,
        'WORKFLOW_CONDITION_INVALID');
    }
    if (!(WORKFLOW_CONDITION_OPERATORS as readonly string[]).includes(operator)) {
      throw callingBad(
        `conditions[${i}].operator must be one of: ${WORKFLOW_CONDITION_OPERATORS.join(', ')}`,
        'WORKFLOW_CONDITION_INVALID');
    }
    if (!['is_empty', 'is_not_empty'].includes(operator) &&
        (raw?.value === undefined || raw?.value === null || raw?.value === '')) {
      throw callingBad(`conditions[${i}].value is required for "${operator}"`);
    }
    if (operator === 'in' && !Array.isArray(raw?.value)) {
      throw callingBad(`conditions[${i}].value must be an array for "in"`);
    }
    return { field, operator, value: raw?.value };
  });

  const actionsIn = input?.actions;
  if (!Array.isArray(actionsIn) || actionsIn.length === 0 ||
      actionsIn.length > MAX_WORKFLOW_ACTIONS) {
    throw callingBad(`actions must list 1..${MAX_WORKFLOW_ACTIONS} actions`);
  }
  const actions: WorkflowActionDef[] = actionsIn.map((raw: any, i: number) => {
    const type = String(raw?.type || '');
    if (!(WORKFLOW_ACTION_TYPES as readonly string[]).includes(type)) {
      throw callingBad(
        `actions[${i}].type must be one of: ${WORKFLOW_ACTION_TYPES.join(', ')}`,
        'WORKFLOW_ACTION_INVALID');
    }
    const config: Record<string, unknown> = { ...(raw?.config || {}) };
    for (const key of ['tagId', 'assignedUserId', 'taskTitle', 'taskDescription',
      'priority', 'stage', 'template', 'subject', 'fromEmail', 'fromName',
      'toEmail', 'url', 'approvalMode']) {
      if (raw?.[key] !== undefined && config[key] === undefined) config[key] = raw[key];
    }
    const external = (WORKFLOW_EXTERNAL_ACTIONS as readonly string[]).includes(type);
    if (external) {
      const approvalMode = String(config.approvalMode || 'approval');
      if (!['approval', 'gates'].includes(approvalMode)) {
        throw callingBad(`actions[${i}].config.approvalMode must be approval|gates`);
      }
      config.approvalMode = approvalMode;
    }
    switch (type) {
      case 'add_tag':
        if (!Number.isInteger(Number(config.tagId)) || Number(config.tagId) <= 0) {
          throw callingBad(`actions[${i}] add_tag requires config.tagId`);
        }
        config.tagId = Number(config.tagId);
        break;
      case 'assign_lead':
        if (!Number.isInteger(Number(config.assignedUserId)) ||
            Number(config.assignedUserId) <= 0) {
          throw callingBad(`actions[${i}] assign_lead requires config.assignedUserId`);
        }
        config.assignedUserId = Number(config.assignedUserId);
        break;
      case 'create_task':
        if (!String(config.taskTitle || '').trim()) config.taskTitle = 'Workflow follow-up task';
        break;
      case 'set_stage':
        if (!String(config.stage || '').trim()) {
          throw callingBad(`actions[${i}] set_stage requires config.stage`);
        }
        break;
      case 'send_sms':
        if (!String(config.template || '').trim()) {
          throw callingBad(`actions[${i}] send_sms requires config.template`);
        }
        break;
      case 'send_email':
        if (!String(config.subject || '').trim() ||
            !String(config.template || '').trim() ||
            !String(config.fromEmail || '').trim()) {
          throw callingBad(
            `actions[${i}] send_email requires config.subject, config.template and config.fromEmail`);
        }
        break;
      case 'webhook_out': {
        const url = String(config.url || '').trim();
        validateWebhookUrl(url, i);
        config.url = url;
        break;
      }
      default:
        break;
    }
    return { type, config };
  });

  return {
    trigger: { type: triggerType, config: triggerConfig },
    conditions,
    actions,
  };
}

function validateWebhookUrl(url: string, index?: number): URL {
  const where = index != null ? `actions[${index}] webhook_out` : 'webhook_out';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw callingBad(`${where} requires a valid config.url`, 'WORKFLOW_WEBHOOK_URL_INVALID');
  }
  if (parsed.protocol !== 'https:') {
    throw callingBad(`${where} url must be https`, 'WORKFLOW_WEBHOOK_URL_INVALID');
  }
  const host = parsed.hostname.toLowerCase();
  const privateHost =
    host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
    /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1' || host === '[::1]';
  if (privateHost) {
    throw callingBad(
      `${where} url must be a public https endpoint (private/loopback hosts are refused)`,
      'WORKFLOW_WEBHOOK_URL_INVALID');
  }
  return parsed;
}

export function webhookSigningConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(String(env.WORKFLOW_WEBHOOK_SIGNING_SECRET || '').trim());
}

// Test seam: mocked webhook fetch (no real webhook calls in tests).
let fetchOverride: typeof fetch | null = null;
export function __setWorkflowFetchForTest(fn: typeof fetch | null) {
  fetchOverride = fn;
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export function publicWorkflow(w: Workflow, versions: WorkflowVersion[] = []) {
  const published = versions.find((v) => v.status === 'published') ?? null;
  return {
    id: w.id, name: w.name, description: w.description, status: w.status,
    publishedVersion: published ? published.version : null,
    versions: [...versions].sort((a, b) => a.version - b.version)
      .map(publicWorkflowVersion),
    createdByUserId: w.createdByUserId,
    archivedAt: w.archivedAt?.toISOString() ?? null,
    createdAt: w.createdAt?.toISOString() ?? null,
    updatedAt: w.updatedAt?.toISOString() ?? null,
  };
}

export function publicWorkflowVersion(v: WorkflowVersion) {
  return {
    id: v.id, workflowId: v.workflowId, version: v.version, status: v.status,
    definition: v.definition, notes: v.notes,
    createdByUserId: v.createdByUserId,
    publishedByUserId: v.publishedByUserId,
    publishedAt: v.publishedAt?.toISOString() ?? null,
    supersededAt: v.supersededAt?.toISOString() ?? null,
    createdAt: v.createdAt?.toISOString() ?? null,
  };
}

export function publicWorkflowRun(r: WorkflowRun) {
  return {
    id: r.id, workflowId: r.workflowId, workflowVersionId: r.workflowVersionId,
    version: r.version, leadId: r.leadId, triggerType: r.triggerType,
    triggerContext: r.triggerContext, idempotencyKey: r.idempotencyKey,
    status: r.status, dryRun: r.dryRun, jobId: r.jobId,
    result: r.result, error: r.error,
    createdByUserId: r.createdByUserId,
    startedAt: r.startedAt?.toISOString() ?? null,
    completedAt: r.completedAt?.toISOString() ?? null,
    createdAt: r.createdAt?.toISOString() ?? null,
  };
}

export function publicWorkflowRunStep(s: WorkflowRunStep) {
  return {
    id: s.id, workflowRunId: s.workflowRunId, stepIndex: s.stepIndex,
    actionType: s.actionType, status: s.status, approvalId: s.approvalId,
    externalJobId: s.externalJobId, result: s.result, error: s.error,
    startedAt: s.startedAt?.toISOString() ?? null,
    completedAt: s.completedAt?.toISOString() ?? null,
  };
}

export function publicWorkflowApproval(a: WorkflowApproval) {
  return {
    id: a.id, workflowRunId: a.workflowRunId,
    workflowRunStepId: a.workflowRunStepId, workflowId: a.workflowId,
    actionType: a.actionType, payload: a.payload, status: a.status,
    requestedAt: a.requestedAt?.toISOString() ?? null,
    expiresAt: a.expiresAt?.toISOString() ?? null,
    decidedByUserId: a.decidedByUserId,
    decidedAt: a.decidedAt?.toISOString() ?? null,
    decisionNote: a.decisionNote, externalJobId: a.externalJobId,
    executionResult: a.executionResult,
    createdAt: a.createdAt?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------------------
// CRUD + versioning
// ---------------------------------------------------------------------------

export async function workflowsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [workflows, versions, runs, approvals] = await Promise.all([
      listWorkflows(organizationId),
      listWorkflowVersions(organizationId),
      listWorkflowRuns(organizationId),
      listWorkflowApprovals(organizationId),
    ]);
    return {
      workflows: workflows.map((w) =>
        publicWorkflow(w, versions.filter((v) => v.workflowId === w.id))),
      runs: [...runs].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 100).map(publicWorkflowRun),
      approvals: [...approvals].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 100).map(publicWorkflowApproval),
      webhookSigningConfigured: webhookSigningConfigured(),
    };
  }, {
    workflows: [] as any[], runs: [] as any[], approvals: [] as any[],
    webhookSigningConfigured: webhookSigningConfigured(),
  });
  return {
    storeAvailable,
    triggerTypes: WORKFLOW_TRIGGER_TYPES,
    conditionFields: WORKFLOW_CONDITION_FIELDS,
    conditionOperators: WORKFLOW_CONDITION_OPERATORS,
    internalActions: WORKFLOW_INTERNAL_ACTIONS,
    externalActions: WORKFLOW_EXTERNAL_ACTIONS,
    ...data,
  };
}

export async function createWorkflow(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const name = String(input?.name || '').trim().slice(0, 200);
  if (!name) throw callingBad('name is required');
  const definition = validateWorkflowDefinition(input?.definition ?? input);
  const workflow = await insertWorkflow({
    id: null, organizationId, name,
    description: String(input?.description || '').trim().slice(0, 2000) || null,
    status: 'active', createdByUserId: actor.userId, archivedAt: null,
    createdAt: null, updatedAt: null,
  });
  const version = await insertWorkflowVersion({
    id: null, organizationId, workflowId: workflow!.id!, version: 1,
    status: 'draft', definition: definition as any,
    notes: String(input?.notes || '').trim().slice(0, 1000) || null,
    createdByUserId: actor.userId, publishedByUserId: null,
    publishedAt: null, supersededAt: null, createdAt: null, updatedAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'workflow.create',
    'workflow', String(workflow!.id), 'success', null,
    { name, trigger: definition.trigger.type, actions: definition.actions.length });
  return { workflow: publicWorkflow(workflow!, [version!]) };
}

export async function updateWorkflowRecord(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  workflowId: number, input: any
) {
  const workflow = await getWorkflow(organizationId, workflowId);
  if (!workflow || workflow.archivedAt) throw callingNotFound('Workflow');
  const patch: Partial<Workflow> = {};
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
  const updated = Object.keys(patch).length
    ? await updateWorkflow(organizationId, workflowId, patch)
    : workflow;
  await auditCalling(organizationId, actor, ctx, 'workflow.update',
    'workflow', String(workflowId), 'success', null, { patch: Object.keys(patch) });
  const versions = await listWorkflowVersions(organizationId, workflowId);
  return { workflow: publicWorkflow(updated!, versions) };
}

export async function createWorkflowDraft(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  workflowId: number, input: any
) {
  const workflow = await getWorkflow(organizationId, workflowId);
  if (!workflow || workflow.archivedAt) throw callingNotFound('Workflow');
  const definition = validateWorkflowDefinition(input?.definition ?? input);
  const versions = await listWorkflowVersions(organizationId, workflowId);
  const nextVersion = versions.reduce((max, v) => Math.max(max, v.version), 0) + 1;
  const version = await insertWorkflowVersion({
    id: null, organizationId, workflowId, version: nextVersion,
    status: 'draft', definition: definition as any,
    notes: String(input?.notes || '').trim().slice(0, 1000) || null,
    createdByUserId: actor.userId, publishedByUserId: null,
    publishedAt: null, supersededAt: null, createdAt: null, updatedAt: null,
  });
  if (!version) throw callingConflict('Workflow version already exists', 'WORKFLOW_VERSION_EXISTS');
  await auditCalling(organizationId, actor, ctx, 'workflow.version.draft',
    'workflow', String(workflowId), 'success', null, { version: nextVersion });
  return { version: publicWorkflowVersion(version) };
}

export async function updateWorkflowDraft(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  workflowId: number, versionId: number, input: any
) {
  const version = await getWorkflowVersion(organizationId, versionId);
  if (!version || version.workflowId !== workflowId) {
    throw callingNotFound('Workflow version');
  }
  if (version.status !== 'draft') {
    throw callingConflict(
      `Version ${version.version} is ${version.status}; published versions are immutable — create a new draft`,
      'WORKFLOW_VERSION_IMMUTABLE');
  }
  const definition = validateWorkflowDefinition(input?.definition ?? input);
  const updated = await updateWorkflowVersion(organizationId, versionId, {
    definition: definition as any,
    notes: input?.notes !== undefined
      ? String(input.notes || '').trim().slice(0, 1000) || null
      : version.notes,
  });
  await auditCalling(organizationId, actor, ctx, 'workflow.version.update_draft',
    'workflow', String(workflowId), 'success', null, { version: version.version });
  return { version: publicWorkflowVersion(updated!) };
}

export async function publishWorkflowVersion(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  workflowId: number, versionId: number
) {
  const workflow = await getWorkflow(organizationId, workflowId);
  if (!workflow || workflow.archivedAt) throw callingNotFound('Workflow');
  const version = await getWorkflowVersion(organizationId, versionId);
  if (!version || version.workflowId !== workflowId) {
    throw callingNotFound('Workflow version');
  }
  if (version.status === 'published') {
    return { version: publicWorkflowVersion(version), alreadyPublished: true };
  }
  if (!['draft', 'superseded'].includes(version.status)) {
    throw callingConflict(`Version is ${version.status}`, 'WORKFLOW_VERSION_STATE');
  }
  // Re-validate at publish: a definition that no longer validates
  // (e.g. catalogue change) must not go live.
  validateWorkflowDefinition(version.definition);
  const versions = await listWorkflowVersions(organizationId, workflowId);
  const now = new Date();
  for (const other of versions) {
    if (other.status === 'published' && other.id !== versionId) {
      await updateWorkflowVersion(organizationId, other.id!, {
        status: 'superseded', supersededAt: now,
      });
    }
  }
  const published = await updateWorkflowVersion(organizationId, versionId, {
    status: 'published', publishedByUserId: actor.userId,
    publishedAt: now, supersededAt: null,
  });
  await auditCalling(organizationId, actor, ctx,
    version.status === 'superseded' ? 'workflow.version.rollback' : 'workflow.version.publish',
    'workflow', String(workflowId), 'success', null, { version: version.version });
  return { version: publicWorkflowVersion(published!), alreadyPublished: false };
}

async function publishedVersion(
  organizationId: number, workflowId: number
): Promise<WorkflowVersion | null> {
  const versions = await listWorkflowVersions(organizationId, workflowId);
  return versions.find((v) => v.status === 'published') ?? null;
}

// ---------------------------------------------------------------------------
// Condition evaluation
// ---------------------------------------------------------------------------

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

function compareCondition(actual: unknown, operator: string, expected: unknown): boolean {
  const isEmpty = actual === null || actual === undefined || actual === '' ||
    (Array.isArray(actual) && actual.length === 0);
  if (operator === 'is_empty') return isEmpty;
  if (operator === 'is_not_empty') return !isEmpty;
  if (actual instanceof Set) {
    const values = [...actual].map((v) => String(v).toLowerCase());
    const wanted = String(expected ?? '').toLowerCase();
    switch (operator) {
      case 'eq': case 'contains': return values.includes(wanted);
      case 'neq': case 'not_contains': return !values.includes(wanted);
      case 'in': return (expected as unknown[])
        .some((e) => values.includes(String(e).toLowerCase()));
      default: return false;
    }
  }
  if (isEmpty) return operator === 'neq' || operator === 'not_contains';
  const aNum = Number(actual);
  const eNum = Number(expected);
  const numeric = Number.isFinite(aNum) && Number.isFinite(eNum) &&
    String(actual).trim() !== '' && typeof actual !== 'boolean';
  const a = String(actual).toLowerCase();
  const e = String(expected ?? '').toLowerCase();
  switch (operator) {
    case 'eq': return numeric ? aNum === eNum : a === e;
    case 'neq': return numeric ? aNum !== eNum : a !== e;
    case 'contains': return a.includes(e);
    case 'not_contains': return !a.includes(e);
    case 'in': return (expected as unknown[]).some((x) =>
      String(x).toLowerCase() === a || (numeric && Number(x) === aNum));
    case 'gt': return numeric && aNum > eNum;
    case 'gte': return numeric && aNum >= eNum;
    case 'lt': return numeric && aNum < eNum;
    case 'lte': return numeric && aNum <= eNum;
    default: return false;
  }
}

export async function evaluateWorkflowConditions(params: {
  organizationId: number;
  lead: AutomationLead;
  conditions: WorkflowConditionDef[];
  context: Record<string, unknown>;
}): Promise<{ matched: boolean; results: Array<Record<string, unknown>> }> {
  const { lead, context } = params;
  let tagKeys: Set<string> | null = null;
  const results: Array<Record<string, unknown>> = [];
  for (const condition of params.conditions) {
    let actual: unknown;
    switch (condition.field) {
      case 'pipeline_stage': actual = lead.pipelineStage; break;
      case 'city': actual = lead.city; break;
      case 'state': actual = lead.state; break;
      case 'niche': actual = lead.niche; break;
      case 'lead_score': actual = lead.leadScore; break;
      case 'assigned_user_id': actual = lead.assignedUserId; break;
      case 'do_not_contact': actual = lead.doNotContact; break;
      case 'has_email': actual = Boolean(lead.email); break;
      case 'has_phone': actual = Boolean(lead.phoneE164); break;
      case 'reply_text': actual = context.body ?? null; break;
      case 'tag':
        tagKeys = tagKeys ?? await leadTagKeys(params.organizationId, lead.id);
        actual = tagKeys;
        break;
      default: actual = null;
    }
    const matched = compareCondition(actual, condition.operator, condition.value);
    results.push({
      field: condition.field, operator: condition.operator,
      value: condition.value ?? null,
      actual: actual instanceof Set ? [...actual] : actual ?? null,
      matched,
    });
  }
  return { matched: results.every((r) => r.matched), results };
}

function triggerMatches(
  definition: WorkflowDefinition,
  triggerType: string,
  context: Record<string, unknown>
): { matched: boolean; reason: string } {
  if (definition.trigger.type !== triggerType) {
    return { matched: false, reason: `trigger is ${definition.trigger.type}, not ${triggerType}` };
  }
  const config = definition.trigger.config || {};
  if (triggerType === 'stage_changed' && config.toStage &&
      String(context.toStage || '') !== String(config.toStage)) {
    return { matched: false, reason: `stage ${context.toStage} != configured ${config.toStage}` };
  }
  if (triggerType === 'tag_added' && config.tagId != null &&
      Number(context.tagId) !== Number(config.tagId)) {
    return { matched: false, reason: `tag ${context.tagId} != configured ${config.tagId}` };
  }
  if (triggerType === 'segment_entry' && config.segmentId != null &&
      Number(context.segmentId) !== Number(config.segmentId)) {
    return { matched: false, reason: `segment ${context.segmentId} != configured ${config.segmentId}` };
  }
  if (triggerType === 'reply_received' && config.channel &&
      String(context.channel || '') !== String(config.channel)) {
    return { matched: false, reason: `channel ${context.channel} != configured ${config.channel}` };
  }
  return { matched: true, reason: 'trigger matched' };
}

// ---------------------------------------------------------------------------
// Action execution
// ---------------------------------------------------------------------------

async function executeInternalAction(params: {
  organizationId: number;
  actor: CallingActor;
  ctx: CallingCtx;
  lead: AutomationLead;
  action: WorkflowActionDef;
}): Promise<Record<string, unknown>> {
  const { organizationId, actor, ctx, lead, action } = params;
  switch (action.type) {
    case 'add_tag': {
      const result = await assignTags(organizationId, actor, ctx, {
        leadIds: [lead.id], tagIds: [Number(action.config.tagId)], action: 'add',
      });
      return { tagId: Number(action.config.tagId), changed: result.changed };
    }
    case 'assign_lead': {
      const userId = Number(action.config.assignedUserId);
      const team = await listDbTeamUsers(organizationId);
      const assignee = team.find((u) => u.id === userId);
      if (!assignee) {
        throw callingBad(`Assignee user id ${userId} is not in this organisation`);
      }
      await updateDbLead(lead.id, {
        assigned_user: {
          id: assignee.id,
          firstName: (assignee as any).displayName || (assignee as any).firstName || assignee.email,
          role: assignee.role,
        },
      });
      return { assignedUserId: userId };
    }
    case 'create_task': {
      const task = await insertCallFollowupTask({
        id: null, organizationId, leadId: lead.id,
        inboundCallId: null, voicemailId: null,
        title: renderTemplate(String(action.config.taskTitle || 'Workflow task'), lead),
        description: action.config.taskDescription
          ? renderTemplate(String(action.config.taskDescription), lead) : null,
        status: 'open',
        priority: ['low', 'normal', 'high', 'urgent'].includes(String(action.config.priority))
          ? action.config.priority as any : 'normal',
        dueAt: new Date(Date.now() + 4 * 3600 * 1000),
        assignedUserId: lead.assignedUserId,
        completedAt: null, completedByUserId: null,
        createdAt: null, updatedAt: null,
      });
      return { taskId: task!.id };
    }
    case 'set_stage': {
      const stage = String(action.config.stage || '').trim();
      await updateDbLead(lead.id, { pipeline_stage: stage });
      return { stage, previousStage: lead.pipelineStage };
    }
    default:
      throw callingBad(`Unknown internal action ${action.type}`, 'WORKFLOW_ACTION_INVALID');
  }
}

async function executeExternalAction(params: {
  organizationId: number;
  actor: CallingActor;
  ctx: CallingCtx;
  lead: AutomationLead;
  action: WorkflowActionDef;
  idempotencyKey: string;
  runId: number;
  workflowId: number;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}): Promise<{ externalJobId: number | null; result: Record<string, unknown> }> {
  const { organizationId, actor, ctx, lead, action } = params;
  if (action.type === 'send_sms') {
    const content = renderTemplate(String(action.config.template || ''), lead);
    const gate = await checkSmsVoiceGates({
      organizationId, lead, channel: 'sms', now: params.now, env: params.env, actorUserId: actor.userId,
    });
    if (!gate.allowed) throw callingForbidden(gate.reason, gate.code);
    const queued = await queueGatedSms({
      organizationId, actor, lead, content,
      idempotencyKey: params.idempotencyKey, source: 'workflow_action',
    });
    return { externalJobId: queued.jobId, result: { ...queued, content } };
  }
  if (action.type === 'send_email') {
    const toEmail = String(action.config.toEmail || lead.email || '').trim();
    if (!toEmail) throw callingBad('Lead has no email address', 'NO_EMAIL');
    const queued = await queueGatedEmail({
      organizationId, actor, ctx, lead, toEmail,
      fromEmail: String(action.config.fromEmail || ''),
      fromName: action.config.fromName ? String(action.config.fromName) : null,
      subject: renderTemplate(String(action.config.subject || ''), lead),
      bodyText: renderTemplate(String(action.config.template || ''), lead),
      kind: 'marketing',
      idempotencyKey: params.idempotencyKey,
    });
    return { externalJobId: queued.jobId, result: { ...queued } };
  }
  if (action.type === 'place_ai_call') {
    const gate = await checkSmsVoiceGates({
      organizationId, lead, channel: 'voice', now: params.now, env: params.env, actorUserId: actor.userId,
    });
    if (!gate.allowed) throw callingForbidden(gate.reason, gate.code);
    const queued = await queueGatedAiCall({
      organizationId, actor, lead,
      idempotencyKey: params.idempotencyKey, source: 'workflow_action',
    });
    return { externalJobId: queued.jobId, result: { ...queued } };
  }
  if (action.type === 'webhook_out') {
    const env = params.env ?? process.env;
    const secret = String(env.WORKFLOW_WEBHOOK_SIGNING_SECRET || '').trim();
    if (!secret) {
      throw callingForbidden(
        'Webhook signing secret is not configured (WORKFLOW_WEBHOOK_SIGNING_SECRET); unsigned webhooks are never sent',
        'WORKFLOW_WEBHOOK_NOT_CONFIGURED');
    }
    const url = validateWebhookUrl(String(action.config.url || ''));
    const payload = {
      event: 'workflow.action',
      workflowId: params.workflowId,
      runId: params.runId,
      leadId: lead.id,
      idempotencyKey: params.idempotencyKey,
      lead: {
        businessName: lead.businessName, contactName: lead.contactName,
        city: lead.city, state: lead.state, niche: lead.niche,
        pipelineStage: lead.pipelineStage,
      },
      sentAt: new Date().toISOString(),
    };
    const body = JSON.stringify(payload);
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const timeoutRaw = Number(env.WORKFLOW_WEBHOOK_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 1000
      ? Math.min(timeoutRaw, 60000) : 15000;
    const doFetch = fetchOverride ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await doFetch(url.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MCA-Signature': `sha256=${signature}`,
          'X-MCA-Idempotency-Key': params.idempotencyKey,
        },
        body,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      throw new Error(`Webhook endpoint responded HTTP ${res.status}`);
    }
    return {
      externalJobId: null,
      result: { delivered: true, status: res.status, signed: true, url: url.toString() },
    };
  }
  throw callingBad(`Unknown external action ${action.type}`, 'WORKFLOW_ACTION_INVALID');
}

// ---------------------------------------------------------------------------
// Runs: emit, execute, dry-run, approvals
// ---------------------------------------------------------------------------

async function scheduleRunJob(
  organizationId: number, actor: CallingActor, run: WorkflowRun, tag: string
) {
  const { job } = await getJobStore().enqueue({
    organizationId, jobType: 'workflow_run',
    idempotencyKey: `workflow-run:${run.id}:${tag}`,
    payload: {
      workflowRunId: run.id, workflowId: run.workflowId,
      _actor: {
        id: actor.userId, email: actor.email, role: actor.role, organizationId,
      },
    },
    leadId: run.leadId,
    createdByUserId: actor.userId,
  });
  await updateWorkflowRun(organizationId, run.id!, { jobId: job.id });
  return job.id;
}

export async function emitWorkflowTriggerForLead(params: {
  organizationId: number;
  actor: CallingActor;
  ctx: CallingCtx;
  triggerType: string;
  lead: AutomationLead;
  context?: Record<string, unknown>;
  idempotencyKey: string;
  workflowId?: number | null;
  dryRun?: boolean;
}): Promise<{ runs: any[]; skipped: any[] }> {
  if (!(WORKFLOW_TRIGGER_TYPES as readonly string[]).includes(params.triggerType)) {
    throw callingBad(
      `triggerType must be one of: ${WORKFLOW_TRIGGER_TYPES.join(', ')}`,
      'WORKFLOW_TRIGGER_INVALID');
  }
  const workflows = (await listWorkflows(params.organizationId))
    .filter((w) => w.status === 'active' && !w.archivedAt)
    .filter((w) => params.workflowId == null || w.id === params.workflowId);
  const runs: any[] = [];
  const skipped: any[] = [];
  for (const workflow of workflows) {
    const version = await publishedVersion(params.organizationId, workflow.id!);
    if (!version) {
      if (params.workflowId != null) {
        skipped.push({ workflowId: workflow.id, reason: 'no_published_version' });
      }
      continue;
    }
    const definition = version.definition as unknown as WorkflowDefinition;
    const match = triggerMatches(definition, params.triggerType, params.context ?? {});
    if (!match.matched) {
      if (params.workflowId != null) {
        skipped.push({ workflowId: workflow.id, reason: match.reason });
      }
      continue;
    }
    const key = params.workflowId != null
      ? params.idempotencyKey
      : `${params.idempotencyKey}:workflow:${workflow.id}`;
    const run = await insertWorkflowRun({
      id: null, organizationId: params.organizationId,
      workflowId: workflow.id!, workflowVersionId: version.id,
      version: version.version, leadId: params.lead.id,
      triggerType: params.triggerType,
      triggerContext: params.context ?? {},
      idempotencyKey: key.slice(0, 300),
      status: 'queued', dryRun: params.dryRun === true,
      jobId: null, result: null, error: null,
      createdByUserId: params.actor.userId,
      startedAt: null, completedAt: null, createdAt: null, updatedAt: null,
    });
    if (!run) {
      const existing = (await listWorkflowRuns(params.organizationId, workflow.id!))
        .find((r) => r.idempotencyKey === key.slice(0, 300));
      runs.push({
        run: existing ? publicWorkflowRun(existing) : null,
        duplicate: true,
        note: 'Idempotency key already handled; the existing run was not re-executed.',
      });
      continue;
    }
    const jobId = await scheduleRunJob(
      params.organizationId, params.actor, run, 'initial');
    await auditCalling(params.organizationId, params.actor, params.ctx,
      'workflow.run.emit', 'workflow_run', String(run.id), 'success', null,
      {
        workflowId: workflow.id, version: version.version,
        triggerType: params.triggerType, leadId: params.lead.id,
        dryRun: run.dryRun, jobId,
      });
    runs.push({
      run: publicWorkflowRun({ ...run, jobId }),
      duplicate: false,
      note: run.dryRun
        ? 'Dry-run queued: evaluates and reports planned actions with no effects.'
        : 'Run queued on the durable queue; external actions follow their approval/gates mode.',
    });
  }
  return { runs, skipped };
}

export async function emitWorkflowTrigger(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const triggerType = String(input?.triggerType || '');
  const idempotencyKey = String(input?.idempotencyKey || '').trim();
  if (!idempotencyKey) {
    throw callingBad('idempotencyKey is required for trigger handling',
      'MISSING_IDEMPOTENCY_KEY');
  }
  const context: Record<string, unknown> = { ...(input?.context || {}) };
  const workflowId = input?.workflowId != null ? Number(input.workflowId) : null;
  if (workflowId != null) {
    const workflow = await getWorkflow(organizationId, workflowId);
    if (!workflow || workflow.archivedAt) throw callingNotFound('Workflow');
  }
  const dryRun = input?.dryRun === true;

  // Segment entry can expand to the whole segment audience.
  if (triggerType === 'segment_entry' && input?.segmentId != null &&
      input?.leadId == null) {
    const segmentId = Number(input.segmentId);
    context.segmentId = segmentId;
    const audience = await resolveSegmentAudience(organizationId, actor, segmentId);
    const allRuns: any[] = [];
    const allSkipped: any[] = [];
    for (const normalized of audience.leads) {
      const lead = await findOrgLead(organizationId, normalized.id);
      if (!lead) continue;
      const emitted = await emitWorkflowTriggerForLead({
        organizationId, actor, ctx, triggerType, lead, context,
        idempotencyKey: `${idempotencyKey}:lead:${lead.id}`,
        workflowId, dryRun,
      });
      allRuns.push(...emitted.runs);
      allSkipped.push(...emitted.skipped);
    }
    return { runs: allRuns, skipped: allSkipped, audience: audience.leads.length };
  }

  const leadId = Number(input?.leadId);
  if (!Number.isInteger(leadId) || leadId <= 0) {
    throw callingBad('leadId is required (or segmentId for segment_entry)');
  }
  const lead = await requireOrgLead(organizationId, leadId);
  if (triggerType === 'segment_entry' && input?.segmentId != null) {
    context.segmentId = Number(input.segmentId);
  }
  return emitWorkflowTriggerForLead({
    organizationId, actor, ctx, triggerType, lead, context,
    idempotencyKey, workflowId, dryRun,
  });
}

export async function executeWorkflowRun(params: {
  organizationId: number;
  runId: number;
  actor: CallingActor;
  ctx?: CallingCtx;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}): Promise<{ run: WorkflowRun; held: boolean; reason: string }> {
  const { organizationId, actor } = params;
  const ctx = params.ctx ?? { ip: 'job-queue', userAgent: null };
  const run = await getWorkflowRun(organizationId, params.runId);
  if (!run) throw callingNotFound('Workflow run');
  if (['completed', 'failed', 'conditions_not_met', 'dry_run_completed', 'cancelled']
    .includes(run.status)) {
    return { run, held: false, reason: `run_${run.status}` };
  }
  if (run.status === 'awaiting_approval') {
    return { run, held: true, reason: 'awaiting_approval' };
  }
  const workflow = await getWorkflow(organizationId, run.workflowId);
  if (!workflow) throw callingNotFound('Workflow');
  if (workflow.status !== 'active' && !run.dryRun) {
    return { run, held: true, reason: `workflow_${workflow.status}` };
  }
  const version = run.workflowVersionId != null
    ? await getWorkflowVersion(organizationId, run.workflowVersionId)
    : await publishedVersion(organizationId, run.workflowId);
  if (!version) {
    const failed = await updateWorkflowRun(organizationId, run.id!, {
      status: 'failed', error: 'No workflow version available for this run',
      completedAt: new Date(),
    });
    return { run: failed!, held: false, reason: 'no_version' };
  }
  const definition = validateWorkflowDefinition(version.definition);
  const lead = await requireOrgLead(organizationId, run.leadId!);
  await updateWorkflowRun(organizationId, run.id!, {
    status: 'running', startedAt: run.startedAt ?? new Date(),
  });

  const evaluation = await evaluateWorkflowConditions({
    organizationId, lead,
    conditions: definition.conditions,
    context: run.triggerContext ?? {},
  });

  if (!evaluation.matched) {
    const done = await updateWorkflowRun(organizationId, run.id!, {
      status: run.dryRun ? 'dry_run_completed' : 'conditions_not_met',
      result: {
        conditions: evaluation.results, matched: false,
        plannedActions: [],
        note: 'Conditions did not match; no actions ran.',
      },
      completedAt: new Date(),
    });
    await auditCalling(organizationId, actor, ctx, 'workflow.run.conditions_not_met',
      'workflow_run', String(run.id), 'success', null,
      { workflowId: run.workflowId, leadId: lead.id, dryRun: run.dryRun });
    return { run: done!, held: false, reason: 'conditions_not_met' };
  }

  if (run.dryRun) {
    const planned = definition.actions.map((action, index) => ({
      stepIndex: index, actionType: action.type,
      kind: (WORKFLOW_EXTERNAL_ACTIONS as readonly string[]).includes(action.type)
        ? 'external' : 'internal',
      approvalMode: (WORKFLOW_EXTERNAL_ACTIONS as readonly string[]).includes(action.type)
        ? String(action.config.approvalMode || 'approval') : null,
      config: action.config,
      renderedTemplate: action.config.template
        ? renderTemplate(String(action.config.template), lead) : null,
    }));
    for (const step of planned) {
      await insertWorkflowRunStep({
        id: null, organizationId, workflowRunId: run.id!,
        stepIndex: step.stepIndex, actionType: step.actionType,
        status: 'planned', approvalId: null, externalJobId: null,
        result: { dryRun: true, planned: step }, error: null,
        startedAt: null, completedAt: null, createdAt: null, updatedAt: null,
      });
    }
    const done = await updateWorkflowRun(organizationId, run.id!, {
      status: 'dry_run_completed',
      result: {
        conditions: evaluation.results, matched: true,
        plannedActions: planned,
        note: 'Dry-run only: conditions evaluated and actions planned; no effects were applied.',
      },
      completedAt: new Date(),
    });
    await auditCalling(organizationId, actor, ctx, 'workflow.run.dry_run',
      'workflow_run', String(run.id), 'success', null,
      { workflowId: run.workflowId, leadId: lead.id, planned: planned.length });
    return { run: done!, held: false, reason: 'dry_run_completed' };
  }

  // Resume support: steps already completed/rejected are skipped.
  const existingSteps = await listWorkflowRunSteps(organizationId, run.id!);
  const stepByIndex = new Map(existingSteps.map((s) => [s.stepIndex, s]));

  for (const [index, action] of definition.actions.entries()) {
    const existing = stepByIndex.get(index);
    if (existing && ['completed', 'skipped'].includes(existing.status)) continue;
    if (existing && existing.status === 'awaiting_approval') {
      const parked = await updateWorkflowRun(organizationId, run.id!, {
        status: 'awaiting_approval',
      });
      return { run: parked!, held: true, reason: 'awaiting_approval' };
    }
    const step = existing ?? await insertWorkflowRunStep({
      id: null, organizationId, workflowRunId: run.id!,
      stepIndex: index, actionType: action.type, status: 'running',
      approvalId: null, externalJobId: null, result: null, error: null,
      startedAt: new Date(), completedAt: null, createdAt: null, updatedAt: null,
    });
    const external = (WORKFLOW_EXTERNAL_ACTIONS as readonly string[])
      .includes(action.type);
    try {
      if (!external) {
        const result = await executeInternalAction({
          organizationId, actor, ctx, lead, action,
        });
        await updateWorkflowRunStep(organizationId, step!.id!, {
          status: 'completed', result, error: null, completedAt: new Date(),
        });
        await auditCalling(organizationId, actor, ctx, 'workflow.step.executed',
          'workflow_run', String(run.id), 'success', null,
          { stepIndex: index, actionType: action.type, leadId: lead.id });
        continue;
      }
      if (String(action.config.approvalMode || 'approval') === 'approval') {
        const approval = await insertWorkflowApproval({
          id: null, organizationId, workflowRunId: run.id!,
          workflowRunStepId: step!.id!, workflowId: run.workflowId,
          actionType: action.type,
          payload: { action, leadId: lead.id },
          status: 'pending', requestedAt: new Date(),
          expiresAt: new Date(Date.now() + APPROVAL_TTL_HOURS * 3600 * 1000),
          decidedByUserId: null, decidedAt: null, decisionNote: null,
          externalJobId: null, executionResult: null,
          createdAt: null, updatedAt: null,
        });
        await updateWorkflowRunStep(organizationId, step!.id!, {
          status: 'awaiting_approval', approvalId: approval!.id,
          result: { note: 'External action parked for manager approval; nothing was queued or sent.' },
        });
        const parked = await updateWorkflowRun(organizationId, run.id!, {
          status: 'awaiting_approval',
        });
        await auditCalling(organizationId, actor, ctx, 'workflow.approval.requested',
          'workflow_approval', String(approval!.id), 'success', null,
          { runId: run.id, stepIndex: index, actionType: action.type });
        return { run: parked!, held: true, reason: 'awaiting_approval' };
      }
      // Gates mode: consent/compliance checked now, dispatch re-checks.
      const { externalJobId, result } = await executeExternalAction({
        organizationId, actor, ctx, lead, action,
        idempotencyKey: `workflow-run:${run.id}:step:${index}`,
        runId: run.id!, workflowId: run.workflowId,
        env: params.env, now: params.now,
      });
      await updateWorkflowRunStep(organizationId, step!.id!, {
        status: 'completed', externalJobId, result,
        error: null, completedAt: new Date(),
      });
      await auditCalling(organizationId, actor, ctx, 'workflow.step.executed',
        'workflow_run', String(run.id), 'success', null,
        { stepIndex: index, actionType: action.type, externalJobId, mode: 'gates' });
    } catch (err: any) {
      const message = String(err?.message || err);
      const blocked = Boolean(err?.code) && err?.httpStatus === 403;
      await updateWorkflowRunStep(organizationId, step!.id!, {
        status: blocked ? 'blocked' : 'failed',
        error: message, completedAt: new Date(),
      });
      const failed = await updateWorkflowRun(organizationId, run.id!, {
        status: 'failed',
        error: `Step ${index} (${action.type}): ${message}`,
        result: { conditions: evaluation.results, matched: true },
        completedAt: new Date(),
      });
      await auditCalling(organizationId, actor, ctx, 'workflow.run.failed',
        'workflow_run', String(run.id), blocked ? 'denied' : 'failed',
        err?.code || message, { stepIndex: index, actionType: action.type });
      return { run: failed!, held: false, reason: blocked ? 'step_blocked' : 'step_failed' };
    }
  }

  const steps = await listWorkflowRunSteps(organizationId, run.id!);
  const done = await updateWorkflowRun(organizationId, run.id!, {
    status: 'completed',
    result: {
      conditions: evaluation.results, matched: true,
      steps: steps.map((s) => ({
        stepIndex: s.stepIndex, actionType: s.actionType,
        status: s.status, externalJobId: s.externalJobId,
      })),
    },
    completedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'workflow.run.completed',
    'workflow_run', String(run.id), 'success', null,
    { workflowId: run.workflowId, leadId: lead.id, steps: steps.length });
  return { run: done!, held: false, reason: 'completed' };
}

/** Durable-queue handler for job type 'workflow_run'. */
export async function workflowRunJobHandler(job: OutboundJob) {
  const runId = Number((job.payload as any)?.workflowRunId);
  if (!runId) {
    const err: any = new Error('workflow_run job missing workflowRunId');
    err.terminal = true;
    throw err;
  }
  const actorRaw: any = (job.payload as any)?._actor || {};
  const { run, held, reason } = await executeWorkflowRun({
    organizationId: job.organizationId, runId,
    actor: {
      userId: Number(actorRaw.id ?? job.createdByUserId ?? 0) || null,
      email: actorRaw.email ?? null,
      role: actorRaw.role ?? 'system',
    } as CallingActor,
  });
  return {
    result: { workflowRunId: runId, status: run.status, held, reason },
    providerRef: null,
  };
}

export async function workflowRunDetailView(
  organizationId: number, runId: number
) {
  const run = await getWorkflowRun(organizationId, runId);
  if (!run) throw callingNotFound('Workflow run');
  const [steps, approvals] = await Promise.all([
    listWorkflowRunSteps(organizationId, runId),
    listWorkflowApprovals(organizationId),
  ]);
  return {
    run: publicWorkflowRun(run),
    steps: [...steps].sort((a, b) => a.stepIndex - b.stepIndex)
      .map(publicWorkflowRunStep),
    approvals: approvals.filter((a) => a.workflowRunId === runId)
      .map(publicWorkflowApproval),
  };
}

export async function decideWorkflowApproval(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  approvalId: number, input: any,
  opts: { env?: NodeJS.ProcessEnv; now?: Date } = {}
) {
  const decision = String(input?.decision || '');
  if (!['approve', 'reject'].includes(decision)) {
    throw callingBad('decision must be approve|reject');
  }
  const approval = await getWorkflowApproval(organizationId, approvalId);
  if (!approval) throw callingNotFound('Workflow approval');
  if (approval.status !== 'pending') {
    throw callingConflict(
      `Approval is ${approval.status}; only pending approvals can be decided`,
      'WORKFLOW_APPROVAL_STATE');
  }
  const now = new Date();
  if (approval.expiresAt && approval.expiresAt < now) {
    await updateWorkflowApproval(organizationId, approvalId, { status: 'expired' });
    if (approval.workflowRunStepId != null) {
      await updateWorkflowRunStep(organizationId, approval.workflowRunStepId, {
        status: 'failed', error: 'Approval expired before decision',
        completedAt: now,
      });
    }
    await updateWorkflowRun(organizationId, approval.workflowRunId, {
      status: 'failed', error: 'External action approval expired',
      completedAt: now,
    });
    await auditCalling(organizationId, actor, ctx, 'workflow.approval.expired',
      'workflow_approval', String(approvalId), 'denied',
      'Approval expired before decision', { runId: approval.workflowRunId });
    throw callingConflict('Approval request has expired; re-emit the trigger',
      'WORKFLOW_APPROVAL_EXPIRED');
  }
  const note = String(input?.note || '').trim().slice(0, 1000) || null;

  if (decision === 'reject') {
    const updated = await updateWorkflowApproval(organizationId, approvalId, {
      status: 'rejected', decidedByUserId: actor.userId,
      decidedAt: now, decisionNote: note,
    });
    if (approval.workflowRunStepId != null) {
      await updateWorkflowRunStep(organizationId, approval.workflowRunStepId, {
        status: 'rejected',
        error: `External action rejected by approver${note ? `: ${note}` : ''}`,
        completedAt: now,
      });
    }
    await updateWorkflowRun(organizationId, approval.workflowRunId, {
      status: 'failed',
      error: `External action ${approval.actionType} rejected at approval gate`,
      completedAt: now,
    });
    await auditCalling(organizationId, actor, ctx, 'workflow.approval.reject',
      'workflow_approval', String(approvalId), 'denied',
      'Approver rejected external action',
      { runId: approval.workflowRunId, actionType: approval.actionType, note });
    return { approval: publicWorkflowApproval(updated!), executed: false };
  }

  await updateWorkflowApproval(organizationId, approvalId, {
    status: 'approved', decidedByUserId: actor.userId,
    decidedAt: now, decisionNote: note,
  });
  await auditCalling(organizationId, actor, ctx, 'workflow.approval.approve',
    'workflow_approval', String(approvalId), 'success', null,
    { runId: approval.workflowRunId, actionType: approval.actionType, note });

  const payload: any = approval.payload || {};
  const action = payload.action as WorkflowActionDef;
  try {
    const lead = await requireOrgLead(organizationId, Number(payload.leadId));
    const stepIndex = approval.workflowRunStepId != null
      ? (await listWorkflowRunSteps(organizationId, approval.workflowRunId))
          .find((s) => s.id === approval.workflowRunStepId)?.stepIndex ?? 0
      : 0;
    const { externalJobId, result } = await executeExternalAction({
      organizationId, actor, ctx, lead, action,
      idempotencyKey: `workflow-approval:${approval.id}`,
      runId: approval.workflowRunId, workflowId: approval.workflowId,
      env: opts.env, now: opts.now,
    });
    const updated = await updateWorkflowApproval(organizationId, approvalId, {
      status: 'executed', externalJobId, executionResult: result,
    });
    if (approval.workflowRunStepId != null) {
      await updateWorkflowRunStep(organizationId, approval.workflowRunStepId, {
        status: 'completed', externalJobId, result, error: null,
        completedAt: new Date(),
      });
    }
    await auditCalling(organizationId, actor, ctx, 'workflow.approval.executed',
      'workflow_approval', String(approvalId), 'success', null,
      { runId: approval.workflowRunId, stepIndex, externalJobId });
    // Resume remaining steps durably.
    const run = await getWorkflowRun(organizationId, approval.workflowRunId);
    let resumeJobId: number | null = null;
    if (run) {
      await updateWorkflowRun(organizationId, run.id!, { status: 'queued' });
      resumeJobId = await scheduleRunJob(
        organizationId, actor, run, `resume-${approval.id}`);
    }
    return {
      approval: publicWorkflowApproval(updated!),
      executed: true, externalJobId, resumeJobId,
    };
  } catch (err: any) {
    const message = String(err?.message || err);
    const updated = await updateWorkflowApproval(organizationId, approvalId, {
      status: 'execution_failed',
      executionResult: { error: message, code: err?.code ?? null },
    });
    if (approval.workflowRunStepId != null) {
      await updateWorkflowRunStep(organizationId, approval.workflowRunStepId, {
        status: err?.httpStatus === 403 ? 'blocked' : 'failed',
        error: message, completedAt: new Date(),
      });
    }
    await updateWorkflowRun(organizationId, approval.workflowRunId, {
      status: 'failed',
      error: `Approved ${approval.actionType} failed: ${message}`,
      completedAt: new Date(),
    });
    await auditCalling(organizationId, actor, ctx, 'workflow.approval.execution_failed',
      'workflow_approval', String(approvalId), 'failed', message,
      { runId: approval.workflowRunId, code: err?.code ?? null });
    return {
      approval: publicWorkflowApproval(updated!),
      executed: false, error: message, code: err?.code ?? null,
    };
  }
}

/**
 * No-reply timer sweep: published no_reply_timer workflows fire for
 * inbox conversations whose last outbound item is older than the
 * configured hours with no inbound since. Idempotent per
 * workflow+lead+day so a repeated sweep never double-fires.
 */
export async function sweepNoReplyWorkflows(params: {
  organizationId: number | null;
  actor?: CallingActor;
  now?: Date;
}): Promise<{ checked: number; emitted: number; duplicates: number }> {
  const now = params.now ?? new Date();
  const actor: CallingActor = params.actor ??
    ({ userId: null, email: null, role: 'system' } as CallingActor);
  const ctx: CallingCtx = { ip: 'cron-sweep', userAgent: null };
  let checked = 0;
  let emitted = 0;
  let duplicates = 0;

  const orgIds = params.organizationId != null
    ? [params.organizationId]
    : [...new Set(
        (await listWorkflowsServiceLookup().catch(() => []))
          .map((w) => w.organizationId))];

  for (const organizationId of orgIds) {
    const workflows = (await listWorkflows(organizationId).catch(() => []))
      .filter((w) => w.status === 'active' && !w.archivedAt);
    const timerWorkflows: Array<{ workflow: Workflow; hours: number }> = [];
    for (const workflow of workflows) {
      const version = await publishedVersion(organizationId, workflow.id!);
      const definition = version?.definition as unknown as WorkflowDefinition | undefined;
      if (definition?.trigger?.type === 'no_reply_timer') {
        timerWorkflows.push({
          workflow,
          hours: Number(definition.trigger.config?.hours ?? 72),
        });
      }
    }
    if (!timerWorkflows.length) continue;
    const conversations = await listInboxConversations(organizationId).catch(() => []);
    for (const conversation of conversations) {
      if (!conversation.lastOutboundAt) continue;
      if (conversation.lastInboundAt &&
          conversation.lastInboundAt >= conversation.lastOutboundAt) continue;
      checked += 1;
      const quietMs = now.getTime() - conversation.lastOutboundAt.getTime();
      for (const { workflow, hours } of timerWorkflows) {
        if (quietMs < hours * 3600 * 1000) continue;
        const lead = await findOrgLead(organizationId, conversation.leadId);
        if (!lead) continue;
        const day = now.toISOString().slice(0, 10);
        const result = await emitWorkflowTriggerForLead({
          organizationId, actor, ctx, triggerType: 'no_reply_timer', lead,
          context: {
            hours, lastOutboundAt: conversation.lastOutboundAt.toISOString(),
            conversationId: conversation.id,
          },
          idempotencyKey: `no-reply:${workflow.id}:${lead.id}:${day}`,
          workflowId: workflow.id,
        });
        for (const entry of result.runs) {
          if (entry.duplicate) duplicates += 1;
          else emitted += 1;
        }
      }
    }
  }
  return { checked, emitted, duplicates };
}
