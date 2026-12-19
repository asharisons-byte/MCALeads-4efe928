/**
 * Sprint 4 batch C API (MCA-035 recordings / MCA-039 numbers+campaigns /
 * MCA-046 email).
 *
 * RBAC: recordings.access plays/transcribes (lead-access checked in the
 * service; cross-org ids answer 404); campaigns.manage builds/launches
 * campaigns; sender.manage assigns per-tenant numbers; email.send sends
 * email and manages consent/suppression. Mutations are plan-gated
 * (campaigns + queue execution need the automation_queue feature, email
 * needs email_outreach; grandfathered legacy orgs always pass, denials
 * audited by requirePlan). Recording playback is a read of the org's
 * own data and is not plan-gated; transcription (provider cost) is.
 *
 * Playback streams: the service fetches the recording from Telnyx on
 * demand and returns a one-time download URL to this route only; the
 * route proxy-streams the media bytes (Range forwarded) and stores
 * nothing. The URL is never sent to the client as data.
 *
 * The unsubscribe endpoint is public but signed (HMAC token): GET
 * renders a confirmation form (mail scanners prefetch links), POST
 * performs the unsubscribe (also the List-Unsubscribe one-click POST).
 */
import express, { Response } from 'express';
import { Readable } from 'node:stream';
import {
  requireActiveUser,
  requirePermission,
  AuthRequest,
} from '../middleware/auth.js';
import { requirePlan } from '../server/planGate.js';
import { PLAN_FEATURES } from '../server/planCatalogue.js';
import type {
  LeadManagementActor,
  LeadManagementCtx,
} from '../server/leadManagementService.js';
import {
  fetchRecordingMedia,
  getRecording,
  listRecordings,
  resolveRecordingPlayback,
  transcribeRecording,
} from '../server/recordingService.js';
import {
  assignNumber,
  cancelCampaign,
  createCampaign,
  getCampaignView,
  launchCampaign,
  listCampaignRecipientsView,
  listCampaignsView,
  listNumberAssignments,
  pauseCampaign,
  previewCampaign,
  removeNumberAssignment,
  resumeCampaign,
} from '../server/campaignService.js';
import {
  addSuppression,
  emailProviderStatus,
  enqueueEmail,
  getEmailConsentStatusView,
  liftSuppression,
  listAttempts,
  listSuppressions,
  processUnsubscribe,
  recordEmailConsent,
} from '../server/emailSendingService.js';

const canRecordings = requirePermission('recordings.access');
const canCampaigns = requirePermission('campaigns.manage');
const canSenders = requirePermission('sender.manage');
const canEmail = requirePermission('email.send');
const canReadLeads = requirePermission('leads.read');
const planQueue = requirePlan({ feature: PLAN_FEATURES.AUTOMATION_QUEUE });
const planEmail = requirePlan({ feature: PLAN_FEATURES.EMAIL_OUTREACH });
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
  console.error('[batch-c]', fallback, err?.message || err);
  return res.status(500).json({ success: false, error: fallback, code: 'BATCH_C_FAILED' });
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

