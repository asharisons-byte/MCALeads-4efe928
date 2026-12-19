/**
 * Server agent runtime + approval gates (Sprint 5 batch B, MCA-043).
 *
 * Registry: org-scoped server agents with a scoped tool allowlist
 * (subset of the code-defined catalogue below — an agent can never
 * invoke a tool outside its allowlist, checked at run creation AND
 * again at execution).
 *
 * Execution: runs are durable jobQueue jobs ('agent_run', drained by
 * the existing CRON_SECRET worker), so they survive restarts; the
 * same executeAgentRun path backs the manual execute endpoint.
 * Internal read tools execute in-process, org-scoped. External tools
 * (send SMS / send email / place AI call) NEVER execute directly:
 * the step creates an approval request and parks the run in
 * awaiting_approval. Only a recorded human approve (aiops.manage)
 * enqueues the external action — onto the existing gated queues
 * (SMS dispatch re-checks consent/compliance/sender; email goes
 * through enqueueEmail's domain/consent/suppression gates; AI call
 * enqueues an ai_call job). Reject fails the run. Every transition
 * is audited.
 *
 * UNKNOWN-safe: external enqueues use per-approval idempotency keys
 * (re-approve/retry can never double-send), and if the external job
 * later parks UNKNOWN the step/run are marked unknown and are never
 * blindly re-executed — resolution stays with the queue's
 * provider-lookup/operator flow (MCA-019).
 */
import { getDbLeadById } from '../db/repository.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import type { OutboundJob } from './jobQueue.js';
import {
  getAgentApprovalRequest,
  getAgentRun,
  getServerAgent,
  insertAgentApprovalRequest,
  insertAgentRun,
  insertAgentRunStep,
  insertServerAgent,
  listAgentApprovalRequests,
  listAgentRuns,
  listAgentRunSteps,
  listCallDisclosureLogs,
  listConversationSlaTimers,
  listHumanHandoffRequests,
  listLinkClickEvents,
  listQaReviews,
  listServerAgents,
  listTrackedLinks,
  updateAgentApprovalRequest,
  updateAgentRun,
  updateAgentRunStep,
  updateServerAgent,
  type AgentApprovalRequest,
  type AgentRun,
  type AgentRunStep,
  type ServerAgent,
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
import { clickStats } from './linkTrackingService.js';
import { enqueueEmail } from './emailSendingService.js';
import { activeSophiaConfig } from './sophiaConfigService.js';

export interface AgentToolDefinition {
  tool: string;
  kind: 'internal' | 'external';
  actionType: string | null;
  description: string;
  requiredArgs: string[];
}

export const AGENT_TOOL_CATALOGUE: AgentToolDefinition[] = [
  { tool: 'lead_lookup', kind: 'internal', actionType: null,
    description: 'Read one lead in this organisation', requiredArgs: ['leadId'] },
  { tool: 'link_stats', kind: 'internal', actionType: null,
    description: 'Tracked-link click totals (human vs bot/prefetch)', requiredArgs: [] },
  { tool: 'sla_status', kind: 'internal', actionType: null,
    description: 'Conversation SLA timer counts by status', requiredArgs: [] },
  { tool: 'handoff_queue_status', kind: 'internal', actionType: null,
    description: 'Human handoff queue counts by status', requiredArgs: [] },
  { tool: 'qa_queue_status', kind: 'internal', actionType: null,
    description: 'QA review queue counts and average score', requiredArgs: [] },
  { tool: 'disclosure_summary', kind: 'internal', actionType: null,
    description: 'AI disclosure log totals and violations', requiredArgs: [] },
  { tool: 'send_sms', kind: 'external', actionType: 'send_sms',
    description: 'Send an SMS (approval required; consent/compliance/sender gates re-checked at dispatch)',
    requiredArgs: ['to', 'content'] },
  { tool: 'send_email', kind: 'external', actionType: 'send_email',
    description: 'Send an email (approval required; domain/consent/suppression gates re-checked at enqueue + send)',
    requiredArgs: ['toEmail', 'fromEmail', 'subject', 'bodyText'] },
  { tool: 'place_ai_call', kind: 'external', actionType: 'place_ai_call',
    description: 'Place an AI call via the durable ai_call queue (approval required)',
    requiredArgs: ['leadId'] },
];

const TOOL_MAP = new Map(AGENT_TOOL_CATALOGUE.map((t) => [t.tool, t]));
export const MAX_AGENT_STEPS = 25;
const APPROVAL_TTL_HOURS = 72;

export function publicServerAgent(a: ServerAgent) {
  return {
    id: a.id, name: a.name, agentKey: a.agentKey,
    description: a.description, status: a.status,
    allowedTools: a.allowedTools ?? [], maxSteps: a.maxSteps,
    createdByUserId: a.createdByUserId,
    createdAt: a.createdAt?.toISOString() ?? null,
    updatedAt: a.updatedAt?.toISOString() ?? null,
  };
}

export function publicAgentRun(r: AgentRun) {
  return {
    id: r.id, serverAgentId: r.serverAgentId, status: r.status,
    input: r.input, currentStep: r.currentStep, jobId: r.jobId,
    idempotencyKey: r.idempotencyKey, result: r.result, error: r.error,
    createdByUserId: r.createdByUserId,
    startedAt: r.startedAt?.toISOString() ?? null,
    completedAt: r.completedAt?.toISOString() ?? null,
    createdAt: r.createdAt?.toISOString() ?? null,
    updatedAt: r.updatedAt?.toISOString() ?? null,
  };
}

export function publicAgentRunStep(s: AgentRunStep) {
  return {
    id: s.id, agentRunId: s.agentRunId, stepIndex: s.stepIndex,
    tool: s.tool, args: s.args, status: s.status,
    approvalId: s.approvalId, externalJobId: s.externalJobId,
    result: s.result, error: s.error, attempts: s.attempts,
    startedAt: s.startedAt?.toISOString() ?? null,
    completedAt: s.completedAt?.toISOString() ?? null,
  };
}

export function publicApproval(a: AgentApprovalRequest) {
  return {
    id: a.id, agentRunId: a.agentRunId, agentRunStepId: a.agentRunStepId,
    serverAgentId: a.serverAgentId, tool: a.tool, actionType: a.actionType,
    payload: a.payload, status: a.status,
    requestedAt: a.requestedAt?.toISOString() ?? null,
    expiresAt: a.expiresAt?.toISOString() ?? null,
    decidedByUserId: a.decidedByUserId,
    decidedAt: a.decidedAt?.toISOString() ?? null,
    decisionNote: a.decisionNote,
    externalJobId: a.externalJobId,
    executionResult: a.executionResult,
    createdAt: a.createdAt?.toISOString() ?? null,
  };
}

function validateAllowedTools(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) {
    throw callingBad('allowedTools must be a non-empty array from the tool catalogue');
  }
  const tools = [...new Set(value.map((v) => String(v).trim()))];
  for (const tool of tools) {
    if (!TOOL_MAP.has(tool)) {
      throw callingBad(
        `Unknown tool "${tool}". Catalogue: ${AGENT_TOOL_CATALOGUE.map((t) => t.tool).join(', ')}`,
        'AGENT_TOOL_UNKNOWN'
      );
    }
  }
  return tools;
}

