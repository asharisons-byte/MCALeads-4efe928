/**
 * Sprint 5 batch A API (MCA-036 inbound/IVR/voicemail + home-PC Sophia
 * agent, MCA-037 number pools, MCA-038 power dialer).
 *
 * RBAC: calling.manage (director + sales manager) configures agents,
 * routing and pools; calling.use (sales roles too) reads the inbound
 * log/voicemail/tasks and operates the dialer. Mutations are
 * plan-gated (AI calling feature for dialer/agent config; reads of
 * own data are never plan-gated). Cross-org ids answer 404.
 *
 * PC-agent endpoints (/calling/agent/*) are NOT CRM-authenticated:
 * they authenticate with the agent token (per-org hashed token or the
 * env bootstrap token pinned to SOPHIA_AGENT_ORG_ID), constant-time
 * compared. The PC only ever connects outbound — register, heartbeat,
 * poll, post-call sync.
 */
import express, { Request, Response } from 'express';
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
  agentPoll,
  agentRegisterOrHeartbeat,
  archiveRoutingConfig,
  authenticateAgent,
  createAgentRegistration,
  createRoutingConfig,
  listAgentsView,
  listCallNotificationsView,
  listCallTasksView,
  listInboundCallsView,
  listRoutingConfigsView,
  listVoicemailsView,
  markCallNotificationRead,
  revokeAgent,
  syncAgentCallResult,
  transcribeVoicemail,
  updateCallTaskStatus,
  updateRoutingConfig,
  updateVoicemailStatus,
} from '../server/inboundVoiceService.js';
import {
  addPoolMember,
  archivePool,
  createPool,
  deletePool,
  listPoolsView,
  listReputationEventsView,
  recordReputationSignal,
  removePoolMember,
  setPoolMemberStatus,
  updatePool,
} from '../server/numberPoolService.js';
import {
  advanceDialerSession,
  cancelDialerSession,
  createDialerSession,
  dialerOutcomesReport,
  getDialerSessionView,
  listDialerSessionsView,
  pauseDialerSession,
  recordDialerDisposition,
  setDialerAgentReady,
  startDialerSession,
} from '../server/powerDialerService.js';

const canManage = requirePermission('calling.manage');
const canUse = requirePermission('calling.use');
const planAiCalling = requirePlan({ feature: PLAN_FEATURES.AI_CALLING });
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
  console.error('[calling]', fallback, err?.message || err);
  return res.status(500).json({ success: false, error: fallback, code: 'CALLING_FAILED' });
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

/** PC-agent auth: token from header (preferred) or body; org from token. */
async function agentAuth(req: Request) {
  const headerToken =
    String(req.headers['x-sophia-agent-token'] || '').trim() ||
    String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const body: any = req.body || {};
  return authenticateAgent({
    agentKey: body.agentKey || req.headers['x-sophia-agent-key'] || null,
    token: headerToken || body.agentToken || body.token || null,
  });
}

const agentWrap = (
  fallback: string,
  handler: (auth: Awaited<ReturnType<typeof authenticateAgent>>, req: Request) => Promise<any>
) =>
  async (req: Request, res: Response) => {
    try {
      // Service RLS context: the agent token, not a CRM session,
      // establishes the tenant; every query is then org-scoped.
      const body = await runWithServiceContext(async () => {
        const auth = await agentAuth(req);
        return handler(auth, req);
      });
      return res.json({ success: true, ...body });
    } catch (err: any) {
      return sendError(res, err, fallback);
    }
  };

