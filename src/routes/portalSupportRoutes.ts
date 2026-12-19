/**
 * Sprint 6 batch C API (MCA-052 client portal, MCA-054 help/status/
 * support). Mounted under /api.
 *
 * Agency admin: /api/portal-admin/* — Firebase auth + portal.manage
 * (director + sales manager), plan-gated mutations, audited in the
 * service layer, rate-limited via routeRateLimits.
 * Portal client: /api/portal/* — NO Firebase auth; magic-link
 * acceptance + signed session JWT (Authorization: Bearer <portal
 * token> or X-Portal-Session). Org/client/grants resolve from the
 * session row only; ungranted/cross-client/cross-org = 404.
 * Help/status/support: /api/help, /api/status, /api/support/* —
 * any active org member reads help/status and manages own tickets;
 * support.manage runs the ticket status workflow.
 * Pre-migration (0014): reads degrade storeAvailable=false,
 * mutations coded 503, portal auth fails closed.
 */
import express, { NextFunction, Request, Response } from 'express';
import {
  requireActiveUser,
  requirePermission,
  AuthRequest,
} from '../middleware/auth.js';
import { requirePlan } from '../server/planGate.js';
import { runWithOrganizationContext } from '../db/rls.js';
import { hasPermission } from '../utils/permissions.js';
import type {
  LeadManagementActor,
  LeadManagementCtx,
} from '../server/leadManagementService.js';
import {
  acceptPortalInvite,
  addPortalGrants,
  authenticatePortalSession,
  createPortalApprovalItem,
  createPortalInvite,
  decidePortalApproval,
  logoutPortalSession,
  portalAdminOverview,
  portalDashboardView,
  portalLeadsView,
  portalResourceView,
  revokePortalClient,
  revokePortalGrant,
  revokePortalInvite,
  submitPortalFeedback,
  updatePortalFeedbackStatus,
  updatePortalSettings,
  type PortalSessionContext,
} from '../server/portalService.js';
import {
  addTicketMessage,
  createTicket,
  helpView,
  listTicketsView,
  statusView,
  ticketDetailView,
  updateTicketStatus,
} from '../server/supportService.js';

const canPortalManage = requirePermission('portal.manage');
const canSupportManage = requirePermission('support.manage');
const planAny = requirePlan({});

function actorOf(req: AuthRequest): LeadManagementActor {
  const dbUser = req.dbUser!;
  return { userId: dbUser.id, email: dbUser.email, role: dbUser.canonicalRole };
}
function ctxOf(req: Request): LeadManagementCtx {
  return { ip: req.ip || null, userAgent: req.headers['user-agent'] || null };
}
const orgOf = (req: AuthRequest) => req.dbUser!.organizationId;
const isSupportAdmin = (req: AuthRequest) =>
  hasPermission(req.dbUser!.canonicalRole || req.dbUser!.role, 'support.manage');

function sendError(res: Response, err: any, fallback: string) {
  if (err?.code && err?.httpStatus) {
    return res
      .status(err.httpStatus)
      .json({ success: false, error: err.message, code: err.code, ...(err.details || {}) });
  }
  console.error('[portal-support]', fallback, err?.message || err);
  return res.status(500).json({ success: false, error: fallback, code: 'PORTAL_SUPPORT_FAILED' });
}

type Handler = (req: any) => Promise<{ status?: number; body: any }>;
const wrap = (fallback: string, handler: Handler) =>
  async (req: any, res: Response) => {
    try {
      const { status, body } = await handler(req);
      return res.status(status ?? 200).json({ success: true, ...body });
    } catch (err: any) {
      return sendError(res, err, fallback);
    }
  };

interface PortalRequest extends Request {
  portal?: PortalSessionContext;
}

/** Portal session auth: Bearer portal JWT or X-Portal-Session header. */
async function requirePortalSession(req: PortalRequest, res: Response, next: NextFunction) {
  try {
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ')
      ? auth.slice('Bearer '.length).trim()
      : String(req.headers['x-portal-session'] || '').trim();
    req.portal = await authenticatePortalSession(token, ctxOf(req));
    // Tenant RLS context for every query this request makes (the
    // session lookup itself ran in service context; migration 0014
    // FORCEs RLS, so handler queries need the resolved org context
    // exactly like the public-API credential middleware sets).
    return runWithOrganizationContext(req.portal.organizationId, () => next());
  } catch (err: any) {
    return sendError(res, err, 'Portal authentication failed');
  }
}