export async function createServerAgent(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const name = String(input?.name || '').trim().slice(0, 120);
  if (!name) throw callingBad('name is required');
  const agentKey = String(input?.agentKey || name)
    .trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!agentKey) throw callingBad('agentKey is required');
  const allowedTools = validateAllowedTools(input?.allowedTools);
  const maxSteps = input?.maxSteps != null ? Number(input.maxSteps) : 10;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_AGENT_STEPS) {
    throw callingBad(`maxSteps must be an integer 1..${MAX_AGENT_STEPS}`);
  }
  const created = await insertServerAgent({
    id: null, organizationId, name, agentKey,
    description: String(input?.description || '').trim().slice(0, 1000) || null,
    status: 'active', allowedTools, maxSteps,
    createdByUserId: actor.userId, archivedAt: null,
    createdAt: null, updatedAt: null,
  });
  if (!created) {
    throw callingConflict(`An agent with key "${agentKey}" already exists in this organisation`, 'AGENT_KEY_EXISTS');
  }
  await auditCalling(organizationId, actor, ctx, 'server_agent.create',
    'server_agent', String(created.id), 'success', null,
    { agentKey, allowedTools });
  return { agent: publicServerAgent(created), toolCatalogue: AGENT_TOOL_CATALOGUE };
}

