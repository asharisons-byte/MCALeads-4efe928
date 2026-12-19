/**
 * Sprint 5 batch C API (MCA-045 AI SMS governance, MCA-047 sequences
 * + unified inbox, MCA-048 workflow builder).
 *
 * Mounted at the app root: tenant routes under /api/automation/*,
 * plus the no-reply timer sweep for cron at
 * POST /api/cron/workflow-no-reply-sweep (CRON_SECRET, service
 * context) as well as authenticated per-org.
 *
 * RBAC: automation.manage (director + sales manager) owns AI SMS
 * settings/mode, sequence + workflow definitions, draft/approval
 * decisions; automation.use (sales roles too) uses the inbox,
 * enrolment, draft generation and QA review. Mutations are
 * plan-gated (ai_calling for AI SMS, automation_queue for
 * sequences/workflows; reads of own data never plan-gated).
 * Cross-org ids answer 404.
 */
import express, { Request, Response } from 'express';
import crypto from 'node:crypto';
import {
  requireActiveUser,
  requirePermission,
  AuthRequest,
} from '../middleware/auth.js';
import { runWithServiceContext } from '../db/rls.js';
import { requirePlan } from '../server/planGate.js';
import { PLAN_FEATURES } from '../server/planCatalogue.js';
import type {
  LeadManagementActor,
  LeadManagementCtx,
} from '../server/leadManagementService.js';
import {
  aiSmsSettingsView,
  decideAiSmsDraft,
  generateAiSmsDraft,
  reviewAiSmsQaSample,
  sampleAiSmsQaManually,
  updateAiSmsSettingsRecord,
} from '../server/aiSmsService.js';
import {
  assignInboxConversation,
  cancelEnrolment,
  createSequence,
  enrolInSequence,
  enrolmentDetailView,
  executeSequenceStep,
  handleInboundReply,
  inboxListView,
  inboxThreadView,
  markInboxConversationRead,
  openInboxForLead,
  publicEnrolment,
  replyInInbox,
  sequencesView,
  updateSequenceRecord,
} from '../server/sequenceInboxService.js';
import {
  createWorkflow,
  createWorkflowDraft,
  decideWorkflowApproval,
  emitWorkflowTrigger,
  executeWorkflowRun,
  publishWorkflowVersion,
  sweepNoReplyWorkflows,
  updateWorkflowDraft,
  updateWorkflowRecord,
  workflowRunDetailView,
  workflowsView,
} from '../server/workflowService.js';

const canManage = requirePermission('automation.manage');
const canUse = requirePermission('automation.use');
const planAiCalling = requirePlan({ feature: PLAN_FEATURES.AI_CALLING });
const planAutomation = requirePlan({ feature: PLAN_FEATURES.AUTOMATION_QUEUE });
const planAny = requirePlan({});

function actorOf(req: AuthRequest): LeadManagementActor {
  const dbUser = req.dbUser!;
  return { userId: dbUser.id, email: dbUser.email, role: dbUser.canonicalRole };
}
function ctxOf(req: AuthRequest): LeadManagementCtx {
  return { ip: req.ip || null, userAgent: req.headers['user-agent'] || null };
}
const orgOf = (req: AuthRequest) => req.dbUser!.organizationId;
const idOf = (req: AuthRequest, name = 'id') => Number(req.params[name]);

function sendError(res: Response, err: any, fallback: string) {
  if (err?.code && err?.httpStatus) {
    return res
      .status(err.httpStatus)
      .json({ success: false, error: err.message, code: err.code, ...(err.details || {}) });
  }
  console.error('[automation]', fallback, err?.message || err);
  return res.status(500).json({ success: false, error: fallback, code: 'AUTOMATION_FAILED' });
}

type Handler = (req: AuthRequest) => Promise<{ status?: number; body: any }>;
const wrap = (fallback: string, handler: Handler) =>
  async (req: AuthRequest, res: Response) => {
    try {
      const { status, body } = await handler(req);
      return res.status(status ?? 200).json({ success: true, ...body });
    } catch (err: any) {
      return sendError(res, err, fallback);
    }
  };

