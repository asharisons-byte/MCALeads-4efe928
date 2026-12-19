/**
 * Sprint 6 batch B routes (MCA-049 public API + OAuth + webhooks,
 * MCA-050 calendar/CRM connectors).
 *
 * Mounted under /api:
 * - Management (Firebase auth + integrations.manage + plan api_access
 *   on mutations): /api/integrations/api/* (keys, OAuth clients,
 *   webhook subscriptions/deliveries) and /api/integrations/connectors/*
 *   (connector configs, sync logs, calendar events, CSV, Google list).
 * - Public API (API key / OAuth credential, scope + per-credential
 *   rate limit + plan api_access): /api/v1/leads|segments|campaigns|
 *   conversations, POST /api/v1/oauth/token, GET /api/v1/openapi.json.
 * - Inbound generic-CRM webhook: POST
 *   /api/integrations/connectors/generic-crm/inbound/:organizationId
 *   (HMAC signature verified, fail closed; org id in path is only a
 *   routing hint — the signature is the authentication).
 *
 * Cross-org ids answer 404 everywhere. Secrets are returned exactly
 * once at creation and never again.
 */
import express, { NextFunction, Request, Response } from 'express';
import {
  requireActiveUser,
  requirePermission,
  type AuthRequest,
} from '../middleware/auth.js';
import { runWithOrganizationContext } from '../db/rls.js';
import { requirePlan } from '../server/planGate.js';
import { PLAN_FEATURES } from '../server/planCatalogue.js';
import type { LeadManagementCtx } from '../server/leadManagementService.js';
import {
  createSegment,
  deleteSegment,
  evaluateSegment,
  listSegments,
  updateSegment,
} from '../server/leadManagementService.js';
import {
  cancelCampaign,
  createCampaign,
  getCampaignView,
  launchCampaign,
  listCampaignsView,
  pauseCampaign,
  resumeCampaign,
} from '../server/campaignService.js';
import {
  assignInboxConversation,
  inboxListView,
  inboxThreadView,
  markInboxConversationRead,
  replyInInbox,
} from '../server/sequenceInboxService.js';
import {
  PublicApiError,
  apiActorAsLeadActor,
  apiCreateLead,
  apiGetLead,
  apiIntegrationsOverview,
  apiListLeads,
  apiUpdateLead,
  assertApiPlan,
  auditApiMutation,
  authenticateApiCredential,
  checkApiRateLimit,
  createApiKey,
  createOAuthClient,
  createWebhookSubscription,
  emitWebhookEvent,
  oauthTokenExchange,
  redeliverWebhookDelivery,
  requireApiScope,
  revokeApiKey,
  revokeOAuthClient,
  updateWebhookSubscriptionRecord,
  type ApiActor,
  type ApiScope,
  type ManagementActor,
} from '../server/publicApiService.js';
import {
  connectorsOverview,
  createCalendarEventRecord,
  enqueueLeadCrmSync,
  exportLeadsCsv,
  handleInboundCrmWebhook,
  importLeadsCsv,
  listGoogleCalendarEvents,
  resyncCalendarEvent,
  upsertConnectorConfig,
} from '../server/connectorService.js';
import { buildOpenApiSpec } from '../server/publicApiOpenApi.js';

const canManage = requirePermission('integrations.manage');
const planApi = requirePlan({ feature: PLAN_FEATURES.API_ACCESS });

function managementActor(req: AuthRequest): ManagementActor {
  const dbUser = req.dbUser!;
  return { userId: dbUser.id, email: dbUser.email, role: dbUser.canonicalRole };
}
const ctxOf = (req: Request): LeadManagementCtx => ({
  ip: req.ip || null,
  userAgent: req.headers['user-agent'] || null,
});
const orgOf = (req: AuthRequest) => req.dbUser!.organizationId;

