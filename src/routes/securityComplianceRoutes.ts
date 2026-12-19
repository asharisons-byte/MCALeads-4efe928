/**
 * Security & compliance API (Sprint 7 batch B, MCA-057/058).
 *
 *   GET  /api/security/session-status        own MFA/session/step-up state
 *   GET  /api/security/policy                (security.manage)
 *   PUT  /api/security/policy                (security.manage + step-up gate)
 *   GET  /api/security/sso/configs           (security.manage)
 *   POST /api/security/sso/configs           (security.manage + step-up gate)
 *   PUT  /api/security/sso/configs/:id       (security.manage + step-up gate)
 *   GET  /api/security/sso/metadata          SP metadata XML (503 unconfigured)
 *   POST /api/security/sso/start             {email} -> redirect URL (503/403 honest)
 *   POST /api/security/sso/callback          validate assertion/token (audited)
 *   GET  /api/security/mfa/status            own
 *   POST /api/security/mfa/enrol             own; secret shown once
 *   POST /api/security/mfa/verify            own {code}; activates + step-up
 *   POST /api/security/mfa/recovery/verify   own {code}; one-time
 *   POST /api/security/mfa/recovery/regenerate own + step-up gate
 *   POST /api/security/mfa/disable           own + step-up gate
 *   GET/POST /api/security/devices           own trusted devices
 *   POST /api/security/devices/:id/revoke    own
 *   GET  /api/compliance/controls            (compliance.read)
 *   PUT  /api/compliance/controls/:id        (compliance.manage)
 *   GET  /api/compliance/access-reviews      (compliance.read)
 *   POST /api/compliance/access-reviews      (compliance.manage)
 *   POST /api/compliance/access-reviews/items/:id/decide (compliance.manage)
 *   POST /api/compliance/access-reviews/:id/sign-off     (compliance.manage)
 *   POST /api/compliance/audit-export        (compliance.manage + audit.read semantics)
 *   GET  /api/compliance/vulnerabilities     (compliance.read; honest not-run)
 *   POST /api/compliance/vulnerabilities/import (compliance.manage) npm audit JSON
 *   GET  /api/compliance/subprocessors       (compliance.read)
 *   POST /api/compliance/subprocessors       (compliance.manage)
 *
 * Pre-migration (0015 not applied): reads degrade with
 * storeAvailable=false; mutations fail closed 503; own-MFA status
 * still answers (policy default = off/grandfathered). Core CRM is
 * unaffected. Every mutation + denial is audit-logged.
 */
import express, { Response } from 'express';
import {
  requireActiveUser,
  requirePermission,
  AuthRequest,
} from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/security.js';
import { requireMfaStepUp } from '../middleware/mfaGate.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { auditActorFromRequest, recordAudit, type AuditStore } from '../server/auditLog.js';
import { SecurityError } from '../server/securityCore.js';
import * as svc from '../server/securityComplianceService.js';
import type { SecurityDeps } from '../server/securityComplianceService.js';

export interface SecurityRouterDeps extends SecurityDeps {
  auditStore?: AuditStore;
}