export function createPortalSupportRouter() {
  const router = express.Router();

  // --- MCA-052 agency admin (portal.manage) ---
  router.get('/portal-admin/overview', requireActiveUser, canPortalManage,
    wrap('Could not load client portal admin', async (req) => ({
      body: await portalAdminOverview(orgOf(req)),
    })));
  router.post('/portal-admin/invites', requireActiveUser, canPortalManage, planAny,
    wrap('Could not create portal invite', async (req) => ({
      status: 201,
      body: await createPortalInvite(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.post('/portal-admin/invites/:id/revoke', requireActiveUser, canPortalManage, planAny,
    wrap('Could not revoke portal invite', async (req) => ({
      body: await revokePortalInvite(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/portal-admin/clients/:id/grants', requireActiveUser, canPortalManage, planAny,
    wrap('Could not add portal grants', async (req) => ({
      status: 201,
      body: await addPortalGrants(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}),
    })));
  router.post('/portal-admin/grants/:id/revoke', requireActiveUser, canPortalManage, planAny,
    wrap('Could not revoke portal grant', async (req) => ({
      body: await revokePortalGrant(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/portal-admin/clients/:id/revoke', requireActiveUser, canPortalManage, planAny,
    wrap('Could not revoke portal client', async (req) => ({
      body: await revokePortalClient(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.put('/portal-admin/settings', requireActiveUser, canPortalManage, planAny,
    wrap('Could not update portal settings', async (req) => ({
      body: await updatePortalSettings(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.post('/portal-admin/approval-items', requireActiveUser, canPortalManage, planAny,
    wrap('Could not create approval item', async (req) => ({
      status: 201,
      body: await createPortalApprovalItem(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.patch('/portal-admin/feedback/:id', requireActiveUser, canPortalManage, planAny,
    wrap('Could not update portal feedback', async (req) => ({
      body: await updatePortalFeedbackStatus(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}),
    })));

  // --- MCA-052 portal client (magic link + signed session) ---
  router.post('/portal/accept-invite',
    wrap('Could not accept portal invite', async (req) => ({
      body: await acceptPortalInvite(String(req.body?.token || ''), ctxOf(req)),
    })));
  router.get('/portal/dashboard', requirePortalSession,
    wrap('Could not load portal dashboard', async (req) => ({
      body: await portalDashboardView(req.portal, ctxOf(req)),
    })));
  router.get('/portal/leads', requirePortalSession,
    wrap('Could not load portal leads', async (req) => ({
      body: await portalLeadsView(req.portal, ctxOf(req)),
    })));
  router.get('/portal/resources/:resourceType/:resourceId', requirePortalSession,
    wrap('Could not load portal resource', async (req) => ({
      body: await portalResourceView(
        req.portal, ctxOf(req), req.params.resourceType, req.params.resourceId),
    })));
  router.post('/portal/approval-items/:id/decide', requirePortalSession,
    wrap('Could not decide approval item', async (req) => ({
      body: await decidePortalApproval(
        req.portal, ctxOf(req), Number(req.params.id), req.body || {}),
    })));
  router.post('/portal/feedback', requirePortalSession,
    wrap('Could not submit portal feedback', async (req) => ({
      status: 201,
      body: await submitPortalFeedback(req.portal, ctxOf(req), req.body || {}),
    })));
  router.post('/portal/logout', requirePortalSession,
    wrap('Could not log out of portal', async (req) => ({
      body: await logoutPortalSession(req.portal, ctxOf(req)),
    })));

  // --- MCA-054 help / status / support (any active org member) ---
  router.get('/help', requireActiveUser,
    wrap('Could not load help centre', async (req) => ({
      body: helpView(
        req.query.q ? String(req.query.q) : undefined,
        req.query.category ? String(req.query.category) : undefined
      ),
    })));
  router.get('/status', requireActiveUser,
    wrap('Could not load system status', async (req) => ({
      body: await statusView(orgOf(req)),
    })));
  router.get('/support/tickets', requireActiveUser,
    wrap('Could not load support tickets', async (req) => ({
      body: await listTicketsView(orgOf(req), actorOf(req), {
        isAdmin: isSupportAdmin(req),
        status: req.query.status ? String(req.query.status) : undefined,
      }),
    })));
  router.post('/support/tickets', requireActiveUser,
    wrap('Could not create support ticket', async (req) => ({
      status: 201,
      body: await createTicket(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.get('/support/tickets/:id', requireActiveUser,
    wrap('Could not load support ticket', async (req) => ({
      body: await ticketDetailView(orgOf(req), actorOf(req), Number(req.params.id), {
        isAdmin: isSupportAdmin(req),
      }),
    })));
  router.post('/support/tickets/:id/messages', requireActiveUser,
    wrap('Could not add ticket message', async (req) => ({
      status: 201,
      body: await addTicketMessage(orgOf(req), actorOf(req), ctxOf(req),
        Number(req.params.id), req.body || {}, { isAdmin: isSupportAdmin(req) }),
    })));
  router.patch('/support/tickets/:id', requireActiveUser, canSupportManage,
    wrap('Could not update support ticket', async (req) => ({
      body: await updateTicketStatus(orgOf(req), actorOf(req), ctxOf(req),
        Number(req.params.id), req.body || {}),
    })));

  return router;
}