function verifyCron(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = String(req.headers.authorization || '');
  const provided = header.startsWith('Bearer ')
    ? header.slice(7)
    : String(req.headers['x-cron-secret'] || '');
  if (!provided || provided.length !== secret.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}

export function createAutomationRouter() {
  const router = express.Router();

  // --- Cron no-reply sweep (all orgs, service context) ---
  const cronSweep = async (req: Request, res: Response) => {
    if (!verifyCron(req)) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or missing cron secret' });
    }
    try {
      const result = await runWithServiceContext(() =>
        sweepNoReplyWorkflows({ organizationId: null })
      );
      return res.json({ success: true, ...result });
    } catch (err: any) {
      return sendError(res, err, 'No-reply sweep failed');
    }
  };
  router.post('/api/cron/workflow-no-reply-sweep', cronSweep);
  router.get('/api/cron/workflow-no-reply-sweep', cronSweep);

  const api = express.Router();

  // --- MCA-045 AI SMS governance ---
  api.get('/ai-sms', requireActiveUser, canUse, wrap('Could not load AI SMS settings',
    async (req) => ({ body: await aiSmsSettingsView(orgOf(req)) })));
  api.patch('/ai-sms/settings', requireActiveUser, canManage, planAiCalling,
    wrap('Could not update AI SMS settings', async (req) => ({
      body: await updateAiSmsSettingsRecord(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.post('/ai-sms/drafts', requireActiveUser, canUse, planAiCalling,
    wrap('Could not generate AI SMS draft', async (req) => ({
      status: 201,
      body: await generateAiSmsDraft(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.post('/ai-sms/drafts/:id/decide', requireActiveUser, canManage, planAiCalling,
    wrap('Could not decide AI SMS draft', async (req) => ({
      body: await decideAiSmsDraft(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), req.body || {}),
    })));
  api.post('/ai-sms/drafts/:id/qa-sample', requireActiveUser, canUse, planAny,
    wrap('Could not sample draft for QA', async (req) => ({
      body: await sampleAiSmsQaManually(orgOf(req), actorOf(req), ctxOf(req), idOf(req)),
    })));
  api.post('/ai-sms/qa/:id/review', requireActiveUser, canUse, planAny,
    wrap('Could not review QA sample', async (req) => ({
      body: await reviewAiSmsQaSample(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), req.body || {}),
    })));

  // --- MCA-047 sequences ---
  api.get('/sequences', requireActiveUser, canUse, wrap('Could not load sequences',
    async (req) => ({ body: await sequencesView(orgOf(req)) })));
  api.post('/sequences', requireActiveUser, canManage, planAutomation,
    wrap('Could not create sequence', async (req) => ({
      status: 201,
      body: await createSequence(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.patch('/sequences/:id', requireActiveUser, canManage, planAutomation,
    wrap('Could not update sequence', async (req) => ({
      body: await updateSequenceRecord(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), req.body || {}),
    })));
  api.post('/sequences/:id/enrol', requireActiveUser, canUse, planAutomation,
    wrap('Could not enrol leads', async (req) => ({
      status: 201,
      body: await enrolInSequence(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), req.body || {}),
    })));
  api.get('/sequences/enrolments/:id', requireActiveUser, canUse,
    wrap('Could not load enrolment', async (req) => ({
      body: await enrolmentDetailView(orgOf(req), idOf(req)),
    })));
  api.post('/sequences/enrolments/:id/advance', requireActiveUser, canUse, planAutomation,
    wrap('Could not advance enrolment', async (req) => {
      const { enrolment, held, reason } = await executeSequenceStep({
        organizationId: orgOf(req), enrolmentId: idOf(req),
        actor: actorOf(req), ctx: ctxOf(req),
      });
      return { body: { enrolment: publicEnrolment(enrolment), held, reason } };
    }));
  api.post('/sequences/enrolments/:id/cancel', requireActiveUser, canUse, planAutomation,
    wrap('Could not cancel enrolment', async (req) => ({
      body: await cancelEnrolment(orgOf(req), actorOf(req), ctxOf(req), idOf(req)),
    })));

  // --- MCA-047 unified inbox ---
  api.get('/inbox', requireActiveUser, canUse, wrap('Could not load inbox',
    async (req) => ({ body: await inboxListView(orgOf(req)) })));
  api.get('/inbox/lead/:leadId', requireActiveUser, canUse,
    wrap('Could not open inbox thread', async (req) => ({
      body: await openInboxForLead(orgOf(req), idOf(req, 'leadId')),
    })));
  api.get('/inbox/:id', requireActiveUser, canUse, wrap('Could not load inbox thread',
    async (req) => ({ body: await inboxThreadView(orgOf(req), idOf(req)) })));
  api.patch('/inbox/:id/assign', requireActiveUser, canUse, planAny,
    wrap('Could not assign conversation', async (req) => ({
      body: await assignInboxConversation(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), req.body || {}),
    })));
  api.post('/inbox/:id/read', requireActiveUser, canUse, planAny,
    wrap('Could not mark conversation read', async (req) => ({
      body: await markInboxConversationRead(orgOf(req), actorOf(req), ctxOf(req), idOf(req)),
    })));
  api.post('/inbox/:id/reply', requireActiveUser, canUse, planAny,
    wrap('Could not queue reply', async (req) => ({
      body: await replyInInbox(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), req.body || {}),
    })));
  // Inbound reply seam for channels without a webhook hook yet
  // (email/call/voicemail): records the item, stops sequences and
  // emits workflow reply triggers. SMS replies arrive via webhook.
  api.post('/inbound-reply', requireActiveUser, canUse, planAny,
    wrap('Could not record inbound reply', async (req) => {
      const body = req.body || {};
      const leadId = Number(body.leadId);
      const channel = String(body.channel || 'sms');
      if (!Number.isInteger(leadId) || leadId <= 0) {
        return { status: 400, body: { error: 'leadId is required', code: 'BAD_REQUEST' } };
      }
      if (!['sms', 'email', 'call', 'voicemail'].includes(channel)) {
        return { status: 400, body: { error: 'channel must be sms|email|call|voicemail', code: 'BAD_REQUEST' } };
      }
      const result = await handleInboundReply({
        organizationId: orgOf(req), leadId,
        channel: channel as any,
        body: String(body.body || '').slice(0, 10000),
        externalRef: String(body.externalRef || '').trim() ||
          `manual:${Date.now()}:${leadId}`,
        actor: actorOf(req),
      });
      return { body: result };
    }));

  // --- MCA-048 workflows ---
  api.get('/workflows', requireActiveUser, canUse, wrap('Could not load workflows',
    async (req) => ({ body: await workflowsView(orgOf(req)) })));
  api.post('/workflows', requireActiveUser, canManage, planAutomation,
    wrap('Could not create workflow', async (req) => ({
      status: 201,
      body: await createWorkflow(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.patch('/workflows/:id', requireActiveUser, canManage, planAutomation,
    wrap('Could not update workflow', async (req) => ({
      body: await updateWorkflowRecord(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), req.body || {}),
    })));
  api.post('/workflows/:id/versions', requireActiveUser, canManage, planAutomation,
    wrap('Could not create workflow draft', async (req) => ({
      status: 201,
      body: await createWorkflowDraft(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), req.body || {}),
    })));
  api.patch('/workflows/:id/versions/:versionId', requireActiveUser, canManage, planAutomation,
    wrap('Could not update workflow draft', async (req) => ({
      body: await updateWorkflowDraft(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), idOf(req, 'versionId'),
        req.body || {}),
    })));
  api.post('/workflows/:id/versions/:versionId/publish',
    requireActiveUser, canManage, planAutomation,
    wrap('Could not publish workflow version', async (req) => ({
      body: await publishWorkflowVersion(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), idOf(req, 'versionId')),
    })));
  api.post('/workflows/trigger', requireActiveUser, canUse, planAutomation,
    wrap('Could not emit workflow trigger', async (req) => ({
      status: 201,
      body: await emitWorkflowTrigger(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.post('/workflows/no-reply-sweep', requireActiveUser, canManage, planAutomation,
    wrap('Could not run no-reply sweep', async (req) => ({
      body: await sweepNoReplyWorkflows({
        organizationId: orgOf(req), actor: actorOf(req),
      }),
    })));
  api.get('/workflows/runs/:id', requireActiveUser, canUse,
    wrap('Could not load workflow run', async (req) => ({
      body: await workflowRunDetailView(orgOf(req), idOf(req)),
    })));
  api.post('/workflows/runs/:id/execute', requireActiveUser, canUse, planAutomation,
    wrap('Could not execute workflow run', async (req) => {
      const { run, held, reason } = await executeWorkflowRun({
        organizationId: orgOf(req), runId: idOf(req),
        actor: actorOf(req), ctx: ctxOf(req),
      });
      const detail = await workflowRunDetailView(orgOf(req), run.id!);
      return { body: { ...detail, held, reason } };
    }));
  api.post('/workflows/approvals/:id/decide', requireActiveUser, canManage, planAutomation,
    wrap('Could not decide workflow approval', async (req) => ({
      body: await decideWorkflowApproval(
        orgOf(req), actorOf(req), ctxOf(req), idOf(req), req.body || {}),
    })));

  router.use('/api/automation', api);
  return router;
}