export async function updateServerAgentRecord(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  agentId: number, input: any
) {
  const existing = await getServerAgent(organizationId, agentId);
  if (!existing || existing.archivedAt) throw callingNotFound('Server agent');
  const patch: Partial<ServerAgent> = {};
  if (input?.name !== undefined) {
    const name = String(input.name || '').trim().slice(0, 120);
    if (!name) throw callingBad('name is required');
    patch.name = name;
  }
  if (input?.description !== undefined) {
    patch.description = String(input.description || '').trim().slice(0, 1000) || null;
  }
  if (input?.allowedTools !== undefined) patch.allowedTools = validateAllowedTools(input.allowedTools);
  if (input?.maxSteps !== undefined) {
    const maxSteps = Number(input.maxSteps);
    if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_AGENT_STEPS) {
      throw callingBad(`maxSteps must be an integer 1..${MAX_AGENT_STEPS}`);
    }
    patch.maxSteps = maxSteps;
  }
  if (input?.status !== undefined) {
    const status = String(input.status);
    if (!['active', 'paused', 'archived'].includes(status)) {
      throw callingBad('status must be active|paused|archived');
    }
    patch.status = status as ServerAgent['status'];
    if (status === 'archived') patch.archivedAt = new Date();
  }
  const updated = await updateServerAgent(organizationId, agentId, patch);
  await auditCalling(organizationId, actor, ctx, 'server_agent.update',
    'server_agent', String(agentId), 'success', null,
    { fields: Object.keys(patch) });
  return { agent: publicServerAgent(updated!) };
}

export async function listServerAgentsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const agents = await listServerAgents(organizationId);
    return agents.filter((a) => !a.archivedAt).map(publicServerAgent);
  }, [] as any[]);
  return { storeAvailable, agents: data, toolCatalogue: AGENT_TOOL_CATALOGUE };
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

function validateSteps(agent: ServerAgent, input: any) {
  const steps = input?.steps;
  if (!Array.isArray(steps) || !steps.length) {
    throw callingBad('steps must be a non-empty array of {tool, args}');
  }
  if (steps.length > agent.maxSteps) {
    throw callingBad(
      `Run has ${steps.length} steps; agent maxSteps is ${agent.maxSteps}`,
      'AGENT_RUN_TOO_MANY_STEPS'
    );
  }
  return steps.map((step: any, index: number) => {
    const tool = String(step?.tool || '').trim();
    const definition = TOOL_MAP.get(tool);
    if (!definition) throw callingBad(`Step ${index}: unknown tool "${tool}"`, 'AGENT_TOOL_UNKNOWN');
    if (!agent.allowedTools.includes(tool)) {
      throw callingForbidden(
        `Step ${index}: tool "${tool}" is not in this agent's allowlist`,
        'AGENT_TOOL_NOT_ALLOWED'
      );
    }
    const args = step?.args ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) {
      throw callingBad(`Step ${index}: args must be an object`);
    }
    for (const required of definition.requiredArgs) {
      if (args[required] == null || String(args[required]).trim() === '') {
        throw callingBad(`Step ${index} (${tool}): args.${required} is required`);
      }
    }
    return { tool, args };
  });
}

export async function createAgentRun(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const agentId = Number(input?.serverAgentId);
  if (!Number.isInteger(agentId) || agentId <= 0) throw callingBad('serverAgentId is required');
  const agent = await getServerAgent(organizationId, agentId);
  if (!agent || agent.archivedAt) throw callingNotFound('Server agent');
  if (agent.status !== 'active') {
    throw callingConflict(`Agent is ${agent.status}; only active agents can run`, 'AGENT_NOT_ACTIVE');
  }
  const steps = validateSteps(agent, input);
  const idempotencyKey = String(input?.idempotencyKey || '').trim().slice(0, 200);
  if (!idempotencyKey) throw callingBad('idempotencyKey is required', 'MISSING_IDEMPOTENCY_KEY');

  const run = await insertAgentRun({
    id: null, organizationId, serverAgentId: agent.id!,
    status: 'queued', input: { steps }, currentStep: 0, jobId: null,
    idempotencyKey, result: null, error: null,
    createdByUserId: actor.userId, startedAt: null, completedAt: null,
    createdAt: null, updatedAt: null,
  });
  if (!run) {
    const existing = (await listAgentRuns(organizationId))
      .find((r) => r.idempotencyKey === idempotencyKey);
    return {
      run: existing ? publicAgentRun(existing) : null,
      duplicate: true,
      note: 'Same idempotencyKey already created; no duplicate run or job.',
    };
  }
  for (let i = 0; i < steps.length; i++) {
    await insertAgentRunStep({
      id: null, organizationId, agentRunId: run.id!, stepIndex: i,
      tool: steps[i].tool, args: steps[i].args, status: 'pending',
      approvalId: null, externalJobId: null, result: null, error: null,
      attempts: 0, startedAt: null, completedAt: null,
      createdAt: null, updatedAt: null,
    });
  }
  const { job } = await getJobStore().enqueue({
    organizationId, jobType: 'agent_run',
    idempotencyKey: `agent-run:${run.id}`,
    payload: { agentRunId: run.id, serverAgentId: agent.id },
    createdByUserId: actor.userId,
  });
  const linked = await updateAgentRun(organizationId, run.id!, { jobId: job.id });
  await auditCalling(organizationId, actor, ctx, 'agent_run.create',
    'agent_run', String(run.id), 'success', null,
    { serverAgentId: agent.id, steps: steps.map((s) => s.tool), jobId: job.id });
  return { run: publicAgentRun(linked ?? run), duplicate: false, jobId: job.id };
}

