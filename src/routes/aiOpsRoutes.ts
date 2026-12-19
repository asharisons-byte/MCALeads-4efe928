/**
 * Sprint 5 batch B API (MCA-040 link tracking + conversation SLA,
 * MCA-041 Sophia config/versioning/evals, MCA-042 disclosure/AMD/
 * handoff/QA/cost, MCA-043 server agent runtime + approvals).
 *
 * Mounted at the app root: tenant routes live under /api/ai-ops/*,
 * the public tracked-link resolver is GET /l/{code}, and the SLA
 * breach/escalation sweep is available to cron at
 * POST /api/cron/conversation-sla-sweep (CRON_SECRET, service
 * context) as well as authenticated per-org.
 *
 * RBAC: aiops.manage (director + sales manager) owns Sophia
 * config/evals, server agents, approval decisions and cost;
 * aiops.use (sales roles too) uses links, SLA, handoff and QA.
 * Mutations are plan-gated (ai_calling for Sophia config/evals,
 * automation_queue for agent registry/runs; reads of own data are
 * never plan-gated). Cross-org ids answer 404.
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
  createTrackedLink,
  linkAttributionReport,
  listTrackedLinksView,
  resolveTrackedLink,
  setTrackedLinkStatus,
} from '../server/linkTrackingService.js';
import {
  archiveSlaPolicy,
  assignSlaTimer,
  closeSlaTimer,
  conversationSlaView,
  createSlaPolicy,
  respondSlaTimer,
  startSlaTimer,
  sweepConversationSla,
  updateSlaPolicy,
} from '../server/conversationSlaService.js';
import {
  createConfigDraft,
  createEvalCase,
  getEvalRunView,
  listConfigVersionsView,
  listDisclosureLogsView,
  listEvalCasesView,
  listEvalRunsView,
  publishConfigVersion,
  rollbackConfigVersion,
  runEvals,
  updateConfigDraft,
  updateEvalCase,
} from '../server/sophiaConfigService.js';
import {
  acceptHandoff,
  addQaReview,
  cancelHandoff,
  completeHandoff,
  costPerConversationView,
  listAmdDecisionsView,
  listHandoffsView,
  listQaReviewsView,
  requestHandoff,
  sampleQaReviews,
  submitQaReview,
} from '../server/callQualityService.js';
import {
  cancelAgentRun,
  createAgentRun,
  createServerAgent,
  decideApproval,
  executeAgentRun,
  getAgentRunView,
  listAgentRunsView,
  listApprovalsView,
  listServerAgentsView,
  publicAgentRun,
  updateServerAgentRecord,
} from '../server/agentRuntimeService.js';

const canManage = requirePermission('aiops.manage');
const canUse = requirePermission('aiops.use');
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

function sendError(res: Response, err: any, fallback: string) {
  if (err?.code && err?.httpStatus) {
    return res
      .status(err.httpStatus)
      .json({ success: false, error: err.message, code: err.code, ...(err.details || {}) });
  }
  console.error('[ai-ops]', fallback, err?.message || err);
  return res.status(500).json({ success: false, error: fallback, code: 'AI_OPS_FAILED' });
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

export function createAiOpsRouter() {
  const router = express.Router();

  // --- Public tracked-link resolver (MCA-040) ---
  // No CRM auth: the unguessable code is the capability; the click is
  // recorded org-scoped via the link row under service context.
  router.get('/l/:code', async (req: Request, res: Response) => {
    try {
      const result = await runWithServiceContext(() =>
        resolveTrackedLink({
          code: String(req.params.code || ''),
          userAgent: req.headers['user-agent'] || null,
          referer: String(req.headers.referer || req.headers.referrer || '') || null,
          ip: req.ip || null,
          headers: req.headers as Record<string, string | string[] | undefined>,
        })
      );
      if (result.outcome === 'redirect') {
        res.setHeader('Cache-Control', 'no-store');
        return res.redirect(302, result.destinationUrl);
      }
      if (result.outcome === 'gone') {
        return res.status(410).type('text/plain')
          .send(`This link is no longer active (${result.reason}).`);
      }
      return res.status(404).type('text/plain').send('Link not found.');
    } catch (err: any) {
      console.error('[ai-ops] link resolve failed', err?.message || err);
      return res.status(500).type('text/plain').send('Link resolution failed.');
    }
  });

  // --- Cron SLA sweep (all orgs, service context) ---
  const cronSweep = async (req: Request, res: Response) => {
    if (!verifyCron(req)) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or missing cron secret' });
    }
    try {
      const result = await runWithServiceContext(() =>
        sweepConversationSla({ organizationId: null })
      );
      return res.json({ success: true, ...result });
    } catch (err: any) {
      return sendError(res, err, 'SLA sweep failed');
    }
  };
  router.post('/api/cron/conversation-sla-sweep', cronSweep);
  router.get('/api/cron/conversation-sla-sweep', cronSweep);

  const api = express.Router();

  // --- MCA-040 tracked links ---
  api.get('/links', requireActiveUser, canUse, wrap('Could not load tracked links',
    async (req) => ({ body: await listTrackedLinksView(orgOf(req)) })));
  api.post('/links', requireActiveUser, canUse, planAny,
    wrap('Could not create tracked link', async (req) => ({
      status: 201,
      body: await createTrackedLink(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.patch('/links/:id/status', requireActiveUser, canUse, planAny,
    wrap('Could not update tracked link', async (req) => ({
      body: await setTrackedLinkStatus(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  api.get('/links/attribution', requireActiveUser, canUse,
    wrap('Could not load link attribution', async (req) => ({
      body: await linkAttributionReport(orgOf(req)),
    })));

  // --- MCA-040 conversation SLA ---
  api.get('/sla', requireActiveUser, canUse, wrap('Could not load conversation SLA',
    async (req) => ({ body: await conversationSlaView(orgOf(req), actorOf(req)) })));
  api.post('/sla/policies', requireActiveUser, canManage, planAny,
    wrap('Could not create SLA policy', async (req) => ({
      status: 201,
      body: await createSlaPolicy(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.patch('/sla/policies/:id', requireActiveUser, canManage, planAny,
    wrap('Could not update SLA policy', async (req) => ({
      body: await updateSlaPolicy(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  api.delete('/sla/policies/:id', requireActiveUser, canManage, planAny,
    wrap('Could not archive SLA policy', async (req) => ({
      body: await archiveSlaPolicy(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  api.post('/sla/timers', requireActiveUser, canUse, planAny,
    wrap('Could not start SLA timer', async (req) => ({
      status: 201,
      body: await startSlaTimer(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.post('/sla/timers/:id/respond', requireActiveUser, canUse, planAny,
    wrap('Could not respond to SLA timer', async (req) => ({
      body: await respondSlaTimer(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  api.patch('/sla/timers/:id/assign', requireActiveUser, canUse, planAny,
    wrap('Could not assign SLA timer', async (req) => ({
      body: await assignSlaTimer(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  api.post('/sla/timers/:id/close', requireActiveUser, canUse, planAny,
    wrap('Could not close SLA timer', async (req) => ({
      body: await closeSlaTimer(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  api.post('/sla/sweep', requireActiveUser, canUse, planAny,
    wrap('SLA sweep failed', async (req) => ({
      body: await sweepConversationSla({
        organizationId: orgOf(req), actor: actorOf(req), ctx: ctxOf(req),
      }),
    })));

  // --- MCA-041 Sophia config versions ---
  api.get('/sophia-config', requireActiveUser, canUse,
    wrap('Could not load Sophia config', async (req) => ({
      body: await listConfigVersionsView(orgOf(req)),
    })));
  api.post('/sophia-config', requireActiveUser, canManage, planAiCalling,
    wrap('Could not create Sophia config draft', async (req) => ({
      status: 201,
      body: await createConfigDraft(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.patch('/sophia-config/:id', requireActiveUser, canManage, planAiCalling,
    wrap('Could not update Sophia config draft', async (req) => ({
      body: await updateConfigDraft(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  api.post('/sophia-config/:id/publish', requireActiveUser, canManage, planAiCalling,
    wrap('Could not publish Sophia config', async (req) => ({
      body: await publishConfigVersion(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  api.post('/sophia-config/:id/rollback', requireActiveUser, canManage, planAiCalling,
    wrap('Could not roll back Sophia config', async (req) => ({
      body: await rollbackConfigVersion(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));

  // --- MCA-041 evals ---
  api.get('/evals/cases', requireActiveUser, canUse,
    wrap('Could not load eval cases', async (req) => ({
      body: await listEvalCasesView(orgOf(req)),
    })));
  api.post('/evals/cases', requireActiveUser, canManage, planAiCalling,
    wrap('Could not create eval case', async (req) => ({
      status: 201,
      body: await createEvalCase(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.patch('/evals/cases/:id', requireActiveUser, canManage, planAiCalling,
    wrap('Could not update eval case', async (req) => ({
      body: await updateEvalCase(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  api.get('/evals/runs', requireActiveUser, canUse,
    wrap('Could not load eval runs', async (req) => ({
      body: await listEvalRunsView(
        orgOf(req),
        req.query.configVersionId ? Number(req.query.configVersionId) : undefined
      ),
    })));
  api.post('/evals/runs', requireActiveUser, canManage, planAiCalling,
    wrap('Eval run failed', async (req) => ({
      status: 201,
      body: await runEvals(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.get('/evals/runs/:id', requireActiveUser, canUse,
    wrap('Could not load eval run', async (req) => ({
      body: await getEvalRunView(orgOf(req), Number(req.params.id)),
    })));

  // --- MCA-042 disclosure / AMD / handoff / QA / cost ---
  api.get('/disclosure-logs', requireActiveUser, canUse,
    wrap('Could not load disclosure logs', async (req) => ({
      body: await listDisclosureLogsView(orgOf(req)),
    })));
  api.get('/amd-decisions', requireActiveUser, canUse,
    wrap('Could not load AMD decisions', async (req) => ({
      body: await listAmdDecisionsView(orgOf(req)),
    })));
  api.get('/handoffs', requireActiveUser, canUse,
    wrap('Could not load handoffs', async (req) => ({
      body: await listHandoffsView(orgOf(req)),
    })));
  api.post('/handoffs', requireActiveUser, canUse, planAny,
    wrap('Could not request handoff', async (req) => ({
      status: 201,
      body: await requestHandoff(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.post('/handoffs/:id/accept', requireActiveUser, canUse, planAny,
    wrap('Could not accept handoff', async (req) => ({
      body: await acceptHandoff(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  api.post('/handoffs/:id/complete', requireActiveUser, canUse, planAny,
    wrap('Could not complete handoff', async (req) => ({
      body: await completeHandoff(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  api.post('/handoffs/:id/cancel', requireActiveUser, canUse, planAny,
    wrap('Could not cancel handoff', async (req) => ({
      body: await cancelHandoff(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  api.get('/qa-reviews', requireActiveUser, canUse,
    wrap('Could not load QA reviews', async (req) => ({
      body: await listQaReviewsView(orgOf(req)),
    })));
  api.post('/qa-reviews', requireActiveUser, canUse, planAny,
    wrap('Could not add QA review', async (req) => ({
      status: 201,
      body: await addQaReview(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.post('/qa-reviews/sample', requireActiveUser, canManage, planAny,
    wrap('QA sampling failed', async (req) => ({
      body: await sampleQaReviews(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.post('/qa-reviews/:id/submit', requireActiveUser, canUse, planAny,
    wrap('Could not submit QA review', async (req) => ({
      body: await submitQaReview(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  api.get('/cost-per-conversation', requireActiveUser, canManage,
    wrap('Could not load cost per conversation', async (req) => ({
      body: await costPerConversationView(orgOf(req), {
        periodKey: req.query.period ? String(req.query.period) : undefined,
      }),
    })));

  // --- MCA-043 server agents / runs / approvals ---
  api.get('/agents', requireActiveUser, canUse,
    wrap('Could not load server agents', async (req) => ({
      body: await listServerAgentsView(orgOf(req)),
    })));
  api.post('/agents', requireActiveUser, canManage, planAutomation,
    wrap('Could not create server agent', async (req) => ({
      status: 201,
      body: await createServerAgent(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.patch('/agents/:id', requireActiveUser, canManage, planAutomation,
    wrap('Could not update server agent', async (req) => ({
      body: await updateServerAgentRecord(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  api.get('/agent-runs', requireActiveUser, canUse,
    wrap('Could not load agent runs', async (req) => ({
      body: await listAgentRunsView(orgOf(req)),
    })));
  api.post('/agent-runs', requireActiveUser, canManage, planAutomation,
    wrap('Could not create agent run', async (req) => ({
      status: 201,
      body: await createAgentRun(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  api.get('/agent-runs/:id', requireActiveUser, canUse,
    wrap('Could not load agent run', async (req) => ({
      body: await getAgentRunView(orgOf(req), Number(req.params.id)),
    })));
  api.post('/agent-runs/:id/execute', requireActiveUser, canManage, planAutomation,
    wrap('Agent run execution failed', async (req) => {
      const { run, held, reason } = await executeAgentRun({
        organizationId: orgOf(req), runId: Number(req.params.id),
        actor: actorOf(req), ctx: ctxOf(req),
      });
      return { body: { run: publicAgentRun(run), held, reason: reason ?? null } };
    }));
  api.post('/agent-runs/:id/cancel', requireActiveUser, canManage, planAny,
    wrap('Could not cancel agent run', async (req) => ({
      body: await cancelAgentRun(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  api.get('/approvals', requireActiveUser, canUse,
    wrap('Could not load approvals', async (req) => ({
      body: await listApprovalsView(orgOf(req)),
    })));
  api.post('/approvals/:id/decide', requireActiveUser, canManage, planAny,
    wrap('Approval decision failed', async (req) => ({
      body: await decideApproval(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));

  router.use('/api/ai-ops', api);
  return router;
}