export function createCallingRouter() {
  const router = express.Router();

  // --- Home-PC agent (outbound from the PC; token auth) ---
  router.post('/calling/agent/register', agentWrap('Agent registration failed',
    (auth, req) => agentRegisterOrHeartbeat(auth, req.body || {}, 'register')));
  router.post('/calling/agent/heartbeat', agentWrap('Agent heartbeat failed',
    (auth, req) => agentRegisterOrHeartbeat(auth, req.body || {}, 'heartbeat')));
  router.get('/calling/agent/poll', agentWrap('Agent poll failed',
    (auth) => agentPoll(auth)));
  router.post('/calling/agent/poll', agentWrap('Agent poll failed',
    (auth, req) => agentRegisterOrHeartbeat(auth, req.body || {}, 'heartbeat')));
  router.post('/calling/agent/call-sync', agentWrap('Call sync failed',
    (auth, req) => syncAgentCallResult(auth, req.body || {})));

  // --- Agent registry (CRM) ---
  router.get('/calling/agents', requireActiveUser, canUse, wrap('Could not load agents',
    async (req) => ({ body: await listAgentsView(orgOf(req)) })));
  router.post('/calling/agents', requireActiveUser, canManage, planAiCalling,
    wrap('Could not register agent', async (req) => ({
      status: 201,
      body: await createAgentRegistration(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.post('/calling/agents/:id/revoke', requireActiveUser, canManage, planAny,
    wrap('Could not revoke agent', async (req) => ({
      body: await revokeAgent(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));

  // --- Inbound routing configs / IVR ---
  router.get('/calling/routing-configs', requireActiveUser, canUse,
    wrap('Could not load routing configs', async (req) => ({
      body: await listRoutingConfigsView(orgOf(req)),
    })));
  router.post('/calling/routing-configs', requireActiveUser, canManage, planAny,
    wrap('Could not create routing config', async (req) => ({
      status: 201,
      body: await createRoutingConfig(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.patch('/calling/routing-configs/:id', requireActiveUser, canManage, planAny,
    wrap('Could not update routing config', async (req) => ({
      body: await updateRoutingConfig(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  router.delete('/calling/routing-configs/:id', requireActiveUser, canManage, planAny,
    wrap('Could not archive routing config', async (req) => ({
      body: await archiveRoutingConfig(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));

  // --- Inbound log / voicemail / tasks / notifications ---
  router.get('/calling/inbound', requireActiveUser, canUse,
    wrap('Could not load inbound calls', async (req) => ({
      body: await listInboundCallsView(
        orgOf(req), req.query.limit ? Number(req.query.limit) : 100
      ),
    })));
  router.get('/calling/voicemail', requireActiveUser, canUse,
    wrap('Could not load voicemail', async (req) => ({
      body: await listVoicemailsView(orgOf(req)),
    })));
  router.patch('/calling/voicemail/:id', requireActiveUser, canUse, planAny,
    wrap('Could not update voicemail', async (req) => ({
      body: await updateVoicemailStatus(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  router.post('/calling/voicemail/:id/transcribe', requireActiveUser, canUse, planAny,
    wrap('Could not transcribe voicemail', async (req) => ({
      body: await transcribeVoicemail(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id),
        { storeTranscript: (req.body || {}).storeTranscript === true }
      ),
    })));
  router.get('/calling/tasks', requireActiveUser, canUse,
    wrap('Could not load call tasks', async (req) => ({
      body: await listCallTasksView(orgOf(req)),
    })));
  router.patch('/calling/tasks/:id', requireActiveUser, canUse, planAny,
    wrap('Could not update call task', async (req) => ({
      body: await updateCallTaskStatus(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  router.get('/calling/notifications', requireActiveUser, canUse,
    wrap('Could not load notifications', async (req) => ({
      body: await listCallNotificationsView(orgOf(req)),
    })));
  router.post('/calling/notifications/:id/read', requireActiveUser, canUse, planAny,
    wrap('Could not mark notification read', async (req) => ({
      body: await markCallNotificationRead(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)
      ),
    })));

  // --- Number pools + reputation (MCA-037) ---
  router.get('/calling/pools', requireActiveUser, canUse,
    wrap('Could not load number pools', async (req) => ({
      body: await listPoolsView(orgOf(req)),
    })));
  router.post('/calling/pools', requireActiveUser, canManage, planAny,
    wrap('Could not create number pool', async (req) => ({
      status: 201,
      body: await createPool(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.patch('/calling/pools/:id', requireActiveUser, canManage, planAny,
    wrap('Could not update number pool', async (req) => ({
      body: await updatePool(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}),
    })));
  router.delete('/calling/pools/:id', requireActiveUser, canManage, planAny,
    wrap('Could not archive number pool', async (req) => ({
      body: await archivePool(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/calling/pools/:id/members', requireActiveUser, canManage, planAny,
    wrap('Could not add pool member', async (req) => ({
      status: 201,
      body: await addPoolMember(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  router.delete('/calling/pool-members/:id', requireActiveUser, canManage, planAny,
    wrap('Could not remove pool member', async (req) => ({
      body: await removePoolMember(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.patch('/calling/pool-members/:id/status', requireActiveUser, canManage, planAny,
    wrap('Could not update pool member status', async (req) => ({
      body: await setPoolMemberStatus(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  router.post('/calling/pool-members/:id/reputation', requireActiveUser, canManage, planAny,
    wrap('Could not record reputation signal', async (req) => ({
      body: await recordReputationSignal(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  router.get('/calling/pool-members/:id/reputation', requireActiveUser, canUse,
    wrap('Could not load reputation events', async (req) => ({
      body: await listReputationEventsView(orgOf(req), Number(req.params.id)),
    })));

  // --- Power dialer (MCA-038) ---
  router.get('/calling/dialer/sessions', requireActiveUser, canUse,
    wrap('Could not load dialer sessions', async (req) => ({
      body: await listDialerSessionsView(orgOf(req)),
    })));
  router.post('/calling/dialer/sessions', requireActiveUser, canUse, planAiCalling,
    wrap('Could not create dialer session', async (req) => ({
      status: 201,
      body: await createDialerSession(orgOf(req), actorOf(req), ctxOf(req), req.body || {}),
    })));
  router.get('/calling/dialer/sessions/:id', requireActiveUser, canUse,
    wrap('Could not load dialer session', async (req) => ({
      body: await getDialerSessionView(orgOf(req), Number(req.params.id)),
    })));
  router.post('/calling/dialer/sessions/:id/start', requireActiveUser, canUse, planAiCalling,
    wrap('Could not start dialer session', async (req) => ({
      body: await startDialerSession(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  router.post('/calling/dialer/sessions/:id/advance', requireActiveUser, canUse, planAiCalling,
    wrap('Could not advance dialer session', async (req) => ({
      body: await advanceDialerSession(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/calling/dialer/sessions/:id/pause', requireActiveUser, canUse, planAny,
    wrap('Could not pause dialer session', async (req) => ({
      body: await pauseDialerSession(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/calling/dialer/sessions/:id/cancel', requireActiveUser, canUse, planAny,
    wrap('Could not cancel dialer session', async (req) => ({
      body: await cancelDialerSession(orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id)),
    })));
  router.post('/calling/dialer/sessions/:id/agent-ready', requireActiveUser, canUse, planAny,
    wrap('Could not set agent ready', async (req) => ({
      body: await setDialerAgentReady(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  router.post('/calling/dialer/items/:id/disposition', requireActiveUser, canUse, planAny,
    wrap('Could not record disposition', async (req) => ({
      body: await recordDialerDisposition(
        orgOf(req), actorOf(req), ctxOf(req), Number(req.params.id), req.body || {}
      ),
    })));
  router.get('/calling/dialer/outcomes', requireActiveUser, canUse,
    wrap('Could not load dialer outcomes', async (req) => ({
      body: await dialerOutcomesReport(orgOf(req)),
    })));

  return router;
}
