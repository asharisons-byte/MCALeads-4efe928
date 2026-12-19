/**
 * Sprint 6 batch A API (MCA-044 AI cost ledger + budgets + model
 * routing + PII redaction, MCA-051 attribution + cost-per-meeting).
 *
 * Mounted under /api: tenant routes live under /api/ai-cost/* and
 * /api/attribution/*. RBAC: aiops.manage (director + sales manager)
 * owns cost, budgets, routing, redaction policy and report config;
 * aiops.use may read the attribution funnel (no PII, no cost detail
 * beyond cost-per-meeting). The destructive redact-lead action
 * additionally requires leads.delete (checked in the service) and an
 * exact confirm string. Mutations are plan-gated (planAny:
 * grandfathered legacy orgs always pass), audited in the service
 * layer, org-scoped, and rate-limited via routeRateLimits.
 * Pre-migration (0014) reads degrade with storeAvailable=false and
 * mutations fail closed with a coded 503.
 */
import express, { Response } from 'express';
import {
  requireActiveUser,
  requirePermission,
  AuthRequest,
} from '../middleware/auth.js';
import { requirePlan } from '../server/planGate.js';
import type {
  LeadManagementActor,
  LeadManagementCtx,
} from '../server/leadManagementService.js';
import {
  archiveBudget,
  budgetsView,
  costLedgerView,
  createBudget,
  modelRoutingView,
  redactLeadPii,
  updateBudget,
  upsertModelRoutingPolicy,
} from '../server/aiCostService.js';
import { piiPolicyView, updatePiiPolicy } from '../server/piiRedaction.js';
import {
  archiveReportDefinition,
  attributionView,
  createReportDefinition,
  generateReportSnapshot,
  reportDefinitionsView,
} from '../server/attributionService.js';

const canManage = requirePermission('aiops.manage');
const canUse = requirePermission('aiops.use');
const planAny = requirePlan({});

function actorOf(req: AuthRequest): LeadManagementActor {
  const dbUser = req.dbUser!;
  return { userId: dbUser.id, email: dbUser.email, role: dbUser.canonicalRole };
}
function ctxOf(req: AuthRequest): LeadManagementCtx {
  return { ip: req.ip || null, userAgent: req.headers['user-agent'] || null };
}
const orgOf = (req: AuthRequest) => req.dbUser!.organizationId;
const periodOf = (req: AuthRequest) =>
  req.query.period ? String(req.query.period) : undefined;

function sendError(res: Response, err: any, fallback: string) {
  if (err?.code && err?.httpStatus) {
    return res
      .status(err.httpStatus)
      .json({ success: false, error: err.message, code: err.code, ...(err.details || {}) });
  }
  console.error('[ai-cost]', fallback, err?.message || err);
  return res.status(500).json({ success: false, error: fallback, code: 'AI_COST_FAILED' });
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

export function createCostAttributionRouter() {
  const router = express.Router();

  // --- MCA-044 cost ledger + budgets + routing + redaction ---
  router.get('/ai-cost/ledger', requireActiveUser, canManage,
    wrap('Could not load AI cost ledger', async (req) => ({
      body: await costLedgerView(orgOf(req), { periodKey: periodOf(req) }),
    })));
  router.get('/ai-cost/budgets', requireActiveUser, canManage,
    wrap('Could not load AI budgets', async (req) => ({
      body: await budgetsView(orgOf(req), {
        periodKey: periodOf(req), actor: actorOf(req), ctx: ctxOf(req),
      }),
    })));
  router.post('/ai-cost/budgets', requireActiveUser, canManage, planAny,
    wrap('Could not create AI budget', async (req) => ({
      status: 201,
      body: await createBudget(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.patch('/ai-cost/budgets/:id', requireActiveUser, canManage, planAny,
    wrap('Could not update AI budget', async (req) => ({
      body: await updateBudget(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}),
    })));
  router.delete('/ai-cost/budgets/:id', requireActiveUser, canManage, planAny,
    wrap('Could not archive AI budget', async (req) => ({
      body: await archiveBudget(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.get('/ai-cost/model-routing', requireActiveUser, canManage,
    wrap('Could not load model routing', async (req) => ({
      body: await modelRoutingView(orgOf(req)),
    })));
  router.put('/ai-cost/model-routing', requireActiveUser, canManage, planAny,
    wrap('Could not update model routing', async (req) => ({
      body: await upsertModelRoutingPolicy(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.get('/ai-cost/pii-policy', requireActiveUser, canManage,
    wrap('Could not load PII redaction policy', async (req) => ({
      body: await piiPolicyView(orgOf(req)),
    })));
  router.put('/ai-cost/pii-policy', requireActiveUser, canManage, planAny,
    wrap('Could not update PII redaction policy', async (req) => ({
      body: await updatePiiPolicy(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  // Destructive stored-PII redaction: aiops.manage here + leads.delete
  // + exact confirm in the service. Policy alone never does this.
  router.post('/ai-cost/leads/:id/redact-pii', requireActiveUser, canManage, planAny,
    wrap('Could not redact lead PII', async (req) => ({
      body: await redactLeadPii(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}),
    })));

  // --- MCA-051 attribution + reports ---
  router.get('/attribution', requireActiveUser, canUse,
    wrap('Could not load attribution', async (req) => ({
      body: await attributionView(orgOf(req), { periodKey: periodOf(req) }),
    })));
  router.get('/attribution/reports', requireActiveUser, canManage,
    wrap('Could not load report definitions', async (req) => ({
      body: await reportDefinitionsView(orgOf(req)),
    })));
  router.post('/attribution/reports', requireActiveUser, canManage, planAny,
    wrap('Could not create report definition', async (req) => ({
      status: 201,
      body: await createReportDefinition(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.delete('/attribution/reports/:id', requireActiveUser, canManage, planAny,
    wrap('Could not archive report definition', async (req) => ({
      body: await archiveReportDefinition(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/attribution/reports/snapshot', requireActiveUser, canManage, planAny,
    wrap('Could not generate report snapshot', async (req) => ({
      status: 201,
      body: await generateReportSnapshot(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));

  return router;
}
