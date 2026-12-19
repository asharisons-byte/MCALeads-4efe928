/**
 * Team API (Sprint 3, MCA-053). Every route is org-scoped and
 * admin-only via requirePermission('team.manage') — Agency Director
 * and Sales Manager (incl. legacy Admin/Manager spellings):
 *   GET    /api/team                          members + pending invites
 *                                             + seat usage vs plan +
 *                                             permission matrix
 *   POST   /api/team/invite                   invite by email + role
 *                                             (seat-cap checked)
 *   PATCH  /api/team/members/:id/role         change role
 *   PATCH  /api/team/members/:id/status       suspend / reactivate
 *   DELETE /api/team/members/:id              remove member
 *                                             (soft-deactivate; pending
 *                                             invite = revoke)
 *   POST   /api/team/invites/:id/resend       new invite link
 *   POST   /api/team/invites/:id/revoke       revoke pending invite
 * Legacy /api/users* routes delegate to the same service, so seat
 * caps and guards cannot be bypassed through the old paths.
 */
import express, { Response } from 'express';
import {
  requireActiveUser,
  requirePermission,
  AuthRequest,
} from '../middleware/auth.js';
import {
  changeMemberRole,
  getTeam,
  inviteMember,
  removeMember,
  resendInvite,
  revokeInvite,
  setMemberStatus,
  TeamError,
  type TeamActor,
} from '../server/teamService.js';

const teamAdmins = requirePermission('team.manage');

function actorOf(req: AuthRequest): TeamActor {
  const dbUser = req.dbUser!;
  return { userId: dbUser.id, email: dbUser.email, role: dbUser.canonicalRole };
}

function ctxOf(req: AuthRequest) {
  return { ip: req.ip || null, userAgent: req.headers['user-agent'] || null };
}

export function sendTeamError(res: Response, err: any, fallback: string) {
  if (err instanceof TeamError || (err?.code && err?.httpStatus)) {
    return res
      .status(err.httpStatus)
      .json({ success: false, error: err.message, code: err.code, ...(err.details || {}) });
  }
  console.error('[team]', fallback, err?.message || err);
  return res.status(500).json({ success: false, error: fallback, code: 'TEAM_FAILED' });
}

export function createTeamRouter() {
  const router = express.Router();

  router.get('/team', requireActiveUser, teamAdmins, async (req: AuthRequest, res: Response) => {
    try {
      const team = await getTeam(req.dbUser!.organizationId, actorOf(req));
      return res.json({ success: true, ...team });
    } catch (err: any) {
      return sendTeamError(res, err, 'Could not load team');
    }
  });

  router.post('/team/invite', requireActiveUser, teamAdmins, async (req: AuthRequest, res: Response) => {
    try {
      const result = await inviteMember({
        organizationId: req.dbUser!.organizationId,
        actor: actorOf(req),
        ctx: ctxOf(req),
        input: req.body || {},
      });
      return res.status(201).json({ success: true, ...result });
    } catch (err: any) {
      return sendTeamError(res, err, 'Could not create invite');
    }
  });

  router.patch(
    '/team/members/:id/role',
    requireActiveUser,
    teamAdmins,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await changeMemberRole({
          organizationId: req.dbUser!.organizationId,
          actor: actorOf(req),
          ctx: ctxOf(req),
          userId: Number(req.params.id),
          role: (req.body || {}).role,
        });
        return res.json({ success: true, ...result });
      } catch (err: any) {
        return sendTeamError(res, err, 'Could not update role');
      }
    }
  );

  router.patch(
    '/team/members/:id/status',
    requireActiveUser,
    teamAdmins,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await setMemberStatus({
          organizationId: req.dbUser!.organizationId,
          actor: actorOf(req),
          ctx: ctxOf(req),
          userId: Number(req.params.id),
          status: (req.body || {}).status,
        });
        return res.json({ success: true, ...result });
      } catch (err: any) {
        return sendTeamError(res, err, 'Could not update member status');
      }
    }
  );

  router.delete(
    '/team/members/:id',
    requireActiveUser,
    teamAdmins,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await removeMember({
          organizationId: req.dbUser!.organizationId,
          actor: actorOf(req),
          ctx: ctxOf(req),
          userId: Number(req.params.id),
        });
        return res.json({ success: true, ...result });
      } catch (err: any) {
        return sendTeamError(res, err, 'Could not remove member');
      }
    }
  );

  router.post(
    '/team/invites/:id/resend',
    requireActiveUser,
    teamAdmins,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await resendInvite({
          organizationId: req.dbUser!.organizationId,
          actor: actorOf(req),
          ctx: ctxOf(req),
          userId: Number(req.params.id),
        });
        return res.json({ success: true, ...result });
      } catch (err: any) {
        return sendTeamError(res, err, 'Could not resend invite');
      }
    }
  );

  router.post(
    '/team/invites/:id/revoke',
    requireActiveUser,
    teamAdmins,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await revokeInvite({
          organizationId: req.dbUser!.organizationId,
          actor: actorOf(req),
          ctx: ctxOf(req),
          userId: Number(req.params.id),
        });
        return res.json({ success: true, ...result });
      } catch (err: any) {
        return sendTeamError(res, err, 'Could not revoke invite');
      }
    }
  );

  return router;
}