async function executeInternalTool(
  organizationId: number, tool: string, args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  switch (tool) {
    case 'lead_lookup': {
      const lead: any = await getDbLeadById(Number(args.leadId)).catch(() => null);
      if (!lead || lead.deletedAt || Number(lead.organizationId ?? organizationId) !== organizationId) {
        const err: any = new Error('Lead not found in this organisation');
        err.terminal = true;
        throw err;
      }
      return {
        leadId: Number(lead.id),
        businessName: lead.businessName ?? lead.business_name ?? null,
        contactName: lead.contactName ?? lead.contact_name ?? null,
        phone: lead.phone ?? null, email: lead.email ?? null,
        pipelineStage: lead.pipelineStage ?? lead.pipeline_stage ?? null,
        assignedUserId: lead.assignedUserId ?? null,
      };
    }
    case 'link_stats': {
      const [links, events] = await Promise.all([
        listTrackedLinks(organizationId), listLinkClickEvents(organizationId),
      ]);
      return { links: links.length, clicks: clickStats(events) };
    }
    case 'sla_status': {
      const timers = await listConversationSlaTimers(organizationId);
      const byStatus: Record<string, number> = {};
      for (const t of timers) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
      return { total: timers.length, byStatus };
    }
    case 'handoff_queue_status': {
      const handoffs = await listHumanHandoffRequests(organizationId);
      const byStatus: Record<string, number> = {};
      for (const h of handoffs) byStatus[h.status] = (byStatus[h.status] ?? 0) + 1;
      return { total: handoffs.length, byStatus };
    }
    case 'qa_queue_status': {
      const reviews = await listQaReviews(organizationId);
      const completed = reviews.filter((q) => q.status === 'completed' && q.overallScore != null);
      return {
        total: reviews.length,
        pending: reviews.filter((q) => q.status === 'pending').length,
        completed: completed.length,
        averageOverallScore: completed.length
          ? Math.round((completed.reduce((s, q) => s + (q.overallScore ?? 0), 0) / completed.length) * 100) / 100
          : null,
      };
    }
    case 'disclosure_summary': {
      const logs = await listCallDisclosureLogs(organizationId);
      return {
        total: logs.length,
        disclosed: logs.filter((l) => l.disclosed).length,
        violations: logs.filter((l) => l.required && !l.disclosed).length,
      };
    }
    default: {
      const err: any = new Error(`Tool ${tool} is not an internal tool`);
      err.terminal = true;
      throw err;
    }
  }
}

/**
 * Execute a run until it completes, fails, or parks awaiting approval.
 * Safe to call repeatedly (job retries / manual execute / resume after
 * approval): completed steps are skipped, a pending approval is never
 * duplicated, and an UNKNOWN external job parks the run as unknown.
 */
