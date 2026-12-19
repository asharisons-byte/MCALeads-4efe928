/**
 * Sender/domain setup wizard API (Sprint 3, MCA-030):
 *   GET    /api/senders                    org senders (any active member)
 *   POST   /api/senders                    register number (admin; starts unverified)
 *   PATCH  /api/senders/:id                fields + attested status flow (admin)
 *   DELETE /api/senders/:id                remove (admin)
 *   GET    /api/domains                    org email domains (any active member)
 *   POST   /api/domains                    add domain (admin)
 *   PATCH  /api/domains/:id                DKIM selector/notes (admin)
 *   DELETE /api/domains/:id                remove (admin)
 *   POST   /api/domains/:id/verify         live DNS TXT check SPF/DKIM/DMARC (admin)
 *   POST   /api/domains/:id/attest         admin attestation with evidence (admin)
 *   POST   /api/onboarding/consent-import  CSV/JSON consent rows (admin)
 *
 * All routes are organisation-scoped via requireActiveUser; mutations
 * require the sender.manage permission (MCA-053 matrix: Agency
 * Director / Sales Manager) and are audited in the service layer.
 */
import express, { Response } from 'express';
import {
  requireActiveUser,
  requirePermission,
  AuthRequest,
} from '../middleware/auth.js';
import {
  attestDomain,
  createDomain,
  createSender,
  importConsentRows,
  listDomains,
  listSenders,
  parseConsentCsv,
  patchDomain,
  patchSender,
  removeDomain,
  removeSender,
  verifyDomainDns,
  SenderSetupError,
  type SetupActor,
  type TxtResolver,
} from '../server/senderSetupService.js';

export interface SenderSetupRouteDeps {
  /** Injectable DNS TXT resolver for tests; default is a real lookup. */
  dnsResolver?: TxtResolver;
}

const setupAdmins = requirePermission('sender.manage');

function actorOf(req: AuthRequest): SetupActor {
  const dbUser = req.dbUser!;
  return { userId: dbUser.id, email: dbUser.email, role: dbUser.canonicalRole };
}

function auditCtxOf(req: AuthRequest) {
  return { ip: req.ip || null, userAgent: req.headers['user-agent'] || null };
}

function sendError(res: Response, err: any, fallback: string) {
  if (err instanceof SenderSetupError || (err?.code && err?.httpStatus)) {
    return res.status(err.httpStatus).json({ error: err.message, code: err.code });
  }
  console.error('[sender-setup]', fallback, err?.message || err);
  return res.status(500).json({ error: fallback, code: 'SENDER_SETUP_FAILED' });
}

function idParam(req: AuthRequest): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new SenderSetupError('BAD_ID', 400, 'A numeric id is required');
  }
  return id;
}

