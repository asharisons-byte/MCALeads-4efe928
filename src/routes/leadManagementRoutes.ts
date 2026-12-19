/**
 * Lead-management API (Sprint 4 batch A: MCA-031 + MCA-032; batch B:
 * MCA-033 async import + verification/enrichment, MCA-034 duplicate
 * candidates/merge/undo).
 *
 * RBAC: reads + segment evaluation need leads.read; day-to-day lead
 * work (custom values, tagging, moving a lead, applying assignment
 * rules, async import, verification/enrichment runs) needs leads.write;
 * building fields/tags/segments/views for the org, pipelines/stages,
 * assignment rules, the SLA escalation sweep and duplicate
 * candidates/merge/undo/dismiss need leads.manage (Agency Director +
 * Sales Manager). Duplicate merges additionally require explicit
 * confirm:true in the body — never auto-merged.
 * Mutations are plan-gated (requirePlan: grandfathered legacy orgs and
 * active/trialing subscriptions pass; expired/canceled are denied 402
 * + audited; reads of own data are never plan-gated). Segment
 * evaluation and assignment dry-runs persist nothing, so they are not
 * plan-gated. All routes org-scoped via requireActiveUser's RLS
 * context; cross-org ids answer 404 from the service.
 */
import express, { Response } from 'express';
import {
  requireActiveUser,
  requirePermission,
  AuthRequest,
} from '../middleware/auth.js';
import { requirePlan } from '../server/planGate.js';
import { hasPermission } from '../utils/permissions.js';
import {
  LeadManagementError,
  applyAssignmentRules,
  assignLeadToPipeline,
  assignTags,
  createCustomField,
  createPipeline,
  createRule,
  createSavedView,
  createSegment,
  createStage,
  deleteCustomField,
  deletePipelineById,
  deleteRule,
  deleteSavedView,
  deleteSegment,
  deleteStage,
  deleteTag,
  escalateSlaBreaches,
  evaluateSegment,
  getLeadCustomValues,
  getLeadPipeline,
  getLeadTags,
  getSavedViewLeads,
  listCustomFields,
  listPipelinesWithStages,
  listRules,
  listSavedViews,
  listSegments,
  listSlaAssignments,
  listTags,
  pipelineBoard,
  removeLeadPipelineAssignment,
  reorderStages,
  setLeadCustomValues,
  updateCustomField,
  updatePipelineById,
  updateRule,
  updateSavedView,
  updateSegment,
  updateStage,
  updateTag,
  createTag,
  type LeadManagementActor,
} from '../server/leadManagementService.js';


import {
  cancelLeadImport,
  enqueueLeadImport,
  getLeadImport,
  listLeadImports,
  retryLeadImport,
} from '../server/leadImportService.js';
import {
  getLeadVerification,
  runLeadEnrichment,
  runLeadVerification,
} from '../server/leadVerificationService.js';
import {
  dismissDuplicateCandidate,
  listDuplicateCandidates,
  listDuplicateMerges,
  mergeDuplicateLeads,
  previewDuplicateMerge,
  undoDuplicateMerge,
} from '../server/duplicateMergeService.js';

const canRead = requirePermission('leads.read');
const canWrite = requirePermission('leads.write');
const canManage = requirePermission('leads.manage');
const planOk = requirePlan({});

function actorOf(req: AuthRequest): LeadManagementActor {
  const dbUser = req.dbUser!;
  return { userId: dbUser.id, email: dbUser.email, role: dbUser.canonicalRole };
}
function ctxOf(req: AuthRequest) {
  return { ip: req.ip || null, userAgent: req.headers['user-agent'] || null };
}
const orgOf = (req: AuthRequest) => req.dbUser!.organizationId;
const boolQuery = (v: unknown) => v === 'true' || v === '1';

export function sendLeadManagementError(res: Response, err: any, fallback: string) {
  if (err instanceof LeadManagementError || (err?.code && err?.httpStatus)) {
    return res
      .status(err.httpStatus)
      .json({ success: false, error: err.message, code: err.code, ...(err.details || {}) });
  }
  console.error('[lead-management]', fallback, err?.message || err);
  return res.status(500).json({ success: false, error: fallback, code: 'LEAD_MANAGEMENT_FAILED' });
}

type Handler = (req: AuthRequest) => Promise<{ status?: number; body: any }>;
const wrap = (fallback: string, handler: Handler) =>
  async (req: AuthRequest, res: Response) => {
    try {
      const { status, body } = await handler(req);
      return res.status(status ?? 200).json({ success: true, ...body });
    } catch (err: any) {
      return sendLeadManagementError(res, err, fallback);
    }
  };