export async function executeAgentRun(params: {
  organizationId: number;
  runId: number;
  actor?: CallingActor;
  ctx?: CallingCtx;
}): Promise<{ run: AgentRun; held: boolean; reason?: string }> {
  const { organizationId, runId } = params;
  const actor = params.actor ?? { userId: null, email: null, role: 'system' };
  const ctx = params.ctx ?? { ip: null, userAgent: null };
  let run = await getAgentRun(organizationId, runId);
  if (!run) throw callingNotFound('Agent run');
  if (['failed', 'cancelled'].includes(run.status)) {
    return { run, held: false, reason: `Run already ${run.status}` };
  }

  // UNKNOWN-safe check (before the completed short-circuit, so a run
  // whose external job later parks UNKNOWN surfaces as unknown): an
  // external job that parked UNKNOWN must never be re-executed or
  // treated as sent.
  const stepsBefore = await listAgentRunSteps(organizationId, runId);
  for (const step of stepsBefore) {
    if (step.externalJobId != null && step.status === 'completed') {
      const job = await getJobStore().getJob(organizationId, step.externalJobId).catch(() => null);
      if (job?.status === 'UNKNOWN') {
        await updateAgentRunStep(organizationId, step.id!, {
          status: 'unknown',
          error: 'External job outcome UNKNOWN; not re-executed (provider lookup / operator resolution required)',
        });
        if (step.approvalId != null) {
          await updateAgentApprovalRequest(organizationId, step.approvalId, { status: 'unknown' })
            .catch(() => null);
        }
        const unknown = await updateAgentRun(organizationId, runId, {
          status: 'unknown',
          error: `Step ${step.stepIndex} (${step.tool}) external outcome UNKNOWN`,
        });
        await auditCalling(organizationId, actor, ctx, 'agent_run.unknown',
          'agent_run', String(runId), 'failed',
          'External job UNKNOWN; run parked, never blind-retried',
          { stepIndex: step.stepIndex, tool: step.tool, externalJobId: step.externalJobId });
        return { run: unknown!, held: true, reason: 'external_unknown' };
      }
    }
  }

  if (run.status === 'completed') {
    return { run, held: false, reason: 'Run already completed' };
  }
  const agent = await getServerAgent(organizationId, run.serverAgentId);
  if (!agent || agent.archivedAt || agent.status !== 'active') {
    const failed = await updateAgentRun(organizationId, runId, {
      status: 'failed', error: `Agent is ${agent?.status ?? 'missing'}; run cannot execute`,
      completedAt: new Date(),
    });
    return { run: failed!, held: false, reason: 'agent_not_active' };
  }
  run = (await updateAgentRun(organizationId, runId, {
    status: 'running', startedAt: run.startedAt ?? new Date(), error: null,
  })) ?? run;

  const steps = (await listAgentRunSteps(organizationId, runId))
    .sort((a, b) => a.stepIndex - b.stepIndex);
  for (const step of steps) {
    if (['completed', 'skipped'].includes(step.status)) continue;
    if (step.status === 'awaiting_approval') {
      const parked = await updateAgentRun(organizationId, runId, {
        status: 'awaiting_approval', currentStep: step.stepIndex,
      });
      return { run: parked!, held: true, reason: 'awaiting_approval' };
    }
    if (['failed', 'rejected', 'unknown'].includes(step.status)) {
      const failed = await updateAgentRun(organizationId, runId, {
        status: step.status === 'unknown' ? 'unknown' : 'failed',
        error: step.error || `Step ${step.stepIndex} ${step.status}`,
        completedAt: step.status === 'unknown' ? null : new Date(),
      });
      return { run: failed!, held: step.status === 'unknown', reason: `step_${step.status}` };
    }
    const definition = TOOL_MAP.get(step.tool);
    if (!definition || !agent.allowedTools.includes(step.tool)) {
      const message = `Tool "${step.tool}" is not in the agent allowlist at execution time`;
      await updateAgentRunStep(organizationId, step.id!, {
        status: 'failed', error: message, completedAt: new Date(),
      });
      const failed = await updateAgentRun(organizationId, runId, {
        status: 'failed', error: message, completedAt: new Date(),
      });
      await auditCalling(organizationId, actor, ctx, 'agent_run.tool_blocked',
        'agent_run', String(runId), 'denied', message, { tool: step.tool });
      return { run: failed!, held: false, reason: 'tool_not_allowed' };
    }

    if (definition.kind === 'external') {
      // Approval gate: create (once) and park. Nothing external runs.
      let approval = step.approvalId != null
        ? await getAgentApprovalRequest(organizationId, step.approvalId)
        : null;
      if (!approval) {
        approval = await insertAgentApprovalRequest({
          id: null, organizationId, agentRunId: runId,
          agentRunStepId: step.id, serverAgentId: agent.id!,
          tool: step.tool, actionType: definition.actionType!,
          payload: step.args, status: 'pending',
          requestedAt: new Date(),
          expiresAt: new Date(Date.now() + APPROVAL_TTL_HOURS * 3600_000),
          decidedByUserId: null, decidedAt: null, decisionNote: null,
          externalJobId: null, executionResult: null,
          createdAt: null, updatedAt: null,
        });
        await updateAgentRunStep(organizationId, step.id!, {
          status: 'awaiting_approval', approvalId: approval!.id,
          startedAt: step.startedAt ?? new Date(),
        });
        await auditCalling(organizationId, actor, ctx, 'agent_approval.request',
          'agent_approval_request', String(approval!.id), 'success', null,
          { runId, stepIndex: step.stepIndex, tool: step.tool, actionType: definition.actionType });
      }
      const parked = await updateAgentRun(organizationId, runId, {
        status: 'awaiting_approval', currentStep: step.stepIndex,
      });
      return { run: parked!, held: true, reason: 'awaiting_approval' };
    }

    // Internal tool.
    const attempts = step.attempts + 1;
    await updateAgentRunStep(organizationId, step.id!, {
      status: 'running', attempts, startedAt: step.startedAt ?? new Date(),
    });
    try {
      const result = await executeInternalTool(organizationId, step.tool, step.args);
      await updateAgentRunStep(organizationId, step.id!, {
        status: 'completed', result, error: null, completedAt: new Date(),
      });
      await updateAgentRun(organizationId, runId, { currentStep: step.stepIndex + 1 });
    } catch (err: any) {
      const message = String(err?.message || err);
      if (!err?.terminal && attempts < 3) {
        await updateAgentRunStep(organizationId, step.id!, {
          status: 'pending', error: message,
        });
        await updateAgentRun(organizationId, runId, { status: 'queued' });
        // Throw so the durable queue retries with backoff.
        throw err;
      }
      await updateAgentRunStep(organizationId, step.id!, {
        status: 'failed', error: message, completedAt: new Date(),
      });
      const failed = await updateAgentRun(organizationId, runId, {
        status: 'failed', error: `Step ${step.stepIndex} (${step.tool}): ${message}`,
        completedAt: new Date(),
      });
      await auditCalling(organizationId, actor, ctx, 'agent_run.failed',
        'agent_run', String(runId), 'failed', message,
        { stepIndex: step.stepIndex, tool: step.tool, attempts });
      return { run: failed!, held: false, reason: 'step_failed' };
    }
  }

  const finalSteps = await listAgentRunSteps(organizationId, runId);
  const completed = await updateAgentRun(organizationId, runId, {
    status: 'completed', currentStep: finalSteps.length,
    result: {
      steps: finalSteps.map((s) => ({
        stepIndex: s.stepIndex, tool: s.tool, status: s.status,
        externalJobId: s.externalJobId,
      })),
    },
    completedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'agent_run.completed',
    'agent_run', String(runId), 'success', null, { steps: finalSteps.length });
  return { run: completed!, held: false };
}

/** Durable-queue handler for job type 'agent_run'. */
export async function agentRunJobHandler(job: OutboundJob) {
  const runId = Number((job.payload as any)?.agentRunId);
  if (!runId) {
    const err: any = new Error('agent_run job missing agentRunId');
    err.terminal = true;
    throw err;
  }
  const { run, held, reason } = await executeAgentRun({
    organizationId: job.organizationId, runId,
    actor: { userId: job.createdByUserId, email: null, role: 'system' },
  });
  return {
    result: { agentRunId: runId, status: run.status, held, reason: reason ?? null },
    providerRef: null,
  };
}

export async function listAgentRunsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const runs = await listAgentRuns(organizationId);
    return [...runs].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
      .slice(0, 100).map(publicAgentRun);
  }, [] as any[]);
  return { storeAvailable, runs: data };
}

