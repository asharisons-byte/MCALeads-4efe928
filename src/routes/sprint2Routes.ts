/**
 * Sprint 2 API routes (MCA-010/014/017/018/019/020):
 * durable job queue + campaign control, cron worker drain, sender
 * registry, audit log read, webhook DLQ replay.
 * All tenant routes are org-scoped via requireActiveUser; the cron drain
 * requires CRON_SECRET and runs under service RLS context, with every job
 * handler re-checking consent/compliance/sender gates at send time.
 */
import express, { Response } from 'express';
import crypto from 'node:crypto';
import { requireActiveUser, requirePermission, AuthRequest } from '../middleware/auth.js';
import { runWithServiceContext } from '../db/rls.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import {
  drainJobQueue,
  UnknownOutcomeError,
  type JobType,
  type OutboundJob,
} from '../server/jobQueue.js';
import {
  getAuditStore,
  listSenderIdentities,
} from '../db/sprint2Repository.js';
import { createSender, SenderSetupError } from '../server/senderSetupService.js';
import { auditActorFromRequest, recordAudit } from '../server/auditLog.js';
import { requirePlan } from '../server/planGate.js';
import { PLAN_FEATURES } from '../server/planCatalogue.js';
import { db, isDbConfigured } from '../db/index.js';
import { finalizeDbSmsSendAttempt } from '../db/repository.js';
import { lookupTelnyxMessageStatus } from '../services/telnyxSmsSender.js';
import { sql } from 'drizzle-orm';
import { leadImportJobHandler } from '../server/leadImportService.js';
import { emailJobHandler } from '../server/emailSendingService.js';
import { powerDialerJobHandler } from '../server/powerDialerService.js';
import { agentRunJobHandler } from '../server/agentRuntimeService.js';
import { sequenceStepJobHandler } from '../server/sequenceInboxService.js';
import { workflowRunJobHandler } from '../server/workflowService.js';
import { webhookDeliveryJobHandler } from '../server/publicApiService.js';
import { connectorSyncJobHandler } from '../server/connectorService.js';

export interface Sprint2RouteDeps {
  /** Execute one SMS dispatch with a synthetic request; returns status+body. */
  dispatchSmsJob: (job: OutboundJob) => Promise<{ httpStatus: number; body: any }>;
  /** Execute one AI-call job; returns status+body. */
  dispatchAiCallJob?: (job: OutboundJob) => Promise<{ httpStatus: number; body: any }>;
  /** Execute one email job; returns status+body. */
  dispatchEmailJob?: (job: OutboundJob) => Promise<{ httpStatus: number; body: any }>;
}

