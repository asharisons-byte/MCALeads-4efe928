import { Request, Response, NextFunction } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { resolveDbUserByAuth } from '../db/repository.js';
import { runWithOrganizationContext } from '../db/rls.js';
import { normalizeAppRole } from '../utils/roleUtils.js';
import { hasPermission, type Permission } from '../utils/permissions.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { auditActorFromRequest, recordAudit } from '../server/auditLog.js';

export function getFirebaseProjectId(): string | null {
  const fromEnv =
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    process.env.VITE_FIREBASE_PROJECT_ID?.trim();
  // Fail closed: never fall back to a hardcoded production project.
  return fromEnv || null;
}

const JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);

export interface FirebaseUser {
  uid: string;
  email?: string;
  name?: string;
  picture?: string;
  email_verified?: boolean;
}

export interface ActiveDbUser {
  id: number;
  uid: string;
  email: string;
  displayName: string;
  role: string;
  canonicalRole: string;
  status: string;
  organizationId: number;
}

export interface AuthRequest extends Request {
  user?: FirebaseUser;
  dbUser?: ActiveDbUser;
}

type TestTokenVerifier = (token: string) => Promise<FirebaseUser | null> | FirebaseUser | null;
let testTokenVerifier: TestTokenVerifier | null = null;

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
}

export function setFirebaseTokenVerifierForTest(verifier: TestTokenVerifier | null): void {
  if (verifier !== null && !isTestRuntime()) {
    throw new Error('setFirebaseTokenVerifierForTest may only be used in test environments');
  }
  testTokenVerifier = verifier;
}

export const verifyFirebaseToken = async (
  token: string
): Promise<FirebaseUser | null> => {
  if (!token || typeof token !== 'string') return null;
  if (testTokenVerifier && isTestRuntime()) {
    return await testTokenVerifier(token);
  }
  if (token.split('.').length !== 3) return null;
  const projectId = getFirebaseProjectId();
  if (!projectId) return null;
  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId,
    });
    if (!payload.sub || typeof payload.sub !== 'string') return null;
    return {
      uid: payload.sub,
      email: payload.email as string | undefined,
      name: payload.name as string | undefined,
      picture: payload.picture as string | undefined,
      email_verified: payload.email_verified as boolean | undefined,
    };
  } catch {
    return null;
  }
};

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing token' });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: Malformed token' });
  }
  if (!testTokenVerifier && !getFirebaseProjectId()) {
    return res.status(503).json({
      error: 'Authentication is not configured in this environment',
      code: 'AUTH_NOT_CONFIGURED',
    });
  }

  const user = await verifyFirebaseToken(token);
  if (!user?.uid) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }

  req.user = user;
  next();
};

export const requireActiveUser = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  const runAfterAuth = async () => {
    try {
      if (!req.user?.uid) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const dbUser = await resolveDbUserByAuth(req.user);
      if (!dbUser) {
        return res.status(403).json({
          error: 'Access Denied: You must be invited by an administrator to access this CRM.',
          code: 'NO_INVITE',
        });
      }
      const normalizedStatus = String(dbUser.status || '').trim().toLowerCase();
      if (normalizedStatus !== 'active') {
        return res.status(403).json({
          error: 'Access Denied: Your account is not active.',
          code: 'ACCOUNT_INACTIVE',
        });
      }
      const organizationId =
        dbUser.organizationId != null ? Number(dbUser.organizationId) : NaN;
      if (!Number.isInteger(organizationId) || organizationId <= 0) {
        return res.status(403).json({
          error: 'Access Denied: Your account is not assigned to an organisation.',
          code: 'NO_ORGANIZATION',
        });
      }
      const canonicalRole = normalizeAppRole(dbUser.role) || dbUser.role;
      req.dbUser = {
        id: dbUser.id,
        uid: dbUser.uid,
        email: dbUser.email,
        displayName: dbUser.displayName,
        role: dbUser.role,
        canonicalRole,
        status: dbUser.status,
        organizationId,
      };
      // Carry tenant context for RLS (MCA-005): the RLS-aware pool wraps
      // each pooled query in a short transaction with
      // set_config('app.current_organization_id', org, true), and explicit
      // transactions bind the same context on BEGIN. Deliberately NOT one
      // transaction for the whole request: that would hide SMS
      // reservations from concurrent requests and hold locks/connections
      // across external provider calls. App-level org filtering remains
      // in place as the primary control.
      return runWithOrganizationContext(organizationId, () => next());
    } catch (err) {
      console.error('[Auth] Failed resolving active CRM user:', err);
      return res.status(500).json({ error: 'Authentication verification failed' });
    }
  };

  if (req.user?.uid) {
    return runAfterAuth();
  }
  return requireAuth(req, res, runAfterAuth);
};

export const requireRoles = (...allowedRoles: string[]) => {
  const allowedNormalized = new Set(
    allowedRoles.map((r) => normalizeAppRole(r) || r)
  );
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.dbUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const role = normalizeAppRole(req.dbUser.role) || req.dbUser.canonicalRole;
    if (!allowedNormalized.has(role)) {
      return res.status(403).json({
        error: 'Forbidden: You do not have permission for this action.',
      });
    }
    return next();
  };
};

/**
 * Permission gate (MCA-053): requirePermission('team.manage') etc.
 * Must run after requireActiveUser. Denials are 403 with a stable code
 * and an audited permission.denied row; legacy Admin/AGENCY_DIRECTOR
 * hold every permission, so existing admins are never locked out.
 * requireRoles remains for the few routes whose role set does not map
 * onto a single permission (e.g. director-only lead wipe).
 */
export const requirePermission = (permission: Permission) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.dbUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!hasPermission(req.dbUser.canonicalRole || req.dbUser.role, permission)) {
      void recordAudit(getAuditStore(), {
        organizationId: req.dbUser.organizationId,
        ...auditActorFromRequest(req),
        action: 'permission.denied',
        resourceType: 'permission',
        resourceId: permission,
        outcome: 'denied',
        reason: 'PERMISSION_DENIED',
        newData: {
          permission,
          role: req.dbUser.canonicalRole,
          path: req.originalUrl || req.url,
          method: req.method,
        },
      });
      return res.status(403).json({
        error: 'Forbidden: You do not have permission for this action.',
        code: 'PERMISSION_DENIED',
        permission,
      });
    }
    return next();
  };
};

export const resolveOptionalAuthUser = async (
  req: AuthRequest
): Promise<FirebaseUser | null> => {
  if (req.user?.uid) return req.user;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  const user = await verifyFirebaseToken(token);
  if (user) {
    req.user = user;
  }
  return user;
};