export async function getAgentRunView(organizationId: number, runId: number) {
  const run = await getAgentRun(organizationId, runId);
  if (!run) throw callingNotFound('Agent run');
  const steps = (await listAgentRunSteps(organizationId, runId))
    .sort((a, b) => a.stepIndex - b.stepIndex);
  const approvals = (await listAgentApprovalRequests(organizationId))
    .filter((a) => a.agentRunId === runId);
  return {
    run: publicAgentRun(run),
    steps: steps.map(publicAgentRunStep),
    approvals: approvals.map(publicApproval),
  };
}

export async function cancelAgentRun(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, runId: number
) {
  const run = await getAgentRun(organizationId, runId);
  if (!run) throw callingNotFound('Agent run');
  if (['completed', 'failed', 'cancelled'].includes(run.status)) {
    throw callingConflict(`Run is already ${run.status}`, 'AGENT_RUN_STATE');
  }
  const updated = await updateAgentRun(organizationId, runId, {
    status: 'cancelled', completedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'agent_run.cancel',
    'agent_run', String(runId));
  return { run: publicAgentRun(updated!) };
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

export async function listApprovalsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const approvals = await listAgentApprovalRequests(organizationId);
    const byStatus: Record<string, number> = {};
    for (const a of approvals) byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
    return {
      approvals: [...approvals].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 200).map(publicApproval),
      summary: { total: approvals.length, byStatus, pending: byStatus.pending ?? 0 },
    };
  }, { approvals: [] as any[], summary: { total: 0, byStatus: {}, pending: 0 } });
  return { storeAvailable, ...data };
}