export function createSecurityComplianceRouter(deps: SecurityRouterDeps = {}) {
  const router = express.Router();
  const auditStore = deps.auditStore || getAuditStore();
  const svcDeps: SecurityDeps = { ...deps, auditStore };
  const securityManage = requirePermission('security.manage');
  const complianceRead = requirePermission('compliance.read');
  const complianceManage = requirePermission('compliance.manage');
  const mutationLimiter = createRateLimiter({
    name: 'security-compliance-mutations', windowMs: 60 * 1000, max: 60,
  });
  const mfaLimiter = createRateLimiter({
    name: 'mfa-verify', windowMs: 15 * 60 * 1000, max: 30,
  });
  const ssoLimiter = createRateLimiter({
    name: 'sso-start', windowMs: 15 * 60 * 1000, max: 30,
  });

  const actorOf = (req: AuthRequest): svc.Actor => ({
    organizationId: req.dbUser!.organizationId,
    userId: req.dbUser!.id,
    email: req.dbUser!.email,
    canonicalRole: req.dbUser!.canonicalRole,
  });

  const audit = (req: AuthRequest, action: string, resourceType: string, resourceId: string,
    outcome: 'success' | 'denied' | 'failed' = 'success', reason: string | null = null, newData?: unknown) =>
    recordAudit(auditStore, {
      organizationId: req.dbUser!.organizationId,
      ...auditActorFromRequest(req),
      action, resourceType, resourceId, outcome, reason,
      newData: newData as any,
    });

  const handle = (fn: (req: AuthRequest, res: Response) => Promise<any>) =>
    async (req: AuthRequest, res: Response) => {
      try {
        return await fn(req, res);
      } catch (err: any) {
        if (err instanceof SecurityError || err?.code === 'SECURITY_STORE_UNAVAILABLE') {
          return res.status(err.httpStatus || 503).json({
            success: false, error: err.message, code: err.code,
          });
        }
        console.error('[security] request failed:', err?.message || err);
        return res.status(500).json({ success: false, error: 'Security request failed', code: 'SECURITY_ERROR' });
      }
    };

  // --- Session / policy -----------------------------------------------------
  router.get('/security/session-status', requireActiveUser, handle(async (req, res) => {
    const status = await svc.sessionStatus(actorOf(req), svcDeps, {
      ip: req.ip || null,
      deviceId: typeof req.query.deviceId === 'string' ? req.query.deviceId : null,
    });
    return res.json({ success: true, ...status });
  }));

  router.get('/security/policy', requireActiveUser, securityManage, handle(async (req, res) => {
    const result = await svc.getPolicy(req.dbUser!.organizationId);
    return res.json({ success: true, ...result });
  }));

  router.put('/security/policy', requireActiveUser, securityManage, mutationLimiter,
    requireMfaStepUp('security.policy.update', svcDeps),
    handle(async (req, res) => {
      const { policy, previous } = await svc.updatePolicy(actorOf(req), req.body || {}, svcDeps);
      await audit(req, 'security.policy.update', 'security_policy', String(req.dbUser!.organizationId),
        'success', null, { previous, policy });
      return res.json({ success: true, policy });
    }));

  // --- SSO ------------------------------------------------------------------
  router.get('/security/sso/configs', requireActiveUser, securityManage, handle(async (req, res) => {
    const result = await svc.listSsoConfigs(req.dbUser!.organizationId);
    return res.json({ success: true, ...result });
  }));

  router.post('/security/sso/configs', requireActiveUser, securityManage, mutationLimiter,
    requireMfaStepUp('security.sso.config.create', svcDeps),
    handle(async (req, res) => {
      const config = await svc.createSsoConfig(actorOf(req), req.body || {}, svcDeps);
      await audit(req, 'security.sso.config.create', 'sso_configuration', String(config.id),
        'success', null, { protocol: config.protocol, enforcement: config.enforcement, capturedDomains: config.capturedDomains });
      return res.status(201).json({ success: true, config });
    }));

  router.put('/security/sso/configs/:id', requireActiveUser, securityManage, mutationLimiter,
    requireMfaStepUp('security.sso.config.update', svcDeps),
    handle(async (req, res) => {
      const config = await svc.updateSsoConfig(actorOf(req), Number(req.params.id), req.body || {}, svcDeps);
      await audit(req, 'security.sso.config.update', 'sso_configuration', String(config.id),
        'success', null, { protocol: config.protocol, enforcement: config.enforcement, isActive: config.isActive });
      return res.json({ success: true, config });
    }));

  router.get('/security/sso/metadata', requireActiveUser, handle(async (_req, res) => {
    const xml = svc.spMetadata(svcDeps);
    res.setHeader('Content-Type', 'application/samlmetadata+xml; charset=utf-8');
    return res.send(xml);
  }));

  router.post('/security/sso/start', requireActiveUser, ssoLimiter, handle(async (req, res) => {
    const email = String(req.body?.email || req.dbUser!.email || '');
    try {
      const result = await svc.startSsoLogin(req.dbUser!.organizationId, email, svcDeps);
      await audit(req, 'security.sso.login.start', 'sso_configuration', String(result.configId),
        'success', null, { protocol: result.protocol });
      const { codeVerifier, ...publicResult } = result as any;
      void codeVerifier; // held server-side only in a real session store; never returned
      return res.json({ success: true, ...publicResult });
    } catch (err: any) {
      await audit(req, 'security.sso.login.start', 'sso_configuration', 'unknown',
        'denied', err?.code || 'SSO_START_FAILED');
      throw err;
    }
  }));

  router.post('/security/sso/callback', requireActiveUser, ssoLimiter, handle(async (req, res) => {
    const configId = Number(req.body?.configId);
    try {
      const result = await svc.validateSsoCallback(
        req.dbUser!.organizationId, configId,
        {
          samlResponseXml: req.body?.samlResponseXml,
          idToken: req.body?.idToken,
          nonce: req.body?.nonce,
        },
        svcDeps
      );
      await audit(req, 'security.sso.login.verified', 'sso_configuration', String(configId),
        'success', null, { protocol: result.protocol, email: result.email });
      return res.json({
        success: true,
        protocol: result.protocol,
        email: result.email,
        subject: result.subject,
        note: 'Identity claims verified. Session issuance remains with the existing Firebase sign-in; no parallel session was created.',
      });
    } catch (err: any) {
      await audit(req, 'security.sso.login.verified', 'sso_configuration', String(configId || 'unknown'),
        'denied', err?.code || 'SSO_CALLBACK_FAILED');
      throw err;
    }
  }));

  // --- MFA (own) --------------------------------------------------------------
  router.get('/security/mfa/status', requireActiveUser, handle(async (req, res) => {
    const status = await svc.mfaStatus(actorOf(req), svcDeps);
    return res.json({ success: true, ...status });
  }));

  router.post('/security/mfa/enrol', requireActiveUser, mfaLimiter, handle(async (req, res) => {
    const result = await svc.beginMfaEnrolment(actorOf(req), svcDeps);
    await audit(req, 'security.mfa.enrol.begin', 'mfa_enrolment', String(result.enrolmentId));
    return res.status(201).json({ success: true, ...result });
  }));

  router.post('/security/mfa/verify', requireActiveUser, mfaLimiter, handle(async (req, res) => {
    try {
      const result = await svc.verifyMfaCode(actorOf(req), String(req.body?.code || ''), svcDeps, {
        ip: req.ip || null, userAgent: req.headers['user-agent'] || null,
      });
      await audit(req, result.activated ? 'security.mfa.enrol.activate' : 'security.mfa.step_up',
        'mfa_enrolment', String(req.dbUser!.id), 'success', null, { activated: result.activated });
      return res.json({ success: true, ...result });
    } catch (err: any) {
      await audit(req, 'security.mfa.verify', 'mfa_enrolment', String(req.dbUser!.id),
        'denied', err?.code || 'MFA_VERIFY_FAILED');
      throw err;
    }
  }));

  router.post('/security/mfa/recovery/verify', requireActiveUser, mfaLimiter, handle(async (req, res) => {
    try {
      const result = await svc.verifyRecoveryCode(actorOf(req), String(req.body?.code || ''), svcDeps, {
        ip: req.ip || null, userAgent: req.headers['user-agent'] || null,
      });
      await audit(req, 'security.mfa.recovery.use', 'mfa_enrolment', String(req.dbUser!.id),
        'success', null, { remaining: result.remaining });
      return res.json({ success: true, ...result });
    } catch (err: any) {
      await audit(req, 'security.mfa.recovery.use', 'mfa_enrolment', String(req.dbUser!.id),
        'denied', err?.code || 'MFA_RECOVERY_FAILED');
      throw err;
    }
  }));

  router.post('/security/mfa/recovery/regenerate', requireActiveUser, mutationLimiter,
    requireMfaStepUp('security.mfa.recovery.regenerate', svcDeps),
    handle(async (req, res) => {
      const result = await svc.regenerateRecoveryCodes(actorOf(req), svcDeps);
      await audit(req, 'security.mfa.recovery.regenerate', 'mfa_enrolment', String(req.dbUser!.id));
      return res.json({ success: true, ...result });
    }));

  router.post('/security/mfa/disable', requireActiveUser, mutationLimiter,
    requireMfaStepUp('security.mfa.disable', svcDeps),
    handle(async (req, res) => {
      const result = await svc.disableMfa(actorOf(req));
      await audit(req, 'security.mfa.disable', 'mfa_enrolment', String(req.dbUser!.id));
      return res.json({ success: true, ...result });
    }));

  // --- Trusted devices (own) --------------------------------------------------
  router.get('/security/devices', requireActiveUser, handle(async (req, res) => {
    const result = await svc.listDevices(actorOf(req));
    return res.json({ success: true, ...result });
  }));
  router.post('/security/devices', requireActiveUser, mutationLimiter, handle(async (req, res) => {
    const result = await svc.registerDevice(
      actorOf(req), String(req.body?.deviceId || ''),
      req.body?.label ? String(req.body.label).slice(0, 100) : null, svcDeps
    );
    await audit(req, 'security.device.register', 'trusted_device', String(result.device.id));
    return res.status(201).json({ success: true, ...result });
  }));
  router.post('/security/devices/:id/revoke', requireActiveUser, mutationLimiter, handle(async (req, res) => {
    const result = await svc.revokeDevice(actorOf(req), Number(req.params.id), svcDeps);
    await audit(req, 'security.device.revoke', 'trusted_device', String(req.params.id));
    return res.json({ success: true, ...result });
  }));

  // --- Compliance ---------------------------------------------------------------
  router.get('/compliance/controls', requireActiveUser, complianceRead, handle(async (req, res) => {
    const result = await svc.controlsView(req.dbUser!.organizationId);
    return res.json({ success: true, ...result });
  }));
  router.put('/compliance/controls/:id', requireActiveUser, complianceManage, mutationLimiter,
    handle(async (req, res) => {
      const attestation = await svc.attestControl(actorOf(req), String(req.params.id), req.body || {}, svcDeps);
      await audit(req, 'compliance.control.attest', 'compliance_control', String(req.params.id),
        'success', null, { status: attestation?.status });
      return res.json({ success: true, attestation });
    }));

  router.get('/compliance/access-reviews', requireActiveUser, complianceRead, handle(async (req, res) => {
    const result = await svc.listAccessReviews(req.dbUser!.organizationId);
    return res.json({ success: true, ...result });
  }));
  router.post('/compliance/access-reviews', requireActiveUser, complianceManage, mutationLimiter,
    handle(async (req, res) => {
      const result = await svc.createAccessReview(actorOf(req), req.body || {}, svcDeps);
      await audit(req, 'compliance.access_review.create', 'access_review', String(result.review!.id),
        'success', null, { items: result.items, staleCount: result.staleCount });
      return res.status(201).json({ success: true, ...result });
    }));
  router.post('/compliance/access-reviews/items/:id/decide', requireActiveUser, complianceManage,
    mutationLimiter, handle(async (req, res) => {
      const item = await svc.decideAccessReviewItem(actorOf(req), Number(req.params.id), req.body || {}, svcDeps);
      await audit(req, 'compliance.access_review.decide', 'access_review_item', String(req.params.id),
        'success', null, { decision: item?.decision });
      return res.json({ success: true, item });
    }));
  router.post('/compliance/access-reviews/:id/sign-off', requireActiveUser, complianceManage,
    mutationLimiter, handle(async (req, res) => {
      const review = await svc.signOffAccessReview(actorOf(req), Number(req.params.id), svcDeps);
      await audit(req, 'compliance.access_review.sign_off', 'access_review', String(req.params.id));
      return res.json({ success: true, review });
    }));

  router.post('/compliance/audit-export', requireActiveUser, complianceManage, mutationLimiter,
    requireMfaStepUp('compliance.audit_export', svcDeps),
    handle(async (req, res) => {
      const result = await svc.exportAuditLog(actorOf(req), {
        format: req.body?.format,
        redacted: req.body?.redacted,
        action: req.body?.action ? String(req.body.action) : undefined,
        resourceType: req.body?.resourceType ? String(req.body.resourceType) : undefined,
      }, svcDeps);
      await audit(req, 'compliance.audit_export', 'audit_log', String(req.dbUser!.organizationId),
        'success', null, { format: result.format, redacted: result.redacted, rowCount: result.rowCount });
      res.setHeader('Content-Type', result.format === 'json' ? 'application/json' : 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition',
        `attachment; filename="audit-export-org${req.dbUser!.organizationId}.${result.format}"`);
      res.setHeader('X-Audit-Export-Rows', String(result.rowCount));
      res.setHeader('X-Audit-Export-Redacted', String(result.redacted));
      return res.send(result.body);
    }));

  router.get('/compliance/vulnerabilities', requireActiveUser, complianceRead, handle(async (req, res) => {
    const result = await svc.latestVulnReport(req.dbUser!.organizationId);
    return res.json({ success: true, ...result });
  }));
  router.post('/compliance/vulnerabilities/import', requireActiveUser, complianceManage,
    mutationLimiter, handle(async (req, res) => {
      const report = await svc.importVulnReport(actorOf(req), req.body?.report ?? req.body, svcDeps);
      await audit(req, 'compliance.vuln_report.import', 'vulnerability_report', String(report!.id),
        'success', null, { total: report!.totalCount, critical: report!.criticalCount, high: report!.highCount });
      return res.status(201).json({ success: true, report });
    }));

  router.get('/compliance/subprocessors', requireActiveUser, complianceRead, handle(async (req, res) => {
    const result = await svc.subprocessorsView(req.dbUser!.organizationId);
    return res.json({ success: true, ...result });
  }));
  router.post('/compliance/subprocessors', requireActiveUser, complianceManage, mutationLimiter,
    handle(async (req, res) => {
      const subprocessor = await svc.upsertSubprocessor(actorOf(req), req.body || {});
      await audit(req, 'compliance.subprocessor.upsert', 'subprocessor', String(subprocessor!.id),
        'success', null, { name: subprocessor!.name, dpaStatus: subprocessor!.dpaStatus });
      return res.status(201).json({ success: true, subprocessor });
    }));

  return router;
}
