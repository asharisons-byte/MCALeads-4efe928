/**
 * MFA step-up gate for sensitive actions (Sprint 7 batch B, MCA-057).
 *
 * Runs after requireActiveUser. Blocks ONLY when the org policy
 * requires MFA for this user, the grandfather exemption is off, the
 * grace period has elapsed, and there is no fresh step-up grant (or
 * no active enrolment). Legacy/grandfathered orgs, optional/off
 * policies, grace periods and the pre-migration store all pass —
 * existing users are never locked out of core CRM by this gate.
 * Denials are audited (mfa.gate.denied) with a stable code the
 * client uses to prompt enrolment / step-up.
 */
import type { NextFunction, Response } from 'express';
import type { AuthRequest } from './auth.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { auditActorFromRequest, recordAudit, type AuditStore } from '../server/auditLog.js';
import { evaluateSensitiveAction, type SecurityDeps } from '../server/securityComplianceService.js';

export function requireMfaStepUp(action: string, deps: SecurityDeps & { auditStore?: AuditStore } = {}) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.dbUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    try {
      const decision = await evaluateSensitiveAction(
        {
          organizationId: req.dbUser.organizationId,
          userId: req.dbUser.id,
          email: req.dbUser.email,
          canonicalRole: req.dbUser.canonicalRole,
        },
        deps
      );
      if (decision.allowed) return next();
      void recordAudit(deps.auditStore || getAuditStore(), {
        organizationId: req.dbUser.organizationId,
        ...auditActorFromRequest(req),
        action: 'mfa.gate.denied',
        resourceType: 'sensitive_action',
        resourceId: action,
        outcome: 'denied',
        reason: decision.code || decision.reason,
        newData: { action, path: req.originalUrl || req.url, method: req.method },
      });
      return res.status(403).json({
        error:
          decision.code === 'MFA_ENROLMENT_REQUIRED'
            ? 'Multi-factor authentication enrolment is required before this action. Enrol in Settings → Security & Compliance.'
            : 'Multi-factor step-up verification is required before this action.',
        code: decision.code || 'MFA_STEP_UP_REQUIRED',
        action,
      });
    } catch (err: any) {
      // A gate evaluation error must not silently allow a sensitive
      // action when a policy may exist; but pre-migration/store
      // unavailability is handled inside evaluateSensitiveAction.
      console.error('[mfaGate] evaluation failed:', err?.message || err);
      return res.status(503).json({
        error: 'Security policy check is unavailable; the action was not performed.',
        code: 'SECURITY_POLICY_UNAVAILABLE',
      });
    }
  };
}