async function executeApprovedAction(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  approval: AgentApprovalRequest
): Promise<{ externalJobId: number | null; result: Record<string, unknown> }> {
  const payload: any = approval.payload || {};
  const actorPayload = {
    id: actor.userId, email: actor.email, role: actor.role, organizationId,
  };
  if (approval.actionType === 'send_sms') {
    const { job, duplicate } = await getJobStore().enqueue({
      organizationId, jobType: 'sms',
      idempotencyKey: `agent-approval:${approval.id}`,
      payload: {
        to: payload.to, leadId: payload.leadId ?? null,
        content: payload.content,
        aiGenerated: payload.aiGenerated === true,
        aiDisclosureIncluded: payload.aiDisclosureIncluded === true,
        agentApprovalId: approval.id, _actor: actorPayload,
      },
      leadId: payload.leadId != null ? Number(payload.leadId) : null,
      createdByUserId: actor.userId,
    });
    return {
      externalJobId: job.id,
      result: {
        queued: true, jobId: job.id, duplicate,
        note: 'SMS queued on the durable queue; consent/compliance/sender gates are re-checked at dispatch. Not yet sent.',
      },
    };
  }
  if (approval.actionType === 'send_email') {
    const { attempt, jobId, duplicate } = await enqueueEmail(organizationId, actor, ctx, {
      leadId: payload.leadId != null ? Number(payload.leadId) : null,
      toEmail: String(payload.toEmail || ''),
      fromEmail: String(payload.fromEmail || ''),
      fromName: payload.fromName ?? null,
      subject: String(payload.subject || ''),
      bodyText: String(payload.bodyText || ''),
      bodyHtml: payload.bodyHtml ?? null,
      kind: payload.kind === 'transactional' ? 'transactional' : 'marketing',
      idempotencyKey: `agent-approval:${approval.id}`,
    });
    return {
      externalJobId: jobId ?? null,
      result: {
        queued: true, jobId: jobId ?? null,
        attemptId: attempt?.id ?? null, duplicate: Boolean(duplicate),
        note: 'Email queued through the gated email service; domain/consent/suppression re-checked at send. Not yet sent.',
      },
    };
  }
  if (approval.actionType === 'place_ai_call') {
    const config = await activeSophiaConfig(organizationId).catch(() => null);
    const { job, duplicate } = await getJobStore().enqueue({
      organizationId, jobType: 'ai_call',
      idempotencyKey: `agent-approval:${approval.id}`,
      payload: {
        leadId: payload.leadId != null ? Number(payload.leadId) : null,
        phone: payload.phone ?? null,
        sophiaConfigVersion: config?.version ?? null,
        disclosureRequired: config?.disclosureRequired ?? true,
        agentApprovalId: approval.id, _actor: actorPayload,
      },
      leadId: payload.leadId != null ? Number(payload.leadId) : null,
      createdByUserId: actor.userId,
    });
    return {
      externalJobId: job.id,
      result: {
        queued: true, jobId: job.id, duplicate,
        sophiaConfigVersion: config?.version ?? null,
        note: 'AI call queued on the durable ai_call queue with the active Sophia config version stamped. No call has been placed yet; dispatch depends on the configured AI-call handler/backend and its consent/compliance gates.',
      },
    };
  }
  throw callingBad(`Unknown approval actionType ${approval.actionType}`, 'AGENT_APPROVAL_ACTION_UNKNOWN');
}