function verifyCron(req: express.Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = String(req.headers.authorization || '');
  const provided = header.startsWith('Bearer ') ? header.slice(7) : String(req.headers['x-cron-secret'] || '');
  if (!provided || provided.length !== secret.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}

export function createSprint2Router(deps: Sprint2RouteDeps) {
  const router = express.Router();
  const store = () => getJobStore();

  // ---- Durable queue (MCA-018) ----
  // MCA-027 plan gate: the durable automation queue is a paid feature
  // (Pro+ in the default catalogue; trial includes it as a taste).
  // Grandfathered legacy orgs always pass; denials are audited.
  router.post('/jobs', requireActiveUser, requirePlan({ feature: PLAN_FEATURES.AUTOMATION_QUEUE }), async (req: AuthRequest, res: Response) => {
    const dbUser = req.dbUser!;
    const body = req.body || {};
    const jobType = String(body.jobType || '') as JobType;
    if (!['sms', 'ai_call', 'email'].includes(jobType)) {
      return res.status(400).json({ error: 'jobType must be sms|ai_call|email', code: 'JOB_BAD_TYPE' });
    }
    const idempotencyKey = String(body.idempotencyKey || '').trim();
    if (!idempotencyKey) {
      return res.status(400).json({ error: 'idempotencyKey is required', code: 'MISSING_IDEMPOTENCY_KEY' });
    }
    if (!body.payload || typeof body.payload !== 'object') {
      return res.status(400).json({ error: 'payload object is required', code: 'JOB_BAD_PAYLOAD' });
    }
    const { job, duplicate } = await store().enqueue({
      organizationId: dbUser.organizationId,
      jobType,
      idempotencyKey,
      payload: { ...body.payload, _actor: { id: dbUser.id, email: dbUser.email, role: dbUser.role, organizationId: dbUser.organizationId } },
      campaignId: body.campaignId ? String(body.campaignId) : null,
      leadId: body.leadId != null ? Number(body.leadId) : null,
      maxAttempts: body.maxAttempts != null ? Number(body.maxAttempts) : undefined,
      priority: body.priority != null ? Number(body.priority) : undefined,
      runAfter: body.runAfter ? new Date(body.runAfter) : undefined,
      createdByUserId: dbUser.id,
    });
    await recordAudit(getAuditStore(), {
      organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
      action: 'job.enqueue', resourceType: 'job', resourceId: String(job.id),
      newData: { jobType, campaignId: job.campaignId, duplicate },
    });
    return res.status(duplicate ? 200 : 201).json({ success: true, job, duplicate });
  });

  router.get('/jobs', requireActiveUser, async (req: AuthRequest, res: Response) => {
    const dbUser = req.dbUser!;
    const result = await store().listJobs(dbUser.organizationId, {
      campaignId: req.query.campaignId ? String(req.query.campaignId) : undefined,
      status: req.query.status ? (String(req.query.status) as any) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      offset: req.query.offset ? Number(req.query.offset) : undefined,
    });
    return res.json({ success: true, ...result });
  });

  router.get('/jobs/campaigns/:campaignId/progress', requireActiveUser, async (req: AuthRequest, res: Response) => {
    const dbUser = req.dbUser!;
    const progress = await store().campaignProgress(dbUser.organizationId, String(req.params.campaignId));
    return res.json({ success: true, campaignId: req.params.campaignId, progress });
  });

  for (const [action, status] of [['pause', 'PAUSED'], ['resume', 'PENDING'], ['cancel', 'CANCELLED']] as const) {
    router.post(`/jobs/campaigns/:campaignId/${action}`, requireActiveUser, async (req: AuthRequest, res: Response) => {
      const dbUser = req.dbUser!;
      const changed = await store().setCampaignStatus(dbUser.organizationId, String(req.params.campaignId), status);
      await recordAudit(getAuditStore(), {
        organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
        action: `campaign.${action}`, resourceType: 'campaign',
        resourceId: String(req.params.campaignId), newData: { changed },
      });
      return res.json({ success: true, changed });
    });
  }

  router.post('/jobs/:id/cancel', requireActiveUser, async (req: AuthRequest, res: Response) => {
    const dbUser = req.dbUser!;
    const ok = await store().cancelJob(dbUser.organizationId, Number(req.params.id));
    return res.status(ok ? 200 : 409).json({ success: ok });
  });

  router.post('/jobs/:id/replay', requireActiveUser, async (req: AuthRequest, res: Response) => {
    const dbUser = req.dbUser!;
    const ok = await store().replayDeadLetter(dbUser.organizationId, Number(req.params.id), new Date());
    if (ok) {
      await recordAudit(getAuditStore(), {
        organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
        action: 'job.replay', resourceType: 'job', resourceId: String(req.params.id),
      });
    }
    return res.status(ok ? 200 : 409).json({ success: ok });
  });

  // UNKNOWN resolution after provider status lookup (MCA-019). Operator or
  // reconciliation job supplies the verified provider outcome; the queue
  // never guesses.
  router.post('/jobs/:id/resolve-unknown', requireActiveUser, async (req: AuthRequest, res: Response) => {
    const dbUser = req.dbUser!;
    const outcome = String((req.body || {}).outcome || '');
    if (!['succeeded', 'failed'].includes(outcome)) {
      return res.status(400).json({ error: 'outcome must be succeeded|failed', code: 'JOB_BAD_OUTCOME' });
    }
    const job = await store().getJob(dbUser.organizationId, Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const resolved = await store().resolveUnknown(job.id, outcome as any, new Date());
    await recordAudit(getAuditStore(), {
      organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
      action: 'job.resolve_unknown', resourceType: 'job', resourceId: String(job.id),
      newData: { outcome, providerRef: job.providerRef },
    });
    return res.json({ success: true, job: resolved });
  });

  // ---- Cron worker drain (browser-independent) ----
  const drain = async (req: express.Request, res: Response) => {
    if (!verifyCron(req)) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or missing cron secret' });
    }
    const maxJobs = Math.min(Number((req.body || {}).maxJobs || req.query.maxJobs || 25), 200);
    const handlerFor = (fn?: Sprint2RouteDeps['dispatchSmsJob']) =>
      fn
        ? async (job: OutboundJob) => {
            const { httpStatus, body } = await fn(job);
            if (body?.status === 'UNKNOWN' || httpStatus === 504) {
              throw new UnknownOutcomeError(body?.error || 'Provider outcome unknown', body?.provider_message_id || null);
            }
            if (httpStatus >= 400) {
              // Gate blocks (403/409) are terminal for this job: do not
              // burn retries re-asking a compliance question.
              const err: any = new Error(body?.error || `Dispatch failed HTTP ${httpStatus}`);
              err.terminal = httpStatus === 403 || httpStatus === 409 || httpStatus === 400;
              throw err;
            }
            return { result: body, providerRef: body?.provider_message_id || body?.providerCallId || null };
          }
        : undefined;
    const stats = await runWithServiceContext(() =>
      drainJobQueue(store(), {
        sms: handlerFor(deps.dispatchSmsJob),
        ai_call: handlerFor(deps.dispatchAiCallJob),
        // MCA-046: real email handler (env-configured provider,
        // domain/consent/suppression/plan gates re-checked at send
        // time). A dispatchEmailJob dep, if ever supplied, wins.
        email: handlerFor(deps.dispatchEmailJob) ?? emailJobHandler,
        // MCA-033: async lead import runs on the same durable queue.
        lead_import: leadImportJobHandler,
        // MCA-038: power dialer items re-check every gate at dial time.
        power_dialer: powerDialerJobHandler,
        // MCA-043: server agent runs; external tools park awaiting
        // a recorded human approval, never execute directly.
        agent_run: agentRunJobHandler,
        // MCA-047/048: sequence steps + workflow runs re-check exit
        // conditions, consent/compliance and approval modes at
        // execution; external actions queue on the gated queues.
        sequence_step: sequenceStepJobHandler,
        workflow_run: workflowRunJobHandler,
        // MCA-049/050: signed webhook deliveries (UNKNOWN-parked on
        // timeout) + calendar/CRM connector syncs (honest
        // not_configured outcomes recorded, never faked).
        webhook_delivery: webhookDeliveryJobHandler,
        connector_sync: connectorSyncJobHandler,
      }, { workerId: `cron-${process.pid}`, maxJobs })
    );
    return res.json({ success: true, ...stats, ranAt: new Date().toISOString() });
  };
  router.post('/cron/drain-jobs', drain);
  router.get('/cron/drain-jobs', drain);

  // ---- UNKNOWN SMS reconciliation (MCA-019) ----
  // Provider status lookup before any resend decision. Attempts without a
  // provider message id cannot be looked up and stay UNKNOWN (operator
  // resolution only) — never blindly resent.
  const reconcileUnknown = async (req: express.Request, res: Response) => {
    if (!verifyCron(req)) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or missing cron secret' });
    }
    if (!isDbConfigured || !db) {
      return res.json({ success: true, checked: 0, resolvedSent: 0, resolvedFailed: 0, stillUnknown: 0, note: 'no DB configured' });
    }
    const apiKey = process.env.TELNYX_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ error: 'TELNYX_API_KEY not configured', code: 'MISSING_TELNYX_API_KEY' });
    }
    const rowsRes: any = await runWithServiceContext(() => db.execute(sql`
      SELECT id, external_message_id FROM sms_send_attempts
      WHERE status = 'UNKNOWN' AND external_message_id IS NOT NULL
      ORDER BY created_at ASC LIMIT 100`));
    const rows = rowsRes.rows || rowsRes;
    let resolvedSent = 0, resolvedFailed = 0, stillUnknown = 0;
    for (const row of rows) {
      const lookup = await lookupTelnyxMessageStatus({
        apiKey, providerMessageId: String(row.external_message_id),
      });
      if (lookup.outcome === 'sent') {
        await runWithServiceContext(() => finalizeDbSmsSendAttempt(Number(row.id), {
          status: 'SENT', httpStatus: lookup.httpStatus,
          errorCode: null, errorMessage: `Reconciled via provider lookup: ${lookup.providerStatus}`,
        }));
        resolvedSent += 1;
      } else if (lookup.outcome === 'failed') {
        await runWithServiceContext(() => finalizeDbSmsSendAttempt(Number(row.id), {
          status: 'FAILED', httpStatus: lookup.httpStatus,
          errorCode: 'PROVIDER_FAILED',
          errorMessage: `Reconciled via provider lookup: ${lookup.providerStatus}`,
        }));
        resolvedFailed += 1;
      } else {
        stillUnknown += 1;
      }
    }
    return res.json({
      success: true, checked: rows.length, resolvedSent, resolvedFailed, stillUnknown,
      ranAt: new Date().toISOString(),
    });
  };
  router.post('/cron/reconcile-unknown-sms', reconcileUnknown);
  router.get('/cron/reconcile-unknown-sms', reconcileUnknown);

  // ---- Sender registry (MCA-014) ----
  router.get('/sender-identities', requireActiveUser, async (req: AuthRequest, res: Response) => {
    const dbUser = req.dbUser!;
    const senders = await listSenderIdentities(dbUser.organizationId);
    return res.json({ success: true, senders });
  });

  // Legacy alias of POST /api/senders (MCA-030): same admin-only,
  // attested registration — a sender can no longer be created directly
  // as 'verified' through this route either.
  router.post(
    '/sender-identities',
    requireActiveUser,
    requirePermission('sender.manage'),
    async (req: AuthRequest, res: Response) => {
      const dbUser = req.dbUser!;
      try {
        const saved = await createSender({
          organizationId: dbUser.organizationId,
          actor: { userId: dbUser.id, email: dbUser.email, role: dbUser.canonicalRole },
          input: req.body || {},
          auditCtx: { ip: req.ip || null, userAgent: req.headers['user-agent'] || null },
        });
        return res.status(201).json({ success: true, sender: saved });
      } catch (err: any) {
        if (err instanceof SenderSetupError || (err?.code && err?.httpStatus)) {
          return res.status(err.httpStatus).json({ error: err.message, code: err.code });
        }
        console.error('[sender-identities]', err?.message || err);
        return res.status(500).json({ error: 'Could not register sender', code: 'SENDER_SETUP_FAILED' });
      }
    }
  );

  // ---- Webhook DLQ replay (MCA-020) ----
  router.post('/webhooks/:id/replay', requireActiveUser, async (req: AuthRequest, res: Response) => {
    const dbUser = req.dbUser!;
    if (!isDbConfigured || !db) {
      return res.status(503).json({ error: 'Database not configured', code: 'DB_NOT_CONFIGURED' });
    }
    const updated: any = await db.execute(sql`
      UPDATE webhook_events SET processing_status = 'RECEIVED', attempts = 0,
        next_retry_at = now(), last_error = NULL
      WHERE id = ${Number(req.params.id)}
        AND (organization_id = ${dbUser.organizationId} OR organization_id IS NULL)
        AND processing_status IN ('FAILED', 'DEAD_LETTER')
      RETURNING id`);
    const rows = updated.rows || updated;
    if (!rows[0]) return res.status(409).json({ success: false, error: 'Webhook event not replayable' });
    await recordAudit(getAuditStore(), {
      organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
      action: 'webhook.replay', resourceType: 'webhook_event', resourceId: String(req.params.id),
    });
    return res.json({ success: true, id: Number(rows[0].id), status: 'RECEIVED' });
  });

  return router;
}