function sendError(res: Response, err: any, fallback: string) {
  if (err?.code && err?.httpStatus) {
    if (err.code === 'RATE_LIMITED' && err.details?.retryAfterSeconds) {
      res.setHeader('Retry-After', String(err.details.retryAfterSeconds));
    }
    return res.status(err.httpStatus).json({
      success: false, error: err.message, code: err.code, ...(err.details || {}),
    });
  }
  console.error('[public-api]', fallback, err?.message || err);
  return res.status(500).json({ success: false, error: fallback, code: 'PUBLIC_API_FAILED' });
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

// ---------------------------------------------------------------------------
// Public API credential middleware
// ---------------------------------------------------------------------------

interface ApiRequest extends Request {
  apiActor?: ApiActor;
}

const requireApiCredential = (scope: ApiScope) =>
  async (req: ApiRequest, res: Response, next: NextFunction) => {
    try {
      const actor = await authenticateApiCredential({
        apiKeyHeader: req.headers['x-api-key'] as string | undefined,
        authorizationHeader: req.headers.authorization,
        ip: req.ip || null,
      });
      requireApiScope(actor, scope);
      const rate = checkApiRateLimit(actor);
      res.setHeader('X-RateLimit-Limit', String(rate.limit));
      res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
      // Plan check reads org/subscription rows: run it in the
      // resolved org RLS context (auth itself ran in service
      // context; no ambient context would fail closed under RLS).
      await runWithOrganizationContext(actor.organizationId, () =>
        assertApiPlan(actor.organizationId, actor, ctxOf(req))
      );
      req.apiActor = actor;
      // Tenant RLS context for every query this request makes.
      return runWithOrganizationContext(actor.organizationId, () => next());
    } catch (err: any) {
      return sendError(res, err, 'API authentication failed');
    }
  };

type ApiHandler = (req: ApiRequest, actor: ApiActor) => Promise<{ status?: number; body: any }>;
const apiWrap = (fallback: string, handler: ApiHandler) =>
  async (req: ApiRequest, res: Response) => {
    try {
      const { status, body } = await handler(req, req.apiActor!);
      return res.status(status ?? 200).json({ success: true, ...body });
    } catch (err: any) {
      return sendError(res, err, fallback);
    }
  };

export function createPublicApiRouter() {
  const router = express.Router();

  // =======================================================================
  // Management: API keys / OAuth clients / webhook subscriptions
  // =======================================================================
  router.get('/integrations/api/overview', requireActiveUser, canManage,
    wrap('Could not load API integrations', async (req) => ({
      body: await apiIntegrationsOverview(orgOf(req)),
    })));
  router.post('/integrations/api/keys', requireActiveUser, canManage, planApi,
    wrap('Could not create API key', async (req) => ({
      status: 201,
      body: await createApiKey(orgOf(req), managementActor(req), ctxOf(req), req.body || {}),
    })));
  router.post('/integrations/api/keys/:id/revoke', requireActiveUser, canManage, planApi,
    wrap('Could not revoke API key', async (req) => ({
      body: await revokeApiKey(orgOf(req), managementActor(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/integrations/api/oauth-clients', requireActiveUser, canManage, planApi,
    wrap('Could not create OAuth client', async (req) => ({
      status: 201,
      body: await createOAuthClient(orgOf(req), managementActor(req), ctxOf(req), req.body || {}),
    })));
  router.post('/integrations/api/oauth-clients/:id/revoke', requireActiveUser, canManage, planApi,
    wrap('Could not revoke OAuth client', async (req) => ({
      body: await revokeOAuthClient(orgOf(req), managementActor(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/integrations/api/webhooks', requireActiveUser, canManage, planApi,
    wrap('Could not create webhook subscription', async (req) => ({
      status: 201,
      body: await createWebhookSubscription(orgOf(req), managementActor(req), ctxOf(req), req.body || {}),
    })));
  router.patch('/integrations/api/webhooks/:id', requireActiveUser, canManage, planApi,
    wrap('Could not update webhook subscription', async (req) => ({
      body: await updateWebhookSubscriptionRecord(
        orgOf(req), managementActor(req), ctxOf(req), Number(req.params.id), req.body || {}),
    })));
  router.post('/integrations/api/webhook-deliveries/:id/redeliver',
    requireActiveUser, canManage, planApi,
    wrap('Could not redeliver webhook', async (req) => ({
      body: await redeliverWebhookDelivery(
        orgOf(req), managementActor(req), ctxOf(req), Number(req.params.id)),
    })));

  // =======================================================================
  // Management: connectors (MCA-050)
  // =======================================================================
  router.get('/integrations/connectors/overview', requireActiveUser, canManage,
    wrap('Could not load connectors', async (req) => ({
      body: await connectorsOverview(orgOf(req)),
    })));
  router.put('/integrations/connectors/:connectorType', requireActiveUser, canManage, planApi,
    wrap('Could not save connector', async (req) => ({
      body: await upsertConnectorConfig(
        orgOf(req), managementActor(req), ctxOf(req),
        String(req.params.connectorType), req.body || {}),
    })));
  router.get('/integrations/connectors/google-calendar/events',
    requireActiveUser, canManage,
    wrap('Could not list Google Calendar events', async (req) => ({
      body: await listGoogleCalendarEvents(orgOf(req), {
        timeMin: req.query.timeMin ? String(req.query.timeMin) : undefined,
        timeMax: req.query.timeMax ? String(req.query.timeMax) : undefined,
      }),
    })));
  router.post('/integrations/connectors/calendar-events',
    requireActiveUser, canManage, planApi,
    wrap('Could not create calendar event', async (req) => {
      const body = req.body || {};
      const title = String(body.title || '').trim();
      if (!title) throw new PublicApiError('PUBLIC_API_BAD_REQUEST', 400, 'title is required');
      const startsAt = body.startsAt ? new Date(body.startsAt) : undefined;
      if (startsAt && Number.isNaN(startsAt.getTime())) {
        throw new PublicApiError('PUBLIC_API_BAD_REQUEST', 400, 'startsAt must be a valid date/time');
      }
      const { event, duplicate, jobId } = await createCalendarEventRecord({
        organizationId: orgOf(req),
        leadId: body.leadId != null ? Number(body.leadId) : null,
        sourceType: 'manual',
        sourceId: String(body.sourceId || `manual-${Date.now()}`),
        title,
        description: body.description ? String(body.description) : null,
        startsAt,
        durationMinutes: body.durationMinutes != null ? Number(body.durationMinutes) : undefined,
        timezone: body.timezone ? String(body.timezone) : null,
        attendees: Array.isArray(body.attendees) ? body.attendees : [],
      });
      return { status: duplicate ? 200 : 201, body: { event, duplicate, jobId } };
    }));
  router.post('/integrations/connectors/calendar-events/:id/resync',
    requireActiveUser, canManage, planApi,
    wrap('Could not re-sync calendar event', async (req) => ({
      body: await resyncCalendarEvent(orgOf(req), Number(req.params.id)),
    })));
  router.post('/integrations/connectors/generic-crm/sync-lead',
    requireActiveUser, canManage, planApi,
    wrap('Could not queue CRM sync', async (req) => {
      const leadId = Number((req.body || {}).leadId);
      if (!Number.isInteger(leadId) || leadId <= 0) {
        throw new PublicApiError('PUBLIC_API_BAD_REQUEST', 400, 'leadId is required');
      }
      return { body: await enqueueLeadCrmSync(orgOf(req), leadId) };
    }));
  router.get('/integrations/connectors/generic-crm/export.csv',
    requireActiveUser, canManage,
    async (req: AuthRequest, res: Response) => {
      try {
        const { csv } = await exportLeadsCsv(
          orgOf(req), managementActor(req), ctxOf(req),
          { limit: req.query.limit ? Number(req.query.limit) : undefined }
        );
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="mca-leads-export.csv"');
        return res.status(200).send(csv);
      } catch (err: any) {
        return sendError(res, err, 'Could not export leads CSV');
      }
    });
  router.post('/integrations/connectors/generic-crm/import',
    requireActiveUser, canManage, planApi,
    wrap('Could not import leads CSV', async (req) => ({
      body: await importLeadsCsv(orgOf(req), managementActor(req), ctxOf(req), req.body || {}),
    })));

  // Inbound generic-CRM webhook (signature-authenticated, fail closed).
  router.post('/integrations/connectors/generic-crm/inbound/:organizationId',
    async (req: Request, res: Response) => {
      try {
        const organizationId = Number(req.params.organizationId);
        if (!Number.isInteger(organizationId) || organizationId <= 0) {
          return res.status(400).json({ success: false, error: 'Invalid organisation id', code: 'PUBLIC_API_BAD_REQUEST' });
        }
        const result = await runWithOrganizationContext(organizationId, () =>
          handleInboundCrmWebhook({
            organizationId,
            rawBody: (req as any).rawBody ?? JSON.stringify(req.body || {}),
            signatureHeader: req.headers['x-mca-signature'] as string | undefined,
            timestampHeader: req.headers['x-mca-timestamp'] as string | undefined,
          })
        );
        return res.status(200).json({ success: true, ...result });
      } catch (err: any) {
        return sendError(res, err, 'Inbound CRM webhook failed');
      }
    });

  // =======================================================================
  // Public API v1
  // =======================================================================
  router.get('/v1/openapi.json', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).json(buildOpenApiSpec());
  });

  router.post('/v1/oauth/token', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      let basicAuth: { clientId: string; clientSecret: string } | null = null;
      const auth = String(req.headers.authorization || '');
      if (auth.startsWith('Basic ')) {
        const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
        const sep = decoded.indexOf(':');
        if (sep > 0) {
          basicAuth = {
            clientId: decodeURIComponent(decoded.slice(0, sep)),
            clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
          };
        }
      }
      const token = await oauthTokenExchange({
        grantType: body.grant_type ?? body.grantType,
        clientId: body.client_id ?? body.clientId,
        clientSecret: body.client_secret ?? body.clientSecret,
        scope: body.scope,
        basicAuth,
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(token);
    } catch (err: any) {
      return sendError(res, err, 'OAuth token exchange failed');
    }
  });

  // Leads
  router.get('/v1/leads', requireApiCredential('leads:read'),
    apiWrap('Could not list leads', async (req, actor) => ({
      body: await apiListLeads(actor.organizationId, {
        search: req.query.search ? String(req.query.search) : undefined,
        status: req.query.status ? String(req.query.status) : undefined,
        city: req.query.city ? String(req.query.city) : undefined,
        niche: req.query.niche ? String(req.query.niche) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        offset: req.query.offset ? Number(req.query.offset) : undefined,
      }),
    })));
  router.post('/v1/leads', requireApiCredential('leads:write'),
    apiWrap('Could not create lead', async (req, actor) => ({
      status: 201,
      body: await apiCreateLead(actor, ctxOf(req), req.body || {}),
    })));
  router.get('/v1/leads/:id', requireApiCredential('leads:read'),
    apiWrap('Could not load lead', async (req, actor) => ({
      body: await apiGetLead(actor.organizationId, String(req.params.id)),
    })));
  router.patch('/v1/leads/:id', requireApiCredential('leads:write'),
    apiWrap('Could not update lead', async (req, actor) => ({
      body: await apiUpdateLead(actor, ctxOf(req), String(req.params.id), req.body || {}),
    })));

  // Segments (existing lead-management service, org-scoped)
  router.get('/v1/segments', requireApiCredential('segments:read'),
    apiWrap('Could not list segments', async (_req, actor) => ({
      body: await listSegments(actor.organizationId, apiActorAsLeadActor(actor)),
    })));
  router.post('/v1/segments', requireApiCredential('segments:write'),
    apiWrap('Could not create segment', async (req, actor) => {
      const result = await createSegment(
        actor.organizationId, apiActorAsLeadActor(actor), ctxOf(req), req.body || {});
      await auditApiMutation(actor, ctxOf(req), 'api.segment.create', 'lead_segment',
        String((result as any).segment?.id ?? ''));
      const webhooks = await emitWebhookEvent({
        organizationId: actor.organizationId, eventType: 'segment.created',
        data: { segment: (result as any).segment },
        idempotencySuffix: `segment-${(result as any).segment?.id}`,
      });
      return { status: 201, body: { ...result, webhooksQueued: webhooks.queued } };
    }));
  router.patch('/v1/segments/:id', requireApiCredential('segments:write'),
    apiWrap('Could not update segment', async (req, actor) => {
      const result = await updateSegment(
        actor.organizationId, apiActorAsLeadActor(actor), ctxOf(req),
        Number(req.params.id), req.body || {});
      await auditApiMutation(actor, ctxOf(req), 'api.segment.update', 'lead_segment',
        String(req.params.id));
      return { body: result };
    }));
  router.delete('/v1/segments/:id', requireApiCredential('segments:write'),
    apiWrap('Could not archive segment', async (req, actor) => {
      const result = await deleteSegment(
        actor.organizationId, apiActorAsLeadActor(actor), ctxOf(req),
        Number(req.params.id), false);
      await auditApiMutation(actor, ctxOf(req), 'api.segment.archive', 'lead_segment',
        String(req.params.id));
      return { body: result };
    }));
  router.get('/v1/segments/:id/evaluate', requireApiCredential('segments:read'),
    apiWrap('Could not evaluate segment', async (req, actor) => ({
      body: await evaluateSegment(actor.organizationId, apiActorAsLeadActor(actor), {
        segmentId: Number(req.params.id),
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        offset: req.query.offset ? Number(req.query.offset) : undefined,
      }),
    })));

  // Campaigns (creation = draft; launch re-checks every gate)
  router.get('/v1/campaigns', requireApiCredential('campaigns:read'),
    apiWrap('Could not list campaigns', async (_req, actor) => ({
      body: await listCampaignsView(actor.organizationId),
    })));
  router.post('/v1/campaigns', requireApiCredential('campaigns:write'),
    apiWrap('Could not create campaign', async (req, actor) => {
      const result: any = await createCampaign(
        actor.organizationId, apiActorAsLeadActor(actor), ctxOf(req), req.body || {});
      await auditApiMutation(actor, ctxOf(req), 'api.campaign.create', 'campaign',
        String(result.campaign?.id ?? ''), { status: result.campaign?.status });
      const webhooks = result.campaign?.id
        ? await emitWebhookEvent({
            organizationId: actor.organizationId, eventType: 'campaign.created',
            data: { campaign: result.campaign },
            idempotencySuffix: `campaign-${result.campaign.id}`,
          })
        : { queued: 0 };
      return {
        status: result.duplicate ? 200 : 201,
        body: {
          ...result,
          webhooksQueued: webhooks.queued,
          note: 'Campaign created as a draft; nothing was sent. Launch via POST /api/v1/campaigns/{id}/launch (consent/compliance/plan gates apply per recipient).',
        },
      };
    }));
  router.get('/v1/campaigns/:id', requireApiCredential('campaigns:read'),
    apiWrap('Could not load campaign', async (req, actor) => ({
      body: await getCampaignView(actor.organizationId, Number(req.params.id)),
    })));
  router.post('/v1/campaigns/:id/launch', requireApiCredential('campaigns:write'),
    apiWrap('Could not launch campaign', async (req, actor) => {
      const result: any = await launchCampaign(
        actor.organizationId, apiActorAsLeadActor(actor), ctxOf(req), Number(req.params.id));
      await auditApiMutation(actor, ctxOf(req), 'api.campaign.launch', 'campaign',
        String(req.params.id), { queued: result.queued, blockedCount: result.blockedCount });
      const webhooks = await emitWebhookEvent({
        organizationId: actor.organizationId, eventType: 'campaign.launched',
        data: {
          campaign: result.campaign, queued: result.queued,
          blockedCount: result.blockedCount, blockedReasons: result.blockedReasons,
        },
      });
      return { body: { ...result, webhooksQueued: webhooks.queued } };
    }));
  for (const [action, fn] of [
    ['pause', pauseCampaign], ['resume', resumeCampaign], ['cancel', cancelCampaign],
  ] as const) {
    router.post(`/v1/campaigns/:id/${action}`, requireApiCredential('campaigns:write'),
      apiWrap(`Could not ${action} campaign`, async (req, actor) => {
        const result = await fn(
          actor.organizationId, apiActorAsLeadActor(actor), ctxOf(req), Number(req.params.id));
        await auditApiMutation(actor, ctxOf(req), `api.campaign.${action}`, 'campaign',
          String(req.params.id));
        return { body: result };
      }));
  }

  // Conversations (unified inbox; reply goes through gated senders)
  router.get('/v1/conversations', requireApiCredential('conversations:read'),
    apiWrap('Could not list conversations', async (_req, actor) => ({
      body: await inboxListView(actor.organizationId),
    })));
  router.get('/v1/conversations/:id', requireApiCredential('conversations:read'),
    apiWrap('Could not load conversation', async (req, actor) => ({
      body: await inboxThreadView(actor.organizationId, Number(req.params.id)),
    })));
  router.patch('/v1/conversations/:id', requireApiCredential('conversations:write'),
    apiWrap('Could not update conversation', async (req, actor) => {
      const result = await assignInboxConversation(
        actor.organizationId, apiActorAsLeadActor(actor) as any, ctxOf(req),
        Number(req.params.id), req.body || {});
      await auditApiMutation(actor, ctxOf(req), 'api.conversation.update',
        'inbox_conversation', String(req.params.id));
      return { body: result };
    }));
  router.post('/v1/conversations/:id/read', requireApiCredential('conversations:write'),
    apiWrap('Could not mark conversation read', async (req, actor) => ({
      body: await markInboxConversationRead(
        actor.organizationId, apiActorAsLeadActor(actor) as any, ctxOf(req),
        Number(req.params.id)),
    })));
  router.post('/v1/conversations/:id/reply', requireApiCredential('conversations:write'),
    apiWrap('Could not queue conversation reply', async (req, actor) => {
      const result: any = await replyInInbox(
        actor.organizationId, apiActorAsLeadActor(actor) as any, ctxOf(req),
        Number(req.params.id), req.body || {});
      await auditApiMutation(actor, ctxOf(req), 'api.conversation.reply',
        'inbox_conversation', String(req.params.id),
        { channel: result.channel, jobId: result.jobId });
      const webhooks = await emitWebhookEvent({
        organizationId: actor.organizationId, eventType: 'conversation.outbound',
        data: { conversationId: Number(req.params.id), channel: result.channel, jobId: result.jobId },
      });
      return { body: { ...result, webhooksQueued: webhooks.queued } };
    }));

  return router;
}