export async function decideApproval(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  approvalId: number, input: any
) {
  const decision = String(input?.decision || '');
  if (!['approve', 'reject'].includes(decision)) {
    throw callingBad('decision must be approve|reject');
  }
  const approval = await getAgentApprovalRequest(organizationId, approvalId);
  if (!approval) throw callingNotFound('Approval request');
  if (approval.status !== 'pending') {
    throw callingConflict(
      `Approval is ${approval.status}; only pending approvals can be decided`,
      'AGENT_APPROVAL_STATE'
    );
  }
  const now = new Date();
  if (approval.expiresAt && approval.expiresAt < now) {
    await updateAgentApprovalRequest(organizationId, approvalId, { status: 'expired' });
    await auditCalling(organizationId, actor, ctx, 'agent_approval.expired',
      'agent_approval_request', String(approvalId), 'denied',
      'Approval expired before decision', { runId: approval.agentRunId });
    throw callingConflict('Approval request has expired; the run must be re-created', 'AGENT_APPROVAL_EXPIRED');
  }
  const note = String(input?.note || '').trim().slice(0, 1000) || null;

  if (decision === 'reject') {
    const updated = await updateAgentApprovalRequest(organizationId, approvalId, {
      status: 'rejected', decidedByUserId: actor.userId, decidedAt: now,
      decisionNote: note,
    });
    if (approval.agentRunStepId != null) {
      await updateAgentRunStep(organizationId, approval.agentRunStepId, {
        status: 'rejected',
        error: `External action rejected by approver${note ? `: ${note}` : ''}`,
        completedAt: now,
      });
    }
    await updateAgentRun(organizationId, approval.agentRunId, {
      status: 'failed',
      error: `External action ${approval.actionType} rejected at approval gate`,
      completedAt: now,
    });
    await auditCalling(organizationId, actor, ctx, 'agent_approval.reject',
      'agent_approval_request', String(approvalId), 'denied',
      'Approver rejected external action',
      { runId: approval.agentRunId, tool: approval.tool, note });
    return { approval: publicApproval(updated!), executed: false };
  }

  // Approve: record the decision first, then enqueue the external
  // action exactly once (per-approval idempotency key).
  await updateAgentApprovalRequest(organizationId, approvalId, {
    status: 'approved', decidedByUserId: actor.userId, decidedAt: now,
    decisionNote: note,
  });
  await auditCalling(organizationId, actor, ctx, 'agent_approval.approve',
    'agent_approval_request', String(approvalId), 'success', null,
    { runId: approval.agentRunId, tool: approval.tool, note });
  try {
    const { externalJobId, result } = await executeApprovedAction(
      organizationId, actor, ctx, approval
    );
    const updated = await updateAgentApprovalRequest(organizationId, approvalId, {
      status: 'executed', externalJobId, executionResult: result,
    });
    if (approval.agentRunStepId != null) {
      await updateAgentRunStep(organizationId, approval.agentRunStepId, {
        status: 'completed', externalJobId, result, error: null,
        completedAt: new Date(),
      });
    }
    await auditCalling(organizationId, actor, ctx, 'agent_approval.executed',
      'agent_approval_request', String(approvalId), 'success', null,
      { runId: approval.agentRunId, externalJobId });
    // Resume remaining steps durably.
    const { job: resumeJob } = await getJobStore().enqueue({
      organizationId, jobType: 'agent_run',
      idempotencyKey: `agent-run:${approval.agentRunId}:resume:${approval.id}`,
      payload: { agentRunId: approval.agentRunId, serverAgentId: approval.serverAgentId },
      createdByUserId: actor.userId,
    });
    await updateAgentRun(organizationId, approval.agentRunId, {
      status: 'queued', jobId: resumeJob.id,
    });
    return {
      approval: publicApproval(updated!), executed: true,
      externalJobId, resumeJobId: resumeJob.id,
    };
  } catch (err: any) {
    const message = String(err?.message || err);
    const updated = await updateAgentApprovalRequest(organizationId, approvalId, {
      status: 'execution_failed',
      executionResult: { error: message, code: err?.code ?? null },
    });
    if (approval.agentRunStepId != null) {
      await updateAgentRunStep(organizationId, approval.agentRunStepId, {
        status: 'failed', error: message, completedAt: new Date(),
      });
    }
    await updateAgentRun(organizationId, approval.agentRunId, {
      status: 'failed',
      error: `Approved ${approval.actionType} failed to enqueue: ${message}`,
      completedAt: new Date(),
    });
    await auditCalling(organizationId, actor, ctx, 'agent_approval.execution_failed',
      'agent_approval_request', String(approvalId), 'failed', message,
      { runId: approval.agentRunId, code: err?.code ?? null });
    return { approval: publicApproval(updated!), executed: false, error: message };
  }
}