export function createLeadManagementRouter() {
  const router = express.Router();
  const base = '/lead-management';

  // --- Custom fields (MCA-031) ---
  router.get(`${base}/custom-fields`, requireActiveUser, canRead, wrap('Could not load custom fields',
    async (req) => ({ body: await listCustomFields(orgOf(req), actorOf(req), boolQuery(req.query.includeArchived)) })));
  router.post(`${base}/custom-fields`, requireActiveUser, canManage, planOk, wrap('Could not create custom field',
    async (req) => ({ status: 201, body: await createCustomField(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));
  router.patch(`${base}/custom-fields/:id`, requireActiveUser, canManage, planOk, wrap('Could not update custom field',
    async (req) => ({ body: await updateCustomField(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}) })));
  router.delete(`${base}/custom-fields/:id`, requireActiveUser, canManage, planOk, wrap('Could not delete custom field',
    async (req) => ({ body: await deleteCustomField(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), boolQuery(req.query.hard)) })));

  router.get(`${base}/leads/:leadId/custom-values`, requireActiveUser, canRead, wrap('Could not load custom values',
    async (req) => ({ body: await getLeadCustomValues(orgOf(req), actorOf(req), req.params.leadId) })));
  router.put(`${base}/leads/:leadId/custom-values`, requireActiveUser, canWrite, planOk, wrap('Could not save custom values',
    async (req) => ({ body: await setLeadCustomValues(orgOf(req), actorOf(req), ctxOf(req), req.params.leadId, (req.body || {}).values) })));

  // --- Tags (MCA-031) ---
  router.get(`${base}/tags`, requireActiveUser, canRead, wrap('Could not load tags',
    async (req) => ({ body: await listTags(orgOf(req), actorOf(req), boolQuery(req.query.includeArchived)) })));
  router.post(`${base}/tags`, requireActiveUser, canManage, planOk, wrap('Could not create tag',
    async (req) => ({ status: 201, body: await createTag(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));
  router.patch(`${base}/tags/:id`, requireActiveUser, canManage, planOk, wrap('Could not update tag',
    async (req) => ({ body: await updateTag(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}) })));
  router.delete(`${base}/tags/:id`, requireActiveUser, canManage, planOk, wrap('Could not delete tag',
    async (req) => ({ body: await deleteTag(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), boolQuery(req.query.hard)) })));
  router.get(`${base}/leads/:leadId/tags`, requireActiveUser, canRead, wrap('Could not load lead tags',
    async (req) => ({ body: await getLeadTags(orgOf(req), actorOf(req), req.params.leadId) })));
  router.post(`${base}/tags/assign`, requireActiveUser, canWrite, planOk, wrap('Could not assign tags',
    async (req) => ({ body: await assignTags(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));

  // --- Segments / smart lists (MCA-031) ---
  router.get(`${base}/segments`, requireActiveUser, canRead, wrap('Could not load segments',
    async (req) => ({ body: await listSegments(orgOf(req), actorOf(req), boolQuery(req.query.includeArchived)) })));
  router.post(`${base}/segments`, requireActiveUser, canManage, planOk, wrap('Could not create segment',
    async (req) => ({ status: 201, body: await createSegment(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));
  router.patch(`${base}/segments/:id`, requireActiveUser, canManage, planOk, wrap('Could not update segment',
    async (req) => ({ body: await updateSegment(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}) })));
  router.delete(`${base}/segments/:id`, requireActiveUser, canManage, planOk, wrap('Could not delete segment',
    async (req) => ({ body: await deleteSegment(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), boolQuery(req.query.hard)) })));
  // Evaluation persists nothing: leads.read only, no plan gate.
  router.post(`${base}/segments/evaluate`, requireActiveUser, canRead, wrap('Could not evaluate segment',
    async (req) => ({ body: await evaluateSegment(orgOf(req), actorOf(req), req.body || {}) })));
  router.get(`${base}/segments/:id/leads`, requireActiveUser, canRead, wrap('Could not load segment leads',
    async (req) => ({
      body: await evaluateSegment(orgOf(req), actorOf(req), {
        segmentId: Number(req.params.id),
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        offset: req.query.offset ? Number(req.query.offset) : undefined,
      }),
    })));

  // --- Saved views (MCA-031) ---
  router.get(`${base}/views`, requireActiveUser, canRead, wrap('Could not load saved views',
    async (req) => ({ body: await listSavedViews(orgOf(req), actorOf(req)) })));
  router.post(`${base}/views`, requireActiveUser, canWrite, planOk, wrap('Could not create saved view',
    async (req) => ({ status: 201, body: await createSavedView(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));
  router.patch(`${base}/views/:id`, requireActiveUser, canWrite, planOk, wrap('Could not update saved view',
    async (req) => ({
      body: await updateSavedView(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {},
        hasPermission(actorOf(req).role, 'leads.manage')),
    })));
  router.delete(`${base}/views/:id`, requireActiveUser, canWrite, planOk, wrap('Could not delete saved view',
    async (req) => ({
      body: await deleteSavedView(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id),
        hasPermission(actorOf(req).role, 'leads.manage')),
    })));
  router.get(`${base}/views/:id/leads`, requireActiveUser, canRead, wrap('Could not load view leads',
    async (req) => ({
      body: await getSavedViewLeads(orgOf(req), actorOf(req), Number(req.params.id), {
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        offset: req.query.offset ? Number(req.query.offset) : undefined,
      }),
    })));

  // --- Pipelines + stages (MCA-032) ---
  router.get(`${base}/pipelines`, requireActiveUser, canRead, wrap('Could not load pipelines',
    async (req) => ({ body: await listPipelinesWithStages(orgOf(req), actorOf(req), boolQuery(req.query.includeArchived)) })));
  router.post(`${base}/pipelines`, requireActiveUser, canManage, planOk, wrap('Could not create pipeline',
    async (req) => ({ status: 201, body: await createPipeline(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));
  router.patch(`${base}/pipelines/:id`, requireActiveUser, canManage, planOk, wrap('Could not update pipeline',
    async (req) => ({ body: await updatePipelineById(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}) })));
  router.delete(`${base}/pipelines/:id`, requireActiveUser, canManage, planOk, wrap('Could not delete pipeline',
    async (req) => ({ body: await deletePipelineById(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)) })));
  router.get(`${base}/pipelines/:id/board`, requireActiveUser, canRead, wrap('Could not load pipeline board',
    async (req) => ({
      body: await pipelineBoard(orgOf(req), actorOf(req), Number(req.params.id),
        req.query.perStageLimit ? Number(req.query.perStageLimit) : 50),
    })));
  router.post(`${base}/pipelines/:id/stages`, requireActiveUser, canManage, planOk, wrap('Could not create stage',
    async (req) => ({ status: 201, body: await createStage(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}) })));
  router.patch(`${base}/pipelines/:id/stages/:stageId`, requireActiveUser, canManage, planOk, wrap('Could not update stage',
    async (req) => ({ body: await updateStage(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), Number(req.params.stageId), req.body || {}) })));
  router.post(`${base}/pipelines/:id/stages/reorder`, requireActiveUser, canManage, planOk, wrap('Could not reorder stages',
    async (req) => ({ body: await reorderStages(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), (req.body || {}).stageIds) })));
  router.delete(`${base}/pipelines/:id/stages/:stageId`, requireActiveUser, canManage, planOk, wrap('Could not delete stage',
    async (req) => ({
      body: await deleteStage(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), Number(req.params.stageId),
        req.query.reassignToStageId ? Number(req.query.reassignToStageId) : null),
    })));

  router.get(`${base}/leads/:leadId/pipeline`, requireActiveUser, canRead, wrap('Could not load lead pipeline',
    async (req) => ({ body: await getLeadPipeline(orgOf(req), actorOf(req), req.params.leadId) })));
  router.put(`${base}/leads/:leadId/pipeline`, requireActiveUser, canWrite, planOk, wrap('Could not assign lead to pipeline',
    async (req) => ({ body: await assignLeadToPipeline(orgOf(req), actorOf(req), ctxOf(req), req.params.leadId, req.body || {}) })));
  router.delete(`${base}/leads/:leadId/pipeline`, requireActiveUser, canWrite, planOk, wrap('Could not remove pipeline assignment',
    async (req) => ({ body: await removeLeadPipelineAssignment(orgOf(req), actorOf(req), ctxOf(req), req.params.leadId) })));

  // --- SLA (MCA-032) ---
  router.get(`${base}/sla`, requireActiveUser, canRead, wrap('Could not load SLA assignments',
    async (req) => ({
      body: await listSlaAssignments(orgOf(req), actorOf(req), {
        state: req.query.state ? String(req.query.state) : undefined,
      }),
    })));
  router.post(`${base}/sla/escalate`, requireActiveUser, canManage, planOk, wrap('Could not escalate SLA breaches',
    async (req) => ({ body: await escalateSlaBreaches(orgOf(req), actorOf(req), ctxOf(req)) })));

  // --- Assignment rules (MCA-032) ---
  router.get(`${base}/assignment-rules`, requireActiveUser, canRead, wrap('Could not load assignment rules',
    async (req) => ({ body: await listRules(orgOf(req), boolQuery(req.query.includeArchived)) })));
  router.post(`${base}/assignment-rules`, requireActiveUser, canManage, planOk, wrap('Could not create assignment rule',
    async (req) => ({ status: 201, body: await createRule(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));
  router.patch(`${base}/assignment-rules/:id`, requireActiveUser, canManage, planOk, wrap('Could not update assignment rule',
    async (req) => ({ body: await updateRule(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}) })));
  router.delete(`${base}/assignment-rules/:id`, requireActiveUser, canManage, planOk, wrap('Could not delete assignment rule',
    async (req) => ({ body: await deleteRule(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), boolQuery(req.query.hard)) })));
  // Apply persists owner + cursor (plan-gated); dryRun is handled inside
  // the service and persists nothing, but stays behind the same gate for
  // a single, predictable rule.
  router.post(`${base}/assignment-rules/apply`, requireActiveUser, canWrite, planOk, wrap('Could not apply assignment rules',
    async (req) => ({ body: await applyAssignmentRules(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));

  // --- Async import (MCA-033) ---
  // Enqueue stages rows + puts a lead_import job on the durable queue;
  // the cron drain processes it. Synchronous /leads/batch-import is
  // unchanged. Contact cap is checked in the service (whole file).
  router.post(`${base}/imports`, requireActiveUser, canWrite, planOk, wrap('Could not enqueue import',
    async (req) => {
      const result = await enqueueLeadImport(orgOf(req), actorOf(req), ctxOf(req), req.body || {});
      return { status: result.duplicate ? 200 : 202, body: result };
    }));
  router.get(`${base}/imports`, requireActiveUser, canRead, wrap('Could not load imports',
    async (req) => ({
      body: await listLeadImports(orgOf(req), req.query.limit ? Number(req.query.limit) : 50),
    })));
  router.get(`${base}/imports/:id`, requireActiveUser, canRead, wrap('Could not load import',
    async (req) => ({
      body: await getLeadImport(orgOf(req), Number(req.params.id), {
        errorsOnly: boolQuery(req.query.errorsOnly),
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        offset: req.query.offset ? Number(req.query.offset) : undefined,
      }),
    })));
  router.post(`${base}/imports/:id/cancel`, requireActiveUser, canWrite, planOk, wrap('Could not cancel import',
    async (req) => ({ body: await cancelLeadImport(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)) })));
  router.post(`${base}/imports/:id/retry`, requireActiveUser, canWrite, planOk, wrap('Could not retry import',
    async (req) => ({ status: 202, body: await retryLeadImport(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)) })));

  // --- Verification + enrichment (MCA-033) ---
  router.get(`${base}/leads/:leadId/verification`, requireActiveUser, canRead, wrap('Could not load verification',
    async (req) => ({ body: await getLeadVerification(orgOf(req), actorOf(req), req.params.leadId) })));
  router.post(`${base}/leads/:leadId/verification/run`, requireActiveUser, canWrite, planOk, wrap('Could not run verification',
    async (req) => ({ body: await runLeadVerification(orgOf(req), actorOf(req), ctxOf(req), req.params.leadId) })));
  router.post(`${base}/leads/:leadId/enrichment/run`, requireActiveUser, canWrite, planOk, wrap('Could not run enrichment',
    async (req) => ({ body: await runLeadEnrichment(orgOf(req), actorOf(req), ctxOf(req), req.params.leadId) })));

  // --- Duplicate candidates + merge (MCA-034, manual confirm only) ---
  router.get(`${base}/duplicates/candidates`, requireActiveUser, canManage, wrap('Could not load duplicate candidates',
    async (req) => ({
      body: await listDuplicateCandidates(orgOf(req), actorOf(req), {
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      }),
    })));
  router.post(`${base}/duplicates/preview`, requireActiveUser, canManage, wrap('Could not preview merge',
    async (req) => ({ body: await previewDuplicateMerge(orgOf(req), actorOf(req), req.body || {}) })));
  router.post(`${base}/duplicates/dismiss`, requireActiveUser, canManage, planOk, wrap('Could not dismiss duplicate pair',
    async (req) => ({ body: await dismissDuplicateCandidate(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));
  router.post(`${base}/duplicates/merge`, requireActiveUser, canManage, planOk, wrap('Could not merge duplicates',
    async (req) => ({ body: await mergeDuplicateLeads(orgOf(req), actorOf(req), ctxOf(req), req.body || {}) })));
  router.get(`${base}/duplicates/merges`, requireActiveUser, canManage, wrap('Could not load merge history',
    async (req) => ({
      body: await listDuplicateMerges(orgOf(req), req.query.limit ? Number(req.query.limit) : 50),
    })));
  router.post(`${base}/duplicates/merges/:id/undo`, requireActiveUser, canManage, planOk, wrap('Could not undo merge',
    async (req) => ({
      body: await undoDuplicateMerge(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}),
    })));

  return router;
}