export function createCampaignEmailRecordingRouter() {
  const router = express.Router();

  // --- MCA-035: recording metadata / on-demand playback / transcription ---
  router.get('/recordings', requireActiveUser, canRecordings, wrap('Could not load recordings',
    async (req) => ({
      body: await listRecordings(orgOf(req), actorOf(req), {
        leadId: req.query.leadId ? Number(req.query.leadId) : null,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      }),
    })));
  router.get('/recordings/:id', requireActiveUser, canRecordings, wrap('Could not load recording',
    async (req) => ({
      body: await getRecording(orgOf(req), actorOf(req), Number(req.params.id)),
    })));
  router.get(
    '/recordings/:id/playback',
    requireActiveUser,
    canRecordings,
    async (req: AuthRequest, res: Response) => {
      try {
        const format = req.query.format === 'wav' ? 'wav' : 'mp3';
        const { downloadUrl, format: usedFormat } = await resolveRecordingPlayback(
          orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), { format }
        );
        const media = await fetchRecordingMedia(
          downloadUrl,
          typeof req.headers.range === 'string' ? req.headers.range : null
        );
        if (!media.ok && media.status !== 206) {
          return res.status(502).json({
            success: false,
            error: `Telnyx media fetch failed (HTTP ${media.status}); nothing was stored`,
            code: 'RECORDING_MEDIA_FETCH_FAILED',
          });
        }
        res.status(media.status === 206 ? 206 : 200);
        res.setHeader(
          'Content-Type',
          media.headers.get('content-type') ||
            (usedFormat === 'wav' ? 'audio/wav' : 'audio/mpeg')
        );
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Accept-Ranges', 'bytes');
        const contentRange = media.headers.get('content-range');
        if (contentRange) res.setHeader('Content-Range', contentRange);
        const contentLength = media.headers.get('content-length');
        if (contentLength) res.setHeader('Content-Length', contentLength);
        if (!media.body) return res.end();
        Readable.fromWeb(media.body as any).pipe(res);
        return undefined;
      } catch (err: any) {
        return sendError(res, err, 'Could not play recording');
      }
    }
  );
  router.post('/recordings/:id/transcribe', requireActiveUser, canRecordings, planAny,
    wrap('Could not transcribe recording', async (req) => ({
      body: await transcribeRecording(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id),
        { storeTranscript: (req.body || {}).storeTranscript === true }
      ),
    })));

  // --- MCA-039: per-tenant number assignments ---
  router.get('/number-assignments', requireActiveUser, canReadLeads,
    wrap('Could not load number assignments', async (req) => ({
      body: await listNumberAssignments(orgOf(req)),
    })));
  router.post('/number-assignments', requireActiveUser, canSenders, planAny,
    wrap('Could not assign number', async (req) => ({
      status: 201,
      body: await assignNumber(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.delete('/number-assignments/:id', requireActiveUser, canSenders, planAny,
    wrap('Could not remove number assignment', async (req) => ({
      body: await removeNumberAssignment(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)
      ),
    })));

  // --- MCA-039: campaign builder ---
  router.get('/campaigns', requireActiveUser, canCampaigns,
    wrap('Could not load campaigns', async (req) => ({
      body: await listCampaignsView(orgOf(req)),
    })));
  router.post('/campaigns', requireActiveUser, canCampaigns, planQueue,
    wrap('Could not create campaign', async (req) => {
      const result = await createCampaign(orgOf(req), actorOf(req), ctxOf(req), req.body || {});
      return { status: result.duplicate ? 200 : 201, body: result };
    }));
  router.get('/campaigns/:id', requireActiveUser, canCampaigns,
    wrap('Could not load campaign', async (req) => ({
      body: await getCampaignView(orgOf(req), Number(req.params.id)),
    })));
  router.post('/campaigns/:id/preview', requireActiveUser, canCampaigns,
    wrap('Could not preview campaign', async (req) => ({
      body: await previewCampaign(orgOf(req), actorOf(req), Number(req.params.id)),
    })));
  router.post('/campaigns/:id/launch', requireActiveUser, canCampaigns, planQueue,
    wrap('Could not launch campaign', async (req) => ({
      body: await launchCampaign(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/campaigns/:id/pause', requireActiveUser, canCampaigns, planQueue,
    wrap('Could not pause campaign', async (req) => ({
      body: await pauseCampaign(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/campaigns/:id/resume', requireActiveUser, canCampaigns, planQueue,
    wrap('Could not resume campaign', async (req) => ({
      body: await resumeCampaign(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/campaigns/:id/cancel', requireActiveUser, canCampaigns, planQueue,
    wrap('Could not cancel campaign', async (req) => ({
      body: await cancelCampaign(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.get('/campaigns/:id/recipients', requireActiveUser, canCampaigns,
    wrap('Could not load campaign recipients', async (req) => ({
      body: await listCampaignRecipientsView(orgOf(req), Number(req.params.id), {
        status: req.query.status ? String(req.query.status) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        offset: req.query.offset ? Number(req.query.offset) : undefined,
      }),
    })));

  // --- MCA-046: email sending / consent / suppression ---
  router.get('/email/provider-status', requireActiveUser, canEmail,
    wrap('Could not load email provider status', async (req) => ({
      body: await emailProviderStatus(orgOf(req)),
    })));
  router.post('/email/send', requireActiveUser, canEmail, planEmail,
    wrap('Could not queue email', async (req) => {
      const body = req.body || {};
      const result = await enqueueEmail(orgOf(req), actorOf(req), ctxOf(req), {
        leadId: body.leadId != null ? Number(body.leadId) : null,
        toEmail: body.toEmail,
        fromEmail: body.fromEmail,
        fromName: body.fromName,
        subject: body.subject,
        bodyText: body.bodyText,
        bodyHtml: body.bodyHtml,
        kind: body.kind,
        idempotencyKey: body.idempotencyKey,
        runAfter: body.runAfter ? new Date(body.runAfter) : undefined,
      });
      return { status: result.duplicate ? 200 : 202, body: result };
    }));
  router.get('/email/attempts', requireActiveUser, canEmail,
    wrap('Could not load email attempts', async (req) => ({
      body: await listAttempts(orgOf(req), {
        leadId: req.query.leadId ? Number(req.query.leadId) : null,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      }),
    })));
  router.post('/email/consents', requireActiveUser, canEmail, planEmail,
    wrap('Could not record email consent', async (req) => ({
      status: 201,
      body: await recordEmailConsent(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.get('/email/consents/status', requireActiveUser, canEmail,
    wrap('Could not load email consent status', async (req) => ({
      body: await getEmailConsentStatusView(orgOf(req), String(req.query.email || '')),
    })));
  router.get('/email/suppressions', requireActiveUser, canEmail,
    wrap('Could not load email suppressions', async (req) => ({
      body: await listSuppressions(orgOf(req)),
    })));
  router.post('/email/suppressions', requireActiveUser, canEmail, planEmail,
    wrap('Could not add email suppression', async (req) => ({
      status: 201,
      body: await addSuppression(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.delete('/email/suppressions/:id', requireActiveUser, canEmail, planEmail,
    wrap('Could not lift email suppression', async (req) => ({
      body: await liftSuppression(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));

  // Public signed unsubscribe. GET = confirmation form only (scanners
  // prefetch); POST performs it (incl. List-Unsubscribe one-click).
  router.get('/email/unsubscribe', async (req: express.Request, res: Response) => {
    const params = new URLSearchParams({
      org: String(req.query.org || ''),
      email: String(req.query.email || ''),
      token: String(req.query.token || ''),
    });
    res.status(200).type('html').send(
      `<!doctype html><html><head><meta charset="utf-8"><title>Unsubscribe</title></head>` +
        `<body style="font-family:sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">` +
        `<h1>Unsubscribe</h1><p>Confirm you no longer want marketing email at ` +
        `<strong>${String(req.query.email || '').replace(/[<>&"]/g, '')}</strong>.</p>` +
        `<form method="post" action="/api/email/unsubscribe?${params.toString()}">` +
        `<button type="submit" style="padding:.6rem 1.2rem">Unsubscribe me</button></form>` +
        `</body></html>`
    );
  });
  router.post('/email/unsubscribe', async (req: express.Request, res: Response) => {
    try {
      const result = await processUnsubscribe(
        {
          org: req.query.org ?? (req.body || {}).org,
          email: req.query.email ?? (req.body || {}).email,
          token: req.query.token ?? (req.body || {}).token,
        },
        { ip: req.ip || null, userAgent: req.headers['user-agent'] || null }
      );
      const wantsHtml = String(req.headers.accept || '').includes('text/html');
      if (wantsHtml) {
        return res.status(200).type('html').send(
          `<!doctype html><html><head><meta charset="utf-8"><title>Unsubscribed</title></head>` +
            `<body style="font-family:sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">` +
            `<h1>You are unsubscribed</h1><p>${result.email.replace(/[<>&"]/g, '')} will no longer receive marketing email from us.</p></body></html>`
        );
      }
      return res.json({ success: true, ...result });
    } catch (err: any) {
      return sendError(res, err, 'Could not unsubscribe');
    }
  });

  return router;
}