export function createSenderSetupRouter(deps: SenderSetupRouteDeps = {}) {
  const router = express.Router();

  // ---- Senders ----
  router.get('/senders', requireActiveUser, async (req: AuthRequest, res: Response) => {
    try {
      const senders = await listSenders(req.dbUser!.organizationId);
      return res.json({ success: true, senders });
    } catch (err: any) {
      return sendError(res, err, 'Could not load senders');
    }
  });

  router.post('/senders', requireActiveUser, setupAdmins, async (req: AuthRequest, res: Response) => {
    try {
      const sender = await createSender({
        organizationId: req.dbUser!.organizationId,
        actor: actorOf(req),
        input: req.body || {},
        auditCtx: auditCtxOf(req),
      });
      return res.status(201).json({ success: true, sender });
    } catch (err: any) {
      return sendError(res, err, 'Could not register sender');
    }
  });

  router.patch('/senders/:id', requireActiveUser, setupAdmins, async (req: AuthRequest, res: Response) => {
    try {
      const sender = await patchSender({
        organizationId: req.dbUser!.organizationId,
        actor: actorOf(req),
        id: idParam(req),
        input: req.body || {},
        auditCtx: auditCtxOf(req),
      });
      return res.json({ success: true, sender });
    } catch (err: any) {
      return sendError(res, err, 'Could not update sender');
    }
  });

  router.delete('/senders/:id', requireActiveUser, setupAdmins, async (req: AuthRequest, res: Response) => {
    try {
      await removeSender({
        organizationId: req.dbUser!.organizationId,
        actor: actorOf(req),
        id: idParam(req),
        auditCtx: auditCtxOf(req),
      });
      return res.json({ success: true });
    } catch (err: any) {
      return sendError(res, err, 'Could not delete sender');
    }
  });

  // ---- Email domains ----
  router.get('/domains', requireActiveUser, async (req: AuthRequest, res: Response) => {
    try {
      const domains = await listDomains(req.dbUser!.organizationId);
      return res.json({ success: true, domains });
    } catch (err: any) {
      return sendError(res, err, 'Could not load domains');
    }
  });

  router.post('/domains', requireActiveUser, setupAdmins, async (req: AuthRequest, res: Response) => {
    try {
      const domain = await createDomain({
        organizationId: req.dbUser!.organizationId,
        actor: actorOf(req),
        input: req.body || {},
        auditCtx: auditCtxOf(req),
      });
      return res.status(201).json({ success: true, domain });
    } catch (err: any) {
      return sendError(res, err, 'Could not add domain');
    }
  });

  router.patch('/domains/:id', requireActiveUser, setupAdmins, async (req: AuthRequest, res: Response) => {
    try {
      const domain = await patchDomain({
        organizationId: req.dbUser!.organizationId,
        actor: actorOf(req),
        id: idParam(req),
        input: req.body || {},
        auditCtx: auditCtxOf(req),
      });
      return res.json({ success: true, domain });
    } catch (err: any) {
      return sendError(res, err, 'Could not update domain');
    }
  });

  router.delete('/domains/:id', requireActiveUser, setupAdmins, async (req: AuthRequest, res: Response) => {
    try {
      await removeDomain({
        organizationId: req.dbUser!.organizationId,
        actor: actorOf(req),
        id: idParam(req),
        auditCtx: auditCtxOf(req),
      });
      return res.json({ success: true });
    } catch (err: any) {
      return sendError(res, err, 'Could not delete domain');
    }
  });

  router.post('/domains/:id/verify', requireActiveUser, setupAdmins, async (req: AuthRequest, res: Response) => {
    try {
      const result = await verifyDomainDns({
        organizationId: req.dbUser!.organizationId,
        actor: actorOf(req),
        id: idParam(req),
        resolver: deps.dnsResolver,
        auditCtx: auditCtxOf(req),
      });
      return res.json({ success: true, domain: result.domain, checks: result.checks });
    } catch (err: any) {
      return sendError(res, err, 'Could not verify domain DNS');
    }
  });

  router.post('/domains/:id/attest', requireActiveUser, setupAdmins, async (req: AuthRequest, res: Response) => {
    try {
      const domain = await attestDomain({
        organizationId: req.dbUser!.organizationId,
        actor: actorOf(req),
        id: idParam(req),
        input: req.body || {},
        auditCtx: auditCtxOf(req),
      });
      return res.json({ success: true, domain });
    } catch (err: any) {
      return sendError(res, err, 'Could not attest domain');
    }
  });

  // ---- Consent import (wizard step) ----
  router.post(
    '/onboarding/consent-import',
    requireActiveUser,
    setupAdmins,
    async (req: AuthRequest, res: Response) => {
      try {
        const body = req.body || {};
        const rows =
          typeof body.csv === 'string' ? parseConsentCsv(body.csv) : body.rows;
        const report = await importConsentRows({
          organizationId: req.dbUser!.organizationId,
          actor: actorOf(req),
          rows,
          auditCtx: auditCtxOf(req),
        });
        return res.json({ success: true, report });
      } catch (err: any) {
        return sendError(res, err, 'Could not import consent rows');
      }
    }
  );

  return router;
}
