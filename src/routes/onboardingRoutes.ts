/**
 * Onboarding API routes (Sprint 3, MCA-029):
 *   GET   /api/onboarding/status     bootstrap state for the signed-in
 *                                    user (member / invited /
 *                                    no_workspace / inactive /
 *                                    email_unverified) — requireAuth
 *   POST  /api/onboarding/signup     self-serve workspace provisioning
 *                                    (verified email, no membership);
 *                                    idempotent for the founder uid
 *   GET   /api/onboarding/checklist  merged auto/manual checklist for
 *                                    the caller's org (active member)
 *   PATCH /api/onboarding/checklist  manual step completion, sample
 *                                    mode flag, dismiss (org admins)
 *
 * Signup/status run pre-tenant in service RLS context for identity
 * lookup only (same bootstrap exception as invite claim); checklist
 * routes run under the caller's organisation context.
 */
import express, { Response } from 'express';
import {
  requireActiveUser,
  requireAuth,
  requireRoles,
  AuthRequest,
} from '../middleware/auth.js';
import { runWithOrganizationContext, runWithServiceContext } from '../db/rls.js';
import {
  getChecklist,
  getOnboardingStatus,
  patchChecklist,
  signupWorkspace,
  OnboardingError,
} from '../server/onboardingService.js';

export interface OnboardingRouteDeps {
  env?: NodeJS.ProcessEnv;
}

const checklistAdmins = requireRoles('AGENCY_DIRECTOR', 'SALES_MANAGER');

function sendOnboardingError(res: Response, err: any, fallback: string) {
  if (err instanceof OnboardingError) {
    return res.status(err.httpStatus).json({ error: err.message, code: err.code });
  }
  console.error('[onboarding]', fallback, err?.message || err);
  return res.status(500).json({ error: fallback, code: 'ONBOARDING_FAILED' });
}

export function createOnboardingRouter(deps: OnboardingRouteDeps = {}) {
  const router = express.Router();
  const env = () => deps.env || process.env;

  router.get('/onboarding/status', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const status = await runWithServiceContext(() => getOnboardingStatus(req.user!));
      return res.json({ success: true, status });
    } catch (err: any) {
      return sendOnboardingError(res, err, 'Could not determine onboarding status');
    }
  });

  router.post('/onboarding/signup', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const result = await runWithServiceContext(() =>
        signupWorkspace({
          user: req.user!,
          input: req.body || {},
          env: env(),
          ip: req.ip || null,
          userAgent: req.headers['user-agent'] || null,
        })
      );
      const checklist = await runWithOrganizationContext(result.organization.id, () =>
        getChecklist(result.organization.id)
      );
      return res.status(result.alreadyProvisioned ? 200 : 201).json({
        success: true,
        alreadyProvisioned: result.alreadyProvisioned,
        organization: result.organization,
        user: {
          id: result.user.id,
          email: result.user.email,
          displayName: result.user.displayName,
          role: result.user.role,
          organizationId: result.organization.id,
        },
        subscription: {
          planId: result.subscription.planId,
          status: result.subscription.status,
          trialStart: result.subscription.trialStart?.toISOString() ?? null,
          trialEnd: result.subscription.trialEnd?.toISOString() ?? null,
        },
        sampleMode: result.onboarding.sampleMode,
        sampleDataStatus: result.onboarding.sampleDataStatus,
        checklist,
      });
    } catch (err: any) {
      return sendOnboardingError(res, err, 'Could not create workspace');
    }
  });

  router.get(
    '/onboarding/checklist',
    requireActiveUser,
    async (req: AuthRequest, res: Response) => {
      try {
        const checklist = await getChecklist(req.dbUser!.organizationId);
        return res.json({ success: true, checklist });
      } catch (err: any) {
        return sendOnboardingError(res, err, 'Could not load onboarding checklist');
      }
    }
  );

  router.patch(
    '/onboarding/checklist',
    requireActiveUser,
    checklistAdmins,
    async (req: AuthRequest, res: Response) => {
      try {
        const dbUser = req.dbUser!;
        const checklist = await patchChecklist({
          organizationId: dbUser.organizationId,
          actor: { userId: dbUser.id, email: dbUser.email, role: dbUser.canonicalRole },
          patch: req.body || {},
          ip: req.ip || null,
          userAgent: req.headers['user-agent'] || null,
        });
        return res.json({ success: true, checklist });
      } catch (err: any) {
        return sendOnboardingError(res, err, 'Could not update onboarding checklist');
      }
    }
  );

  return router;
}
