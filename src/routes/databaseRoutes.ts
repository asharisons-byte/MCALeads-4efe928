import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import { getDatabaseDetails, db, schema } from '../db/index.js';
import { sql, eq, and, desc, count, sum } from 'drizzle-orm';
import {
  requireAuth,
  requireActiveUser,
  requirePermission,
  requireRoles,
  resolveOptionalAuthUser,
  AuthRequest,
} from '../middleware/auth.js';
import {
  changeMemberRole,
  inviteMember,
  setMemberStatus,
} from '../server/teamService.js';
import { sendTeamError } from './teamRoutes.js';
import { normalizeAppRole, canAssignSophia } from '../utils/roleUtils.js';
import { isRestrictedSalesRole } from '../db/repositoryShared.js';
import { smsExportHandler } from './smsExport.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { auditActorFromRequest, recordAudit } from '../server/auditLog.js';
import { validateYelpUrl, hasYelpUrlField, resolveYelpUrlAlias } from '../utils/yelpUrl.js';
import { generateAiSmsReply, AiSmsReplyError } from '../utils/aiSmsReply.js';
import {
  normalizeSmsMediaList,
  isPrivateOrRestrictedHostname,
} from '../utils/smsMedia.js';
import {
  initDatabaseDefaults,
  getDbLeads,
  getDbLeadsCount,
  getDbLeadsCountDiagnostics,
  getDbLeadById,
  isUnlinkedLeadRef,
  checkLeadDuplicate,
  createDbLead,
  updateDbLead,
  LeadDuplicateConflictError,
  archiveOrDeleteDbLead,
  bulkArchiveOrDeleteAuthorizedDbLeads,
  bulkUpdateDbLeadStage,
  normalizePipelineStageInput,
  canUserAccessLead,
  addDbLeadNote,
  deleteDbLeadNote,
  addDbLeadCall,
  addDbLeadEmail,
  addDbLeadSms,
  markDbLeadContacted,
  addDbLeadTask,
  convertDbLeadToClient,
  getDbClients,
  getDbDashboardMetrics,
  getDbActivities,
  getDbAuditLogs,
  getDbAgencySettings,
  updateDbAgencySettings,
  getDbSystemHealth,
  batchImportDbLeads,
  bulkSaveNewDbLeads,
  generateDbDuplicateReport,
  executeDbDuplicateCleanup,
  restoreDbDuplicateCleanup,
  listDbDuplicateBackups,
  mergeDbDuplicatePair,
  dismissDbPossibleDuplicatePair,
  unlinkDbMismatchedMapsUrl,
  truncateAllLeads,
  deleteAllDbLeads,
  getDbTeamPerformance,
  resolveDbUserByAuth,
  getDbUnreadSmsSummary,
  getDbLeadUnreadSms,
  getDbSmsMessageForUser,
  markDbSmsMessagesAsRead,
  markDbSingleSmsMessageAsRead,
  markDbAllSmsMessagesAsRead,
  getDbInboundSms,
  getDbAllSmsMessages,
  getDbLeadSmsHistory,
  reconcileDbContactedFromSms,
  getDbSmsDiagnostics,
  getDbSmsSendAttempts,
  recordDbSmsSendAttempt,
  getNoReplySmsArchiveSummary,
  archiveNoReplySmsLeads,
  updateDbNoReplySmsArchiveSettings,
  runAutoArchiveNoReplySmsIfDue,
  listInMemoryUsersForOrganization,
  findDbInvitedUserByTokenCandidates,
  updateDbInviteUser,
} from '../db/repository.js';
import {
  hashInviteToken,
  inviteTokenLookupCandidates,
  isHashedInviteToken,
} from '../utils/inviteToken.js';
import {
  getSmsConversationAnalyzerOverview,
  getSmsConversationAnalysisDetail,
} from '../db/smsAnalysisRepository.js';
import { runSmsConversationAnalysis } from '../services/smsConversationAnalyzer.js';
import {
  checkUsageCap,
  meterContactCreated,
  meterContactsCreated,
  USAGE_METRICS,
} from '../server/usageMetering.js';

const router = express.Router();

/**
 * MCA-028: pre-action contact cap check for lead create/import.
 * Returns true when the request was blocked (402 already sent).
 * Imports are checked as a whole (rows requested vs remaining cap):
 * an over-cap import is blocked entirely rather than partially
 * applied — split the file or upgrade. Legacy orgs are unlimited.
 */
async function contactCapBlocked(
  req: AuthRequest,
  res: Response,
  units: number
): Promise<boolean> {
  const decision = await checkUsageCap({
    organizationId: req.dbUser!.organizationId,
    metric: USAGE_METRICS.CONTACT_CREATED,
    units,
    actor: auditActorFromRequest(req),
  });
  if (decision.allowed) return false;
  res.status(402).json({
    success: false,
    error: decision.reason,
    code: decision.code,
    usage: {
      metric: decision.metric,
      used: decision.used,
      cap: decision.cap,
      remaining: decision.remaining,
      periodKey: decision.periodKey,
      planId: decision.planId,
    },
  });
  return true;
}

// ── AI Routes (must be first to avoid wildcard conflicts) ──────────────
router.get(
  '/ai/env-check',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'OPERATIONS_ANALYST'),
  async (_req: AuthRequest, res: Response) => {
    return res.json({
      GEMINI_API: !!process.env.GEMINI_API,
      GEMINI_API_KEY: !!process.env.GEMINI_API_KEY,
      GOOGLE_API_KEY: !!process.env.GOOGLE_API_KEY,
      GOOGLE_GENERATIVE_AI_KEY: !!process.env.GOOGLE_GENERATIVE_AI_KEY,
      AI_STUDIO_API_KEY: !!process.env.AI_STUDIO_API_KEY,
      GEMINI_KEY: !!process.env.GEMINI_KEY,
      SQL_ADMIN_USER: !!process.env.SQL_ADMIN_USER,
      NODE_ENV: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    });
  }
);

router.post('/ai/analyze-sms-reply', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const {
      replyText,
      lead,
      conversationHistory,
      leadId,
      phone,
      targetTimestamp,
    } = req.body || {};

    if (!replyText || !String(replyText).trim()) {
      return res.status(400).json({ error: 'replyText is required' });
    }

    let mergedHistory: Array<{
      direction?: string;
      content?: string;
      created_at?: string;
      status?: string;
    }> = Array.isArray(conversationHistory) ? conversationHistory : [];

    const resolvedLeadId =
      (typeof leadId === 'string' && leadId.trim()) ||
      (lead && typeof lead.lead_id === 'string' && lead.lead_id.trim()) ||
      (lead && typeof lead.id === 'number' ? String(lead.id) : '');
    const resolvedPhone =
      (typeof phone === 'string' && phone.trim()) ||
      (lead && typeof lead.phone_e164 === 'string' && lead.phone_e164.trim()) ||
      (lead && typeof lead.phone === 'string' && lead.phone.trim()) ||
      '';

    if (resolvedLeadId || resolvedPhone) {
      if (resolvedLeadId && !isUnlinkedLeadRef(resolvedLeadId)) {
        const dbLead = await getDbLeadById(resolvedLeadId);
        if (dbLead && !canUserAccessLead(dbUser, dbLead)) {
          return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
        }
      }

      const dbHistoryResult = await getDbLeadSmsHistory({
        user: dbUser,
        leadIdentifier: resolvedLeadId || `unlinked:${resolvedPhone}`,
        phone: resolvedPhone || undefined,
      });
      if (dbHistoryResult.status === 'forbidden') {
        return res.status(403).json({ error: 'Forbidden: You do not have access to this conversation' });
      }
      if (dbHistoryResult.status === 'ok' && Array.isArray(dbHistoryResult.messages) && dbHistoryResult.messages.length > 0) {
        const targetTs =
          typeof targetTimestamp === 'string' && targetTimestamp.trim()
            ? new Date(targetTimestamp).getTime()
            : Number.isFinite(Number(targetTimestamp))
            ? Number(targetTimestamp)
            : NaN;

        const dbItems = dbHistoryResult.messages
          .filter((m: any) => {
            const isOutbound = String(m.direction || '').toUpperCase() === 'OUTBOUND';
            if (isOutbound && String(m.status || '').toUpperCase() === 'FAILED') return false;
            if (Number.isFinite(targetTs) && targetTs > 0) {
              const mTs = new Date(m.sentAt || m.createdAt || 0).getTime();
              if (Number.isFinite(mTs) && mTs > targetTs + 1000) return false;
            }
            return true;
          })
          .map((m: any) => {
            const mediaCount = Array.isArray(m.mediaUrls) ? m.mediaUrls.length : 0;
            const text = String(m.message || '').trim();
            const content =
              text ||
              (mediaCount > 0
                ? `[MMS with ${mediaCount} attachment${mediaCount === 1 ? '' : 's'}]`
                : '');
            return {
              direction: String(m.direction || 'OUTBOUND').toUpperCase(),
              content,
              created_at: m.sentAt || m.createdAt || undefined,
              status: m.status,
            };
          })
          .filter((m: any) => Boolean(m.content));

        if (dbItems.length > mergedHistory.length) {
          mergedHistory = dbItems;
        }
      }
    }

    const result = await generateAiSmsReply({
      replyText: String(replyText),
      lead,
      conversationHistory: mergedHistory,
    });

    return res.json({
      suggested_response: result.suggested_response,
      model: result.model,
    });
  } catch (err: any) {
    if (err instanceof AiSmsReplyError) {
      return res.status(err.statusCode).json({
        error: err.message,
        ...(err.details ? { details: err.details } : {}),
      });
    }
    console.error('analyze-sms-reply outer error:', err);
    return res.status(500).json({
      error: 'Failed to generate AI SMS reply',
    });
  }
});
// ──────────────────────────────────────────────────────────────────────

// ── SMS Read / Unread & Inbound Feed (Authenticated & Role-Scoped) ─────
function setSmsNoStoreHeaders(res: Response): void {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.set('Pragma', 'no-cache');
}

router.get('/sms/unread', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;

    const queryLeadIdRaw = req.query.leadId ?? req.query.lead_id;
    if (queryLeadIdRaw !== undefined) {
      const leadIdParam = String(queryLeadIdRaw).trim();
      if (!leadIdParam || leadIdParam.length > 120) {
        return res.status(400).json({ error: 'Valid leadId is required' });
      }
      const result = await getDbLeadUnreadSms(dbUser, leadIdParam);
      if (result.status === 'not_found') {
        return res.status(404).json({ error: 'Lead not found' });
      }
      if (result.status === 'forbidden') {
        return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
      }
      return res.json({
        leadDbId: result.leadDbId,
        leadId: result.leadId,
        unreadCount: result.unreadCount,
        messages: result.messages,
        userId: dbUser.id,
      });
    }

    const includeMessages =
      req.query.includeMessages === 'true' || req.query.includeMessages === '1';
    const countsOnly =
      req.query.countsOnly === 'true' || req.query.countsOnly === '1' || req.query.perLead === 'false';
    const summary = await getDbUnreadSmsSummary(dbUser, { includeMessages, countsOnly });
    return res.json({
      unreadByLead: summary.unreadByLead,
      totalUnread: summary.totalUnread,
      ...(includeMessages ? { unreadMessages: summary.unreadMessages || [] } : {}),
      userId: dbUser.id,
    });
  } catch (err: any) {
    console.error('GET /api/sms/unread error:', err);
    return res.status(500).json({ error: 'Failed to load unread SMS counts' });
  }
});

router.get('/sms/unread/:leadId', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;

    const leadIdParam = String(req.params.leadId || '').trim();
    if (!leadIdParam || leadIdParam.length > 120) {
      return res.status(400).json({ error: 'Valid leadId is required' });
    }

    const result = await getDbLeadUnreadSms(dbUser, leadIdParam);
    if (result.status === 'not_found') {
      return res.status(404).json({ error: 'Lead not found' });
    }
    if (result.status === 'forbidden') {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    return res.json({
      leadDbId: result.leadDbId,
      leadId: result.leadId,
      unreadCount: result.unreadCount,
      messages: result.messages,
      userId: dbUser.id,
    });
  } catch (err: any) {
    console.error('GET /api/sms/unread/:leadId error:', err);
    return res.status(500).json({ error: 'Failed to load lead unread SMS' });
  }
});

router.post('/sms/read', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;

    const body = req.body || {};

    if (body.markAll === true) {
      const result = await markDbAllSmsMessagesAsRead(dbUser);
      return res.json({
        success: true,
        markAll: true,
        isRead: true,
        markedCount: result.markedCount,
        unreadCount: 0,
        userId: dbUser.id,
      });
    }

    const rawLeadId = body.leadId ?? body.lead_id;
    const leadIdStr = rawLeadId !== undefined && rawLeadId !== null ? String(rawLeadId).trim() : '';
    const phoneStr = body.phone !== undefined && body.phone !== null ? String(body.phone).trim() : '';

    const rawIsRead = body.isRead ?? body.read;
    if (rawIsRead !== undefined && typeof rawIsRead !== 'boolean') {
      return res.status(400).json({ error: 'isRead must be a boolean' });
    }
    const targetIsRead = rawIsRead !== undefined ? rawIsRead : true;

    let validatedMessageIds: number[] | undefined = undefined;
    if (body.messageIds !== undefined) {
      if (!Array.isArray(body.messageIds) || body.messageIds.length > 500) {
        return res.status(400).json({ error: 'messageIds must be an array of at most 500 positive integers' });
      }
      validatedMessageIds = body.messageIds.map((v: any) => Number(v));
      if (validatedMessageIds.some((n) => !Number.isInteger(n) || n <= 0)) {
        return res.status(400).json({ error: 'All messageIds must be positive integers' });
      }
    }

    if (leadIdStr.length > 120) {
      return res.status(400).json({ error: 'A valid leadId is required' });
    }
    if (!leadIdStr && !phoneStr && (!validatedMessageIds || validatedMessageIds.length === 0)) {
      return res.status(400).json({ error: 'A valid leadId, phone, or messageIds is required' });
    }

    const result = await markDbSmsMessagesAsRead({
      user: dbUser,
      leadIdentifier: leadIdStr || undefined,
      phone: phoneStr || undefined,
      messageIds: validatedMessageIds,
      isRead: targetIsRead,
    });

    if (result.status === 'not_found') {
      return res.status(404).json({ error: 'Lead not found' });
    }
    if (result.status === 'forbidden') {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    return res.json({
      success: true,
      leadDbId: result.leadDbId,
      leadId: result.leadId,
      isRead: result.isRead,
      markedCount: result.markedCount,
      unreadCount: result.unreadCount,
      userId: dbUser.id,
    });
  } catch (err: any) {
    console.error('POST /api/sms/read error:', err);
    return res.status(500).json({ error: 'Failed to update SMS read status' });
  }
});

router.post('/sms/messages/:id/read', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;

    const smsId = Number(req.params.id);
    if (!Number.isInteger(smsId) || smsId <= 0) {
      return res.status(400).json({ error: 'Invalid SMS message ID' });
    }

    const result = await markDbSingleSmsMessageAsRead(dbUser, smsId);
    if (result.status === 'not_found') {
      return res.status(404).json({ error: 'SMS message not found' });
    }
    if (result.status === 'forbidden') {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    return res.json({
      ok: true,
      success: true,
      smsMessageId: result.smsMessageId,
      leadDbId: result.leadDbId,
      leadId: result.leadId,
      unreadCount: result.unreadCount,
      userId: dbUser.id,
    });
  } catch (err: any) {
    console.error('POST /api/sms/messages/:id/read error:', err);
    return res.status(500).json({ error: 'Failed to mark SMS message as read' });
  }
});

router.get('/sms/inbound', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;

    const since = req.query.since ? String(req.query.since) : undefined;
    const leadId = req.query.leadId ? String(req.query.leadId).trim() : undefined;
    const messages = await getDbInboundSms(since, { user: dbUser, leadIdentifier: leadId });
    return res.json({ messages });
  } catch (err: any) {
    console.error('GET /api/sms/inbound error:', err);
    return res.status(500).json({ error: 'Failed to load inbound SMS messages' });
  }
});

router.get('/sms/messages', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;

    const since = req.query.since ? String(req.query.since) : undefined;
    const before = req.query.before ? String(req.query.before) : undefined;
    const leadId = req.query.leadId ? String(req.query.leadId).trim() : undefined;
    const parsedLimit = req.query.limit !== undefined ? Number(req.query.limit) : 200;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 2000) : 200;
    const messages = await getDbAllSmsMessages({
      user: dbUser,
      leadIdentifier: leadId,
      since,
      before,
      limit,
    });
    return res.json({ messages });
  } catch (err: any) {
    console.error('GET /api/sms/messages error:', err);
    return res.status(500).json({ error: 'Failed to load SMS messages' });
  }
});

router.get('/sms/export', requireActiveUser, requirePermission('leads.export'), async (req: AuthRequest, res: Response) => {
  await recordAudit(getAuditStore(), {
    organizationId: req.dbUser!.organizationId, ...auditActorFromRequest(req),
    action: 'sms.export', resourceType: 'sms', resourceId: 'export',
  });
  return smsExportHandler(req, res);
});

router.get('/sms/attempts', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;
    const batchId = req.query.batchId ? String(req.query.batchId).trim() : undefined;
    const leadId = req.query.leadId ? String(req.query.leadId).trim() : undefined;
    const phone = req.query.phone ? String(req.query.phone).trim() : undefined;
    const parsedLimit = req.query.limit !== undefined ? Number(req.query.limit) : 200;
    const attempts = await getDbSmsSendAttempts({
      user: dbUser,
      batchId,
      leadIdentifier: leadId,
      phone,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : 200,
    });
    return res.json({ attempts });
  } catch (err: any) {
    console.error('GET /api/sms/attempts error:', err);
    return res.status(500).json({ error: 'Failed to load SMS send attempts' });
  }
});

router.post('/sms/attempts', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;
    const body = req.body || {};
    const phone = String(body.phone || '').trim();
    const errorMessage = String(body.errorMessage || body.error || '').trim();
    if (!phone && !body.leadId) {
      return res.status(400).json({ error: 'phone or leadId is required' });
    }
    if (!errorMessage) {
      return res.status(400).json({ error: 'errorMessage is required' });
    }
    const attempt = await recordDbSmsSendAttempt({
      batchId: body.batchId ? String(body.batchId) : null,
      leadId: body.leadId ?? null,
      organizationId: dbUser.organizationId,
      phone,
      fromNumber: body.fromNumber ? String(body.fromNumber) : null,
      httpStatus: body.httpStatus !== undefined ? Number(body.httpStatus) : null,
      errorCode: body.errorCode ? String(body.errorCode) : null,
      errorMessage,
      markFailSms: body.markFailSms !== false,
    });
    return res.status(201).json({ success: true, attempt });
  } catch (err: any) {
    console.error('POST /api/sms/attempts error:', err);
    return res.status(500).json({ error: 'Failed to record SMS send attempt' });
  }
});

router.get('/sms/history/:leadId', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;

    const leadIdParam = String(req.params.leadId || '').trim();
    if (!leadIdParam || leadIdParam.length > 120) {
      return res.status(400).json({ error: 'Valid leadId is required' });
    }
    const phoneParam = req.query.phone ? String(req.query.phone).trim() : undefined;

    const result = await getDbLeadSmsHistory({
      user: dbUser,
      leadIdentifier: leadIdParam,
      phone: phoneParam,
    });
    if (result.status === 'not_found') {
      return res.status(404).json({ error: 'Lead not found' });
    }
    if (result.status === 'forbidden') {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    return res.json({
      lead: result.lead,
      messages: result.messages,
      attempts: result.attempts || [],
      counts: result.counts,
    });
  } catch (err: any) {
    console.error('GET /api/sms/history/:leadId error:', err);
    return res.status(500).json({ error: 'Failed to load lead SMS history' });
  }
});

const SAFE_PROXY_INLINE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/3gpp',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/amr',
  'application/pdf',
  'text/plain',
  'text/vcard',
  'text/csv',
]);

router.get('/sms/media-proxy', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;

    const smsId = Number(req.query.smsId);
    const idx = req.query.idx !== undefined ? Number(req.query.idx) : 0;
    if (!Number.isInteger(smsId) || smsId <= 0 || !Number.isInteger(idx) || idx < 0 || idx >= 20) {
      return res.status(400).json({ error: 'Valid smsId and attachment index are required' });
    }

    const record = await getDbSmsMessageForUser(dbUser, smsId);
    if (record.status === 'not_found') {
      return res.status(404).json({ error: 'SMS message not found' });
    }
    if (record.status === 'forbidden') {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this attachment' });
    }

    const attachment = record.mediaUrls[idx];
    if (!attachment?.url) {
      return res.status(404).json({ error: 'MMS attachment not found' });
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(attachment.url);
    } catch {
      return res.status(400).json({ error: 'Malformed attachment URL' });
    }

    if (
      (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') ||
      isPrivateOrRestrictedHostname(targetUrl.hostname)
    ) {
      return res.status(403).json({ error: 'Blocked restricted media host' });
    }

    const fetchWithSafeRedirect = async (urlObj: URL, allowTelnyxAuth: boolean): Promise<globalThis.Response> => {
      const headers: Record<string, string> = {};
      if (allowTelnyxAuth && urlObj.hostname === 'api.telnyx.com' && process.env.TELNYX_API_KEY) {
        headers.Authorization = `Bearer ${process.env.TELNYX_API_KEY}`;
      }
      const resp = await fetch(urlObj.toString(), {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(12_000),
      });

      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (loc) {
          const nextUrl = new URL(loc, urlObj);
          if (
            (nextUrl.protocol === 'https:' || nextUrl.protocol === 'http:') &&
            !isPrivateOrRestrictedHostname(nextUrl.hostname)
          ) {
            return await fetch(nextUrl.toString(), {
              redirect: 'manual',
              signal: AbortSignal.timeout(12_000),
            });
          }
        }
      }
      return resp;
    };

    const upstream = await fetchWithSafeRedirect(targetUrl, true);
    if (!upstream.ok) {
      return res.status(upstream.status === 404 ? 404 : 502).json({
        error: `Upstream media fetch returned ${upstream.status}`,
      });
    }

    const contentLen = Number(upstream.headers.get('content-length') || 0);
    if (Number.isFinite(contentLen) && contentLen > 15 * 1024 * 1024) {
      return res.status(413).json({ error: 'Attachment exceeds maximum allowed size' });
    }

    const arrayBuf = await upstream.arrayBuffer();
    if (arrayBuf.byteLength > 15 * 1024 * 1024) {
      return res.status(413).json({ error: 'Attachment exceeds maximum allowed size' });
    }

    const rawMime = String(
      upstream.headers.get('content-type') || attachment.content_type || 'application/octet-stream'
    )
      .split(';')[0]
      .trim()
      .toLowerCase();

    const safeMime = SAFE_PROXY_INLINE_MIMES.has(rawMime) ? rawMime : 'application/octet-stream';
    res.setHeader('Content-Type', safeMime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    if (safeMime === 'application/octet-stream') {
      const safeName = (attachment.filename || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    }
    return res.send(Buffer.from(arrayBuf));
  } catch (err: any) {
    console.error('GET /api/sms/media-proxy error:', err?.message || err);
    return res.status(502).json({ error: 'Failed to load MMS media attachment' });
  }
});

router.post(
  '/sms/reconcile',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST'),
  async (req: AuthRequest, res: Response) => {
    try {
      const force = req.body?.force === true;
      const report = await reconcileDbContactedFromSms(force);
      return res.json({ success: true, ...report });
    } catch (err: any) {
      console.error('POST /api/sms/reconcile error:', err);
      return res.status(500).json({ error: 'Failed to reconcile SMS lead statuses' });
    }
  }
);

// ── No-Reply SMS Auto-Archive Automation ───────────────────────────────
router.get('/sms/no-reply-archive/preview', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;
    const summary = await getNoReplySmsArchiveSummary(dbUser);
    return res.json({ success: true, ...summary });
  } catch (err: any) {
    console.error('GET /api/sms/no-reply-archive/preview error:', err);
    return res.status(500).json({ error: 'Failed to preview no-reply SMS archive candidates' });
  }
});

router.post('/sms/no-reply-archive/run', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;

    const rawMinAge = req.body?.minAgeDays;
    let minAgeDays = 0;
    if (rawMinAge !== undefined && rawMinAge !== null) {
      const parsed = Number(rawMinAge);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || parsed > 90) {
        return res.status(400).json({ error: 'minAgeDays must be an integer between 0 and 90' });
      }
      minAgeDays = parsed;
    }

    if (req.body?.dryRun !== undefined && typeof req.body.dryRun !== 'boolean') {
      return res.status(400).json({ error: 'dryRun must be a boolean' });
    }
    const dryRun = req.body?.dryRun === true;
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 240)
        : undefined;

    const result = await archiveNoReplySmsLeads({
      minAgeDays,
      dryRun,
      dbUser,
      changedBy: dbUser.displayName || dbUser.email || 'Agency User',
      changeSource: 'User',
      reason,
    });

    const summary = await getNoReplySmsArchiveSummary(dbUser);
    return res.json({
      success: true,
      ...result,
      summary,
    });
  } catch (err: any) {
    console.error('POST /api/sms/no-reply-archive/run error:', err);
    return res.status(500).json({ error: 'Failed to archive no-reply SMS leads' });
  }
});

function canManageAutoArchiveRole(rawRole?: string | null): boolean {
  const roleStr = String(rawRole || '').trim();
  const canonicalRole = normalizeAppRole(roleStr) || roleStr.toUpperCase().replace(/\s+/g, '_');
  return ['AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST', 'DIRECTOR', 'ADMIN', 'MANAGER'].includes(
    canonicalRole.toUpperCase()
  );
}

function verifyCronSecret(req: AuthRequest, cronSecret?: string): boolean {
  if (!cronSecret || !cronSecret.trim()) return false;
  const expectedSecret = cronSecret.trim();
  const authHeader = String(req.headers.authorization || '').trim();
  const xCronHeader = String(req.headers['x-cron-secret'] || '').trim();
  const provided =
    authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : xCronHeader;
  if (!provided) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expectedSecret).digest();
  return crypto.timingSafeEqual(a, b);
}

router.put(
  '/sms/no-reply-archive/settings',
  requireActiveUser,
  async (req: AuthRequest, res: Response) => {
    setSmsNoStoreHeaders(res);
    try {
      const dbUser = req.dbUser!;

      if (!canManageAutoArchiveRole(dbUser.canonicalRole)) {
        return res.status(403).json({ error: 'Forbidden: Director or Manager role required to update auto-archive settings' });
      }

      const { enabled, afterDays, applyNow } = req.body || {};
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        return res.status(400).json({ error: 'enabled must be a boolean' });
      }
      if (afterDays !== undefined) {
        const parsedDays = Number(afterDays);
        if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 30) {
          return res.status(400).json({ error: 'afterDays must be an integer between 1 and 30' });
        }
      }

      const settings = await updateDbNoReplySmsArchiveSettings({
        enabled: typeof enabled === 'boolean' ? enabled : undefined,
        afterDays: afterDays !== undefined ? Number(afterDays) : undefined,
        updatedBy: dbUser.displayName || dbUser.email || 'Agency Admin',
      });

      let autoSweepResult = null;
      if (settings.enabled && applyNow !== false) {
        autoSweepResult = await runAutoArchiveNoReplySmsIfDue({ force: true });
      }

      const summary = await getNoReplySmsArchiveSummary(dbUser);
      return res.json({
        success: true,
        settings: summary.settings,
        autoArchivedCount: autoSweepResult?.archivedCount || 0,
        archivedIds: autoSweepResult?.archivedIds || [],
        summary,
      });
    } catch (err: any) {
      console.error('PUT /api/sms/no-reply-archive/settings error:', err);
      return res.status(500).json({ error: 'Failed to update no-reply SMS auto-archive settings' });
    }
  }
);

const handleCronReconcileSms = async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!verifyCronSecret(req, process.env.CRON_SECRET)) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or missing cron secret' });
    }
    const force = req.query.force === 'true' || req.body?.force === true;
    const report = await reconcileDbContactedFromSms(force);
    return res.json({
      success: true,
      ...report,
      ranAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('Cron /api/cron/reconcile-sms error:', err);
    return res.status(500).json({ error: 'Failed to reconcile SMS lead statuses' });
  }
};

router.get('/cron/reconcile-sms', handleCronReconcileSms);
router.post('/cron/reconcile-sms', handleCronReconcileSms);

router.get('/cron/auto-archive-sms', async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const matchesCronSecret = verifyCronSecret(req, process.env.CRON_SECRET);

    if (!matchesCronSecret) {
      const authUser = await resolveOptionalAuthUser(req);
      if (!authUser?.uid) {
        return res.status(401).json({ error: 'Unauthorized: Missing authentication' });
      }
      const dbUser = await resolveDbUserByAuth(authUser);
      if (
        !dbUser ||
        String(dbUser.status || '').toLowerCase() !== 'active' ||
        !canManageAutoArchiveRole(dbUser.role as string)
      ) {
        return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
      }
    }

    const result = await runAutoArchiveNoReplySmsIfDue({ force: true });
    return res.json({
      success: true,
      archivedCount: result?.archivedCount || 0,
      archivedIds: result?.archivedIds || [],
      ranAt: result?.ranAt || new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('GET /api/cron/auto-archive-sms error:', err);
    return res.status(500).json({ error: 'Failed to execute auto-archive cron sweep' });
  }
});

// ── Sophia AI Analyzer – SMS Swarm Inbox Intelligence ──────────────────
router.get('/sms/analyzer/summary', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;
    const overview = await getSmsConversationAnalyzerOverview({ user: dbUser });
    return res.json(overview);
  } catch (err: any) {
    console.error('GET /api/sms/analyzer/summary error:', err);
    return res.status(500).json({ error: 'Failed to load Sophia SMS analyzer summary' });
  }
});

router.post('/sms/analyzer/run', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;

    const rawMode = String(req.body?.mode || 'new').trim().toLowerCase();
    const mode: 'new' | 'historical' | 'selected' =
      rawMode === 'historical'
        ? 'historical'
        : rawMode === 'selected'
        ? 'selected'
        : 'new';

    const conversationKeys = Array.isArray(req.body?.conversationKeys)
      ? req.body.conversationKeys
          .map((k: unknown) => String(k || '').trim())
          .filter((k: string) => k.length > 0 && k.length <= 160)
      : undefined;

    if (mode === 'selected' && (!conversationKeys || conversationKeys.length === 0)) {
      return res.status(400).json({ error: 'Select at least one conversation to re-analyze.' });
    }

    const force = req.body?.force === true;
    const rawLimit = Number(req.body?.limit);
    const maxConversations = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(rawLimit, 500))
      : 250;

    const report = await runSmsConversationAnalysis({
      user: dbUser,
      mode,
      conversationKeys,
      force,
      maxConversations,
    });
    const overview = await getSmsConversationAnalyzerOverview({ user: dbUser });
    return res.json({ success: true, report, overview });
  } catch (err: any) {
    console.error('POST /api/sms/analyzer/run error:', err);
    return res.status(500).json({ error: 'Failed to run Sophia SMS conversation analysis' });
  }
});

router.get('/sms/analyzer/conversation/:conversationKey', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;

    const conversationKey = decodeURIComponent(String(req.params.conversationKey || '').trim());
    if (!conversationKey || conversationKey.length > 160) {
      return res.status(400).json({ error: 'Valid conversationKey is required' });
    }

    const result = await getSmsConversationAnalysisDetail({
      user: dbUser,
      conversationKey,
    });
    if (result.status === 'not_found') {
      return res.status(404).json({ error: 'Conversation analysis not found' });
    }
    if (result.status === 'forbidden') {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this conversation' });
    }
    return res.json({ analysis: result.analysis });
  } catch (err: any) {
    console.error('GET /api/sms/analyzer/conversation/:conversationKey error:', err);
    return res.status(500).json({ error: 'Failed to load SMS conversation analysis details' });
  }
});
// ──────────────────────────────────────────────────────────────────────

// 1. User Info Endpoint
router.get(['/users/me', '/db/users/me'], requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({
        error: 'Access denied',
        details: 'Your account has not been set up. Contact your administrator for an invitation.',
        code: 'NO_INVITE',
      });
    }
    if (String(dbUser.status || '').toLowerCase() !== 'active') {
      return res.status(403).json({
        error: 'Access denied',
        details: 'Your account is not active.',
        code: 'ACCOUNT_INACTIVE',
      });
    }

    if (dbUser.organizationId == null) {
      return res.status(403).json({
        error: 'Access denied',
        details: 'Your account is not assigned to an organisation.',
        code: 'NO_ORGANIZATION',
      });
    }
    const canonicalRole = normalizeAppRole(dbUser.role) || dbUser.role;
    return res.json({
      role: canonicalRole,
      rawRole: dbUser.role,
      userId: dbUser.id,
      organizationId: Number(dbUser.organizationId),
      displayName: dbUser.displayName,
      status: dbUser.status,
    });
  } catch (error) {
    console.error('GET /users/me error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Team Performance endpoint with proper authentication and authorization
router.get('/team/performance', requireActiveUser, requirePermission('team.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;

    const period = (req.query.period as string) || 'This Month';
    const performance = await getDbTeamPerformance(period, dbUser.organizationId);

    return res.json({
      success: true,
      performance,
      period,
      currentUser: {
        id: dbUser.id,
        displayName: dbUser.displayName,
        role: dbUser.role,
        canonicalRole: dbUser.canonicalRole,
      },
    });
  } catch (error: any) {
    console.error('Team performance API error:', error);
    return res.status(500).json({ error: 'Failed to fetch team performance' });
  }
});

// 1b. Database Diagnostic (Admin / Operations only; redacted host/credentials)
router.get(
  '/debug/db-diagnostic',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'OPERATIONS_ANALYST'),
  async (req: AuthRequest, res: Response) => {
    try {
      const dbUser = req.dbUser!;
      const details = getDatabaseDetails();
      const orgLeads = await getDbLeads({ organizationId: dbUser.organizationId, limit: 10000 });
      const smsDiagnostics = await getDbSmsDiagnostics().catch(() => ({ error: 'unavailable' }));
      return res.json({
        databaseConfigured: details.configured,
        databaseProvider: details.provider,
        databaseConnection: details.configured ? 'SUCCESS' : 'FAIL',
        leadTableExists: true,
        totalDatabaseLeads: orgLeads.length,
        smsDiagnostics,
      });
    } catch (err: any) {
      return res.status(500).json({ error: 'Database diagnostic failed' });
    }
  }
);

// Database Connection Details Endpoint (Admin / Operations only; redacted host/credentials)
router.get(
  '/database/details',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'OPERATIONS_ANALYST'),
  async (_req: AuthRequest, res: Response) => {
    try {
      const details = getDatabaseDetails();
      const health = await getDbSystemHealth();
      return res.json({
        success: true,
        details: { configured: details.configured, provider: details.provider },
        health: health.services.cloudSqlPostgres,
      });
    } catch (err: any) {
      return res.status(500).json({ error: 'Failed to inspect database details' });
    }
  }
);

router.get(
  '/db-details',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'OPERATIONS_ANALYST'),
  async (_req: AuthRequest, res: Response) => {
    try {
      const details = getDatabaseDetails();
      const health = await getDbSystemHealth();
      return res.json({
        success: true,
        details: { configured: details.configured, provider: details.provider },
        health: health.services.cloudSqlPostgres,
      });
    } catch (err: any) {
      return res.status(500).json({ error: 'Failed to inspect database details' });
    }
  }
);

// 2. Leads: List & Search (Authenticated + Org-Scoped + Role-Scoped)
router.get('/leads', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const { search, status, niche, city, isHotTarget, limit, offset } = req.query;
    const assignedUserIdFilter = isRestrictedSalesRole(dbUser.canonicalRole)
      ? dbUser.id
      : undefined;

    if (!process.env.NODE_TEST_CONTEXT) {
      await runAutoArchiveNoReplySmsIfDue().catch(() => null);
    }

    // MCA-026: server-side pagination/filtering with a true total.
    // page/pageSize are preferred; limit/offset remain supported.
    const pageSizeRaw = Number(req.query.pageSize || limit || 0);
    const pageRaw = Number(req.query.page || 0);
    const pageSize = pageSizeRaw > 0 ? Math.min(Math.floor(pageSizeRaw), 1000) : undefined;
    const page = pageRaw > 0 ? Math.floor(pageRaw) : undefined;
    const effectiveOffset =
      offset !== undefined ? Number(offset) : page && pageSize ? (page - 1) * pageSize : undefined;
    const filterParams = {
      search: search ? String(search) : undefined,
      status: status ? String(status) : undefined,
      niche: niche ? String(niche) : undefined,
      city: city ? String(city) : undefined,
      isHotTarget: isHotTarget === 'true',
      assignedUserId: assignedUserIdFilter,
      organizationId: dbUser.organizationId,
    };
    const [leads, total] = await Promise.all([
      getDbLeads({ ...filterParams, limit: pageSize, offset: effectiveOffset }),
      getDbLeadsCount(filterParams),
    ]);
    return res.json({
      leads,
      total,
      page: page ?? (pageSize ? Math.floor((effectiveOffset || 0) / pageSize) + 1 : 1),
      pageSize: pageSize ?? leads.length,
      totalPages: pageSize ? Math.max(1, Math.ceil(total / pageSize)) : 1,
    });
  } catch (err: any) {
    console.error('API /leads error:', err);
    return res.status(500).json({ error: 'Failed to fetch leads' });
  }
});

// Leads count diagnostics: explains DB total vs UI visible (soft-deleted etc.)
router.get('/leads/count-diagnostics', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const diagnostics = await getDbLeadsCountDiagnostics(dbUser.organizationId);
    return res.json({ success: true, diagnostics });
  } catch (err: any) {
    console.error('API /leads/count-diagnostics error:', err);
    return res.status(500).json({ error: 'Failed to load leads count diagnostics' });
  }
});

// 3. Leads: Check Duplicates across caller's agency database
router.post('/leads/check-duplicate', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const body = req.body || {};
    const result = await checkLeadDuplicate({
      leadId: body.leadId || body.lead_id,
      ccbLicenseNumber: body.ccbLicenseNumber || body.ccb_license_number,
      businessName: body.businessName || body.business_name || '',
      phone: body.phone,
      phoneE164: body.phoneE164 || body.phone_e164,
      email: body.email,
      website: body.website,
      googleMapsUrl: body.googleMapsUrl || body.google_maps_url,
      googlePlaceId: body.googlePlaceId || body.google_place_id,
      address: body.address,
      city: body.city,
      state: body.state || body.stateRegion,
      postalCode: body.postalCode || body.postal_code,
      excludeId: body.excludeId,
      organizationId: dbUser.organizationId,
    });
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ error: 'Duplicate check failed' });
  }
});

// 3b. Leads: Dry-Run Duplicate Audit Report across caller's agency
router.get(
  '/leads/duplicates/report',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST'),
  async (req: AuthRequest, res: Response) => {
    try {
      const report = await generateDbDuplicateReport(req.dbUser!.organizationId);
      return res.json({ success: true, report });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to generate duplicate report' });
    }
  }
);

// 3c. Leads: List Reversible Duplicate Cleanup Backups
router.get(
  '/leads/duplicates/backups',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST'),
  async (req: AuthRequest, res: Response) => {
    try {
      const backups = await listDbDuplicateBackups(req.dbUser!.organizationId);
      return res.json({ success: true, backups });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to list duplicate backups' });
    }
  }
);

// 3d. Leads: Execute Transactional Backup + Consolidation + Cleanup
router.post(
  '/leads/duplicates/cleanup',
  requireActiveUser,
  requirePermission('leads.delete'),
  async (req: AuthRequest, res: Response) => {
    try {
      const dbUser = req.dbUser!;
      const { groupKeys } = req.body || {};
      const result = await executeDbDuplicateCleanup({
        executedBy: dbUser.displayName || dbUser.email || 'Agency Admin',
        groupKeys: Array.isArray(groupKeys) ? groupKeys : undefined,
        organizationId: dbUser.organizationId,
      });
      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to consolidate duplicate leads' });
    }
  }
);

// 3e. Leads: Rollback / Restore a Duplicate Cleanup Backup Batch
router.post(
  '/leads/duplicates/restore',
  requireActiveUser,
  requirePermission('leads.delete'),
  async (req: AuthRequest, res: Response) => {
    try {
      const { batchId } = req.body || {};
      if (!batchId || typeof batchId !== 'string') {
        return res.status(400).json({ success: false, error: 'batchId is required' });
      }
      const result: any = await restoreDbDuplicateCleanup(batchId, req.dbUser!.organizationId);
      return res.status(result.status || (result.success ? 200 : 400)).json(result);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to restore duplicate cleanup batch' });
    }
  }
);

// 3f. Leads: Manually Merge a Specific Duplicate Pair (with full reversible backup)
router.post(
  '/leads/duplicates/merge-pair',
  requireActiveUser,
  requirePermission('leads.delete'),
  async (req: AuthRequest, res: Response) => {
    try {
      const dbUser = req.dbUser!;
      const primaryId = Number(req.body?.primaryId);
      const duplicateId = Number(req.body?.duplicateId);
      if (!Number.isFinite(primaryId) || !Number.isFinite(duplicateId) || primaryId === duplicateId) {
        return res.status(400).json({ success: false, error: 'Valid distinct numeric primaryId and duplicateId are required' });
      }

      const result: any = await mergeDbDuplicatePair({
        primaryId,
        duplicateId,
        executedBy: dbUser.displayName || dbUser.email || 'Agency Admin',
        organizationId: dbUser.organizationId,
      });
      return res.status(result.status || (result.success ? 200 : 400)).json(result);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to merge duplicate pair' });
    }
  }
);

// 3g. Leads: Dismiss a Possible-Duplicate Pair as Distinct Businesses
router.post(
  '/leads/duplicates/dismiss-pair',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST'),
  async (req: AuthRequest, res: Response) => {
    try {
      const dbUser = req.dbUser!;
      const leadAId = Number(req.body?.leadAId);
      const leadBId = Number(req.body?.leadBId);
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
      if (!Number.isFinite(leadAId) || !Number.isFinite(leadBId) || leadAId === leadBId) {
        return res.status(400).json({ success: false, error: 'Valid distinct numeric leadAId and leadBId are required' });
      }

      const [leadA, leadB] = await Promise.all([
        getDbLeadById(leadAId),
        getDbLeadById(leadBId),
      ]);
      if (!leadA || !leadB) {
        return res.status(404).json({ success: false, error: 'One or both leads not found' });
      }
      if (!canUserAccessLead(dbUser, leadA) || !canUserAccessLead(dbUser, leadB)) {
        return res.status(403).json({ success: false, error: 'Forbidden: Cross-organization lead pair denied' });
      }

      const result: any = await dismissDbPossibleDuplicatePair({
        leadAId,
        leadBId,
        reason,
        dismissedBy: dbUser.displayName || dbUser.email || 'Agency Admin',
        organizationId: dbUser.organizationId,
      });
      return res.status(result.status || (result.success ? 200 : 400)).json(result);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to dismiss duplicate pair' });
    }
  }
);

// 3h. Leads: Unlink Wrong Google Maps URL & Place ID from a Lead
router.post(
  '/leads/duplicates/unlink-maps',
  requireActiveUser,
  requirePermission('leads.delete'),
  async (req: AuthRequest, res: Response) => {
    try {
      const dbUser = req.dbUser!;
      const leadId = Number(req.body?.leadId);
      if (!Number.isFinite(leadId)) {
        return res.status(400).json({ success: false, error: 'Valid numeric leadId is required' });
      }

      const result: any = await unlinkDbMismatchedMapsUrl({
        leadId,
        executedBy: dbUser.displayName || dbUser.email || 'Agency Admin',
        organizationId: dbUser.organizationId,
      });
      return res.status(result.status || (result.success ? 200 : 400)).json(result);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to unlink Google Maps link' });
    }
  }
);

// 4. Leads: Batch Import (authenticated, org-scoped, server-side dedup enforced)
router.post('/leads/batch-import', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const { rows, meta, allowPossibleRowIndices, allowPossible } = req.body || {};
    if (!Array.isArray(rows)) {
      return res.status(400).json({ error: 'rows must be an array' });
    }

    const sanitizedRows = isRestrictedSalesRole(dbUser.canonicalRole)
      ? rows.map((r: any) => ({
          ...(r && typeof r === 'object' ? r : {}),
          assignedUserId: dbUser.id,
          owner: dbUser.displayName,
        }))
      : rows;

    if (await contactCapBlocked(req, res, sanitizedRows.length)) return;

    const result = await batchImportDbLeads(sanitizedRows, {
      fileName: meta?.fileName || 'upload.csv',
      importedBy: dbUser.displayName || dbUser.email,
      allowPossibleRowIndices: Array.isArray(allowPossibleRowIndices)
        ? allowPossibleRowIndices
        : meta?.allowPossibleRowIndices,
      allowPossible: Boolean(allowPossible ?? meta?.allowPossible),
      organizationId: dbUser.organizationId,
    });
    // MCA-028: meter actually-inserted contacts, idempotent per lead id.
    await meterContactsCreated({
      organizationId: dbUser.organizationId,
      leadIds: (result.leads || []).map((l: any) => l.id).filter((id: any) => id != null),
      actor: auditActorFromRequest(req),
    });
    return res.json({
      success: result.success,
      validCount: result.validCount,
      insertedCount: result.insertedCount,
      skippedCount: result.skippedCount,
      mergedCount: result.mergedCount,
      duplicatesCount: result.duplicatesCount,
      skippedConfirmedCount: result.skippedConfirmedCount,
      possibleDuplicatesCount: result.possibleDuplicatesCount,
      failedCount: result.failedCount || 0,
      leads: result.leads || [],
      mergedLeads: result.mergedLeads || [],
      skippedDuplicates: result.skippedDuplicates || [],
      possibleDuplicates: result.possibleDuplicates || [],
      failures: result.failures || [],
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to import leads' });
  }
});

// 5. Leads: Get by ID
router.get('/leads/:id', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const lead = await getDbLeadById(req.params.id);
    if (!lead) {
      return res.status(404).json({ error: 'Lead not found' });
    }
    if (!canUserAccessLead(dbUser, lead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }
    return res.json({ lead });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to load lead' });
  }
});

// 6. Leads: Create (blocks duplicates with HTTP 409 Conflict + existing Serial No.)
router.post('/leads', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const body: any = { ...(req.body || {}) };
    delete body.organizationId;
    delete body.organization_id;

    let assignment = undefined;
    const salesRoles = ['SDR', 'ACCOUNT_EXECUTIVE', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'];
    if (salesRoles.includes(dbUser.canonicalRole)) {
      assignment = {
        userId: dbUser.id,
        displayName: dbUser.displayName,
        role: dbUser.role,
      };
    }

    if (hasYelpUrlField(body)) {
      const yelpCheck = validateYelpUrl(resolveYelpUrlAlias(body));
      if (!yelpCheck.valid) {
        return res.status(400).json({
          success: false,
          error: yelpCheck.error,
        });
      }
      body.yelp_url = yelpCheck.normalized ?? null;
    }

    if (await contactCapBlocked(req, res, 1)) return;

    const allowPossibleDuplicate = body?.allowPossibleDuplicate === true;
    const lead: any = await createDbLead(body, assignment, {
      allowPossibleDuplicate,
      organizationId: dbUser.organizationId,
    });

    if (lead?._duplicate) {
      return res.status(409).json({
        success: false,
        duplicate: true,
        classification: lead.classification,
        matchReason: lead.matchReason,
        matchedFields: lead.matchedFields,
        serialNo: lead.serialNo,
        existingLead: lead.existingLead,
        possibleMatches: lead.possibleMatches || [],
        error: `Duplicate lead detected (${lead.matchReason}). Existing Serial No.: ${lead.serialNo}`,
      });
    }

    if (lead._dbSource === 'failed') {
      return res.status(500).json({
        success: false,
        error: lead._error || 'Failed to persist lead to Neon database',
      });
    }
    // MCA-028: meter the created contact (idempotent per lead id).
    if (lead.id != null) {
      await meterContactCreated({
        organizationId: dbUser.organizationId,
        leadId: lead.id,
        actor: auditActorFromRequest(req),
      });
    }
    if (lead._dbSource === 'memory_only') {
      return res.status(200).json({
        success: false,
        warning: 'Lead held in memory only; database is not configured.',
        lead,
      });
    }
    return res.status(201).json({ success: true, lead });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to create lead' });
  }
});

// 6b. Leads: Bulk Create (authenticated, org-scoped, strictly deduplicated)
router.post('/leads/bulk', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const { leads } = req.body || {};
    if (!Array.isArray(leads)) {
      return res.status(400).json({ error: 'leads must be an array' });
    }
    const sanitizedLeads = isRestrictedSalesRole(dbUser.canonicalRole)
      ? leads.map((l: any) => ({
          ...(l && typeof l === 'object' ? l : {}),
          assignedUserId: dbUser.id,
          owner: dbUser.displayName,
        }))
      : leads;
    if (await contactCapBlocked(req, res, sanitizedLeads.length)) return;
    const result = await bulkSaveNewDbLeads(sanitizedLeads, dbUser.organizationId);
    await meterContactsCreated({
      organizationId: dbUser.organizationId,
      leadIds: (result.leads || []).map((l: any) => l.id).filter((id: any) => id != null),
      actor: auditActorFromRequest(req),
    });
    return res.status(200).json({
      success: result.success,
      insertedCount: result.insertedCount,
      skippedCount: result.skippedCount,
      mergedCount: result.mergedCount,
      duplicatesCount: result.duplicatesCount,
      mergedLeads: result.mergedLeads,
      skippedDuplicates: result.skippedDuplicates,
      possibleDuplicates: result.possibleDuplicates,
      leads: result.leads,
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to bulk create leads' });
  }
});

// 6c. Leads: Bulk Reassign
router.post(
  '/leads/reassign-bulk',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'SALES_MANAGER'),
  async (req: AuthRequest, res: Response) => {
    try {
      const dbUser = req.dbUser!;
      const { leadIds, targetMemberId } = req.body || {};
      if (!Array.isArray(leadIds) || leadIds.length === 0 || !targetMemberId) {
        return res.status(400).json({ error: 'leadIds array and targetMemberId are required' });
      }

      // Verify every lead belongs to caller organization
      for (const leadId of leadIds) {
        const existingLead = await getDbLeadById(leadId);
        if (!existingLead) {
          return res.status(404).json({ error: `Lead not found (ID: ${leadId})` });
        }
        if (!canUserAccessLead(dbUser, existingLead)) {
          return res.status(403).json({ error: 'Forbidden: Cross-organization lead reassignment denied' });
        }
      }

      let assignmentUpdate: any;

      if (String(targetMemberId).toUpperCase() === 'SOPHIA') {
        assignmentUpdate = {
          assigned_user: {
            id: null,
            firstName: 'Sophia',
            role: 'AI_SALES_REP',
          },
        };
      } else {
        const targetUserResult = await db
          .select({
            id: schema.users.id,
            firstName: schema.users.firstName,
            displayName: schema.users.displayName,
            role: schema.users.role,
            organizationId: schema.users.organizationId,
          })
          .from(schema.users)
          .where(eq(schema.users.id, Number(targetMemberId)))
          .limit(1);

        if (targetUserResult.length === 0) {
          return res.status(400).json({ error: 'Target user not found' });
        }

        const targetUser = targetUserResult[0];
        if (Number(targetUser.organizationId ?? 1) !== dbUser.organizationId) {
          return res.status(403).json({ error: 'Forbidden: Cannot reassign leads to a user in another agency' });
        }

        const targetCanonicalRole = normalizeAppRole(targetUser.role as string) || targetUser.role;
        assignmentUpdate = {
          assigned_user: {
            id: targetUser.id,
            firstName: targetUser.firstName || targetUser.displayName,
            role: targetCanonicalRole,
          },
        };
      }

      for (const leadId of leadIds) {
        await updateDbLead(leadId, assignmentUpdate);
      }

      return res.status(200).json({ success: true });
    } catch (err: any) {
      console.error('Bulk reassign error:', err);
      return res.status(500).json({ error: 'Bulk reassign failed' });
    }
  }
);

// 7. Leads: Update - Requires active user + access check + strips privileged fields
router.put('/leads/:id', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const existingLead = await getDbLeadById(req.params.id);
    if (!existingLead) {
      return res.status(404).json({ error: `Lead not found (ID: ${req.params.id})` });
    }
    if (!canUserAccessLead(dbUser, existingLead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }

    const {
      assigned_to_id,
      assigned_user,
      organizationId: _ignoredOrgId,
      organization_id: _ignoredOrgSnake,
      userId: _ignoredUserId,
      role: _ignoredRole,
      id: _ignoredId,
      deletedAt: _ignoredDeletedAt,
      deleted_at: _ignoredDeletedSnake,
      ...otherUpdates
    } = req.body || {};
    const updates: any = { ...otherUpdates };

    if (hasYelpUrlField(updates)) {
      const yelpCheck = validateYelpUrl(resolveYelpUrlAlias(updates));
      if (!yelpCheck.valid) {
        return res.status(400).json({ error: yelpCheck.error });
      }
      updates.yelp_url = yelpCheck.normalized ?? null;
    }

    if (assigned_to_id !== undefined || assigned_user !== undefined) {
      let targetUserId: number | null = null;
      let targetFirstName: string | null = null;
      let targetRole: string | null = null;

      if (assigned_to_id === 'SOPHIA' || (assigned_user && assigned_user.firstName === 'Sophia')) {
        if (!canAssignSophia(dbUser.canonicalRole)) {
          return res.status(403).json({ error: 'Unauthorized to assign leads to Sophia.' });
        }
        targetFirstName = 'Sophia';
        targetRole = 'AI_SALES_REP';
      } else {
        const userId = Number(assigned_to_id || assigned_user?.id);
        if (isNaN(userId)) {
          return res.status(400).json({ error: 'Invalid assignment target ID' });
        }
        if (!['AGENCY_DIRECTOR', 'SALES_MANAGER'].includes(dbUser.canonicalRole)) {
          return res.status(403).json({ error: 'Unauthorized to reassign leads.' });
        }

        const [targetUser] = await db
          .select({
            id: schema.users.id,
            firstName: schema.users.firstName,
            displayName: schema.users.displayName,
            role: schema.users.role,
            organizationId: schema.users.organizationId,
          })
          .from(schema.users)
          .where(eq(schema.users.id, userId))
          .limit(1);

        if (!targetUser) {
          return res.status(400).json({ error: 'Target user not found' });
        }
        if (Number(targetUser.organizationId ?? 1) !== dbUser.organizationId) {
          return res.status(403).json({ error: 'Forbidden: Cross-organization user assignment denied' });
        }

        targetUserId = targetUser.id;
        targetFirstName = targetUser.firstName || targetUser.displayName;
        targetRole = normalizeAppRole(targetUser.role as string) || targetUser.role;
      }

      updates.assigned_user = {
        id: targetUserId,
        firstName: targetFirstName,
        role: targetRole,
      };
    }

    const updated = await updateDbLead(req.params.id, updates, {
      allowPossibleDuplicate: req.body?.allowPossibleDuplicate === true,
    });
    return res.json({ lead: updated });
  } catch (err: any) {
    if (err instanceof LeadDuplicateConflictError) {
      return res.status(409).json({
        success: false,
        duplicate: true,
        classification: err.classification,
        matchReason: err.matchReason,
        matchedFields: err.matchedFields,
        serialNo: err.serialNo,
        existingLead: err.existingLead,
        possibleMatches: err.possibleMatches,
        error: err.message,
      });
    }
    console.error('PUT /leads/:id error:', err);
    return res.status(500).json({ error: 'Failed to update lead' });
  }
});

// 8. Leads: Bulk Delete / Archive (Multi-Page Selection & Per-Record Authorization Validation)
router.post('/leads/bulk-delete', requireActiveUser, requirePermission('leads.delete'), async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;

    const { leadIds, pageContext } = req.body || {};
    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      return res.status(400).json({
        success: false,
        partialSuccess: false,
        deletedCount: 0,
        failedCount: 0,
        deletedIds: [],
        failedIds: [],
        error: 'leadIds must be a non-empty array of selected lead IDs.',
      });
    }

    if (leadIds.length > 5000) {
      return res.status(400).json({
        success: false,
        partialSuccess: false,
        deletedCount: 0,
        failedCount: leadIds.length,
        deletedIds: [],
        failedIds: [],
        error: 'Too many lead IDs submitted in a single bulk deletion request (max 5000).',
      });
    }

    const soft = req.query.soft !== 'false';
    const result = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds,
      dbUser,
      pageContext: pageContext && typeof pageContext === 'object' ? pageContext : undefined,
      softDelete: soft,
    });

    await recordAudit(getAuditStore(), {
      organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
      action: 'lead.bulk_delete', resourceType: 'lead',
      resourceId: `bulk:${leadIds.length}`,
      outcome: result.success ? 'success' : 'error',
      newData: { deletedCount: result.deletedCount, failedCount: result.failedCount, soft },
    });
    return res.status(result.status).json({
      success: result.success,
      partialSuccess: result.partialSuccess,
      deletedCount: result.deletedCount,
      failedCount: result.failedCount,
      deletedIds: result.deletedIds,
      failedIds: result.failedIds,
      unauthorizedIds: result.unauthorizedIds,
      notFoundIds: result.notFoundIds,
      invalidIds: result.invalidIds,
      error: result.error,
    });
  } catch (err: any) {
    console.error('POST /leads/bulk-delete error:', err);
    return res.status(500).json({
      success: false,
      partialSuccess: false,
      deletedCount: 0,
      failedCount: 0,
      deletedIds: [],
      failedIds: [],
      error: err.message,
    });
  }
});

// 8a. Leads: Bulk Stage Update (Atomic batch update replacing N sequential PUTs)
router.post('/leads/bulk-stage', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;

    const { leadIds, stage, reason } = req.body || {};
    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      return res.status(400).json({
        success: false,
        partialSuccess: false,
        updatedCount: 0,
        failedCount: 0,
        updatedIds: [],
        failedIds: [],
        error: 'leadIds must be a non-empty array of selected lead IDs.',
      });
    }

    if (leadIds.length > 5000) {
      return res.status(400).json({
        success: false,
        partialSuccess: false,
        updatedCount: 0,
        failedCount: leadIds.length,
        updatedIds: [],
        failedIds: [],
        error: 'Too many lead IDs submitted in a single bulk stage update request (max 5000).',
      });
    }

    const normalizedStage = normalizePipelineStageInput(stage);
    if (!normalizedStage) {
      return res.status(400).json({
        success: false,
        partialSuccess: false,
        updatedCount: 0,
        failedCount: leadIds.length,
        updatedIds: [],
        failedIds: leadIds.map((id: any) => String(id)),
        error: 'Invalid pipeline stage.',
      });
    }

    const result = await bulkUpdateDbLeadStage({
      leadIds,
      stage: normalizedStage,
      dbUser,
      changedBy: dbUser.displayName || 'Agency User',
      changeSource: 'User',
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'Bulk stage update',
    });

    return res.status(result.status).json({
      success: result.success,
      partialSuccess: result.partialSuccess,
      stage: result.stage,
      updatedCount: result.updatedCount,
      failedCount: result.failedCount,
      updatedIds: result.updatedIds,
      failedIds: result.failedIds,
      unauthorizedIds: result.unauthorizedIds,
      notFoundIds: result.notFoundIds,
      invalidIds: result.invalidIds,
      error: result.error,
    });
  } catch (err: any) {
    console.error('POST /leads/bulk-stage error:', err);
    return res.status(500).json({
      success: false,
      partialSuccess: false,
      updatedCount: 0,
      failedCount: 0,
      updatedIds: [],
      failedIds: [],
      error: err.message,
    });
  }
});

// 8b. Leads: Delete / Archive
router.delete('/leads/:id', requireActiveUser, requirePermission('leads.delete'), async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const existingLead = await getDbLeadById(req.params.id);
    if (!existingLead) {
      return res.status(404).json({ error: `Lead not found (ID: ${req.params.id})` });
    }
    if (!canUserAccessLead(dbUser, existingLead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }

    const soft = req.query.soft !== 'false';
    const deleted = await archiveOrDeleteDbLead(req.params.id, soft);
    await recordAudit(getAuditStore(), {
      organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
      action: 'lead.delete', resourceType: 'lead', resourceId: String(req.params.id),
      newData: { soft },
    });
    return res.json({ success: true, lead: deleted });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to delete lead' });
  }
});

// 8b. Leads: DELETE ALL - organisation-scoped wipe (AGENCY_DIRECTOR only).
// Truncate is refused: it cannot be scoped to one tenant.
router.delete(
  '/leads',
  requireActiveUser,
  requirePermission('leads.delete'),
  // Org-wide wipe stays director-only on top of leads.delete.
  requireRoles('AGENCY_DIRECTOR'),
  async (req: AuthRequest, res: Response) => {
    try {
      if (req.query.method === 'truncate') {
        const refused = await truncateAllLeads();
        return res.status(refused.status || 400).json(refused);
      }
      const result = await deleteAllDbLeads(req.dbUser!.organizationId);
      await recordAudit(getAuditStore(), {
        organizationId: req.dbUser!.organizationId, ...auditActorFromRequest(req),
        action: 'lead.delete_all', resourceType: 'lead', resourceId: 'all',
        outcome: result.success ? 'success' : 'error',
        newData: { deletedCount: (result as any).deletedCount ?? null },
      });
      return res
        .status(result.success ? 200 : (result as any).status || 500)
        .json(result);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to delete leads' });
    }
  }
);

// 9. Lead Notes: Add
router.post('/leads/:id/notes', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const lead = await getDbLeadById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!canUserAccessLead(dbUser, lead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }
    const note = await addDbLeadNote(req.params.id, {
      ...(req.body || {}),
      authorUserId: dbUser.id,
      author: dbUser.displayName,
      organizationId: dbUser.organizationId,
    });
    return res.status(201).json({ note });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to add note' });
  }
});

// 10. Notes: Delete
router.delete('/notes/:id', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const noteId = Number(req.params.id);
    if (!Number.isInteger(noteId) || noteId <= 0) {
      return res.status(400).json({ error: 'Valid numeric note id is required' });
    }
    const result = await deleteDbLeadNote(noteId, req.dbUser!);
    if (!result.success) {
      return res.status(result.status || 403).json({ error: result.error || 'Failed to delete note' });
    }
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to delete note' });
  }
});

// 11. Lead Calls: Log
router.post('/leads/:id/calls', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const lead = await getDbLeadById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!canUserAccessLead(dbUser, lead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }
    const call = await addDbLeadCall(req.params.id, {
      ...(req.body || {}),
      organizationId: dbUser.organizationId,
      userId: dbUser.id,
    });
    return res.status(201).json({ call });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to log call' });
  }
});

// 12. Lead Emails: Log
router.post('/leads/:id/emails', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const lead = await getDbLeadById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!canUserAccessLead(dbUser, lead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }
    const email = await addDbLeadEmail(req.params.id, {
      ...(req.body || {}),
      organizationId: dbUser.organizationId,
    });
    return res.status(201).json({ email });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to log email' });
  }
});

// 12b. Lead: auto-advance New Lead -> Contacted after any outreach
router.post('/leads/:id/contacted', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const lead = await getDbLeadById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!canUserAccessLead(dbUser, lead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }
    const result = await markDbLeadContacted(req.params.id, {
      channel: req.body?.channel,
      reason: req.body?.reason,
    });
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to update contacted status' });
  }
});

// 13. Lead SMS: Log
router.post('/leads/:id/sms', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const leadParam = String(req.params.id || '').trim();
    const messageText = String(req.body?.message || '').trim();
    const mediaUrls = normalizeSmsMediaList(
      req.body?.mediaUrls ?? req.body?.media_urls ?? req.body?.media
    );
    if (!leadParam || (!messageText && mediaUrls.length === 0)) {
      return res.status(400).json({ error: 'Valid lead id and SMS message or media attachment are required' });
    }

    if (isUnlinkedLeadRef(leadParam)) {
      if (isRestrictedSalesRole(dbUser.canonicalRole)) {
        return res.status(403).json({ error: 'Forbidden: Restricted roles cannot post SMS to unlinked threads' });
      }
    } else {
      const lead = await getDbLeadById(leadParam);
      if (!lead) {
        return res.status(404).json({ error: 'Lead not found' });
      }
      if (!canUserAccessLead(dbUser, lead)) {
        return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
      }
    }

    const sms = await addDbLeadSms(leadParam, {
      ...(req.body || {}),
      message: messageText,
      ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
      organizationId: dbUser.organizationId,
      user: dbUser,
    });
    return res.status(201).json({ sms });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to log SMS message' });
  }
});

// 14. Lead Tasks: Schedule
router.post('/leads/:id/tasks', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const lead = await getDbLeadById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!canUserAccessLead(dbUser, lead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }
    const task = await addDbLeadTask(req.params.id, {
      ...(req.body || {}),
      organizationId: dbUser.organizationId,
    });
    return res.status(201).json({ task });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to schedule task' });
  }
});

// 15. Convert Lead to Client (Transactional)
router.post('/leads/:id/convert-client', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const lead = await getDbLeadById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!canUserAccessLead(dbUser, lead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }
    const client = await convertDbLeadToClient(req.params.id, {
      ...(req.body || {}),
      organizationId: dbUser.organizationId,
    });
    return res.status(201).json({ client });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to convert lead to client' });
  }
});

// 16. Clients: List
router.get('/clients', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const clients = await getDbClients(req.dbUser!.organizationId);
    return res.json({ clients, total: clients.length });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to list clients' });
  }
});

// 17. Dashboard Metrics
router.get('/dashboard/metrics', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const metrics = await getDbDashboardMetrics({
      organizationId: dbUser.organizationId,
      restrictedUserId: isRestrictedSalesRole(dbUser.canonicalRole) ? dbUser.id : undefined,
    });
    return res.json(metrics);
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to load dashboard metrics' });
  }
});

// 18. Activities Feed
router.get('/activities', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.dbUser!;
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const leadId = req.query.leadId ? String(req.query.leadId).trim() : undefined;
    if (leadId) {
      const lead = await getDbLeadById(leadId);
      if (lead && !canUserAccessLead(dbUser, lead)) {
        return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
      }
    }
    const activities = await getDbActivities(Number.isFinite(limit) ? limit : 50, leadId, {
      organizationId: dbUser.organizationId,
      restrictedUserId: isRestrictedSalesRole(dbUser.canonicalRole) ? dbUser.id : undefined,
    });
    return res.json({ activities });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to load activities' });
  }
});

// 19. Audit Logs
router.get(
  '/audit-logs',
  requireActiveUser,
  requirePermission('audit.read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 100;
      // MCA-010: filtered, paginated, org-scoped audit read.
      const result = await getAuditStore().list(req.dbUser!.organizationId, {
        action: req.query.action ? String(req.query.action) : undefined,
        resourceType: req.query.resourceType ? String(req.query.resourceType) : undefined,
        resourceId: req.query.resourceId ? String(req.query.resourceId) : undefined,
        limit: Number.isFinite(limit) ? limit : 100,
        offset: req.query.offset ? Number(req.query.offset) : undefined,
      });
      return res.json({ logs: result.entries, entries: result.entries, total: result.total });
    } catch (err: any) {
      return res.status(500).json({ error: 'Failed to load audit logs' });
    }
  }
);

// 20. Agency Settings
router.get('/settings/agency', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    // Org-scoped (MCA-030): a new org never sees legacy org settings.
    const settings = await getDbAgencySettings(req.dbUser!.organizationId);
    return res.json({ settings });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch agency settings' });
  }
});

router.put(
  '/settings/agency',
  requireActiveUser,
  requirePermission('settings.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const updated = await updateDbAgencySettings(req.dbUser!.organizationId, req.body);
      return res.json({ settings: updated });
    } catch (err: any) {
      return res.status(500).json({ error: 'Failed to update agency settings' });
    }
  }
);

// 21. Google Sheet Fetch Proxy & Parser (Authenticated + Strict Google Docs Host SSRF Guard)
router.post('/import/google-sheet', requireActiveUser, async (req: AuthRequest, res: Response) => {
  try {
    const { url, sheetId } = req.body || {};
    if (!url && !sheetId) {
      return res.status(400).json({ error: 'Google Sheet URL or Spreadsheet ID is required' });
    }

    let id = sheetId ? String(sheetId).trim() : '';
    let gid = '0';

    if (url) {
      const rawUrl = String(url).trim();
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return res.status(400).json({ error: 'Invalid Google Sheets URL' });
      }
      if (
        parsedUrl.protocol !== 'https:' ||
        parsedUrl.hostname.toLowerCase() !== 'docs.google.com' ||
        isPrivateOrRestrictedHostname(parsedUrl.hostname)
      ) {
        return res.status(400).json({
          error: 'Only HTTPS docs.google.com spreadsheet URLs are permitted',
        });
      }
      const match = parsedUrl.pathname.match(/^\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
      if (!match) {
        return res.status(400).json({ error: 'URL must reference a valid Google Spreadsheet ID' });
      }
      id = match[1];

      const gidMatch = rawUrl.match(/[#&?]gid=([0-9]+)/);
      if (gidMatch) {
        gid = gidMatch[1];
      }
    }

    if (!/^[a-zA-Z0-9-_]+$/.test(id) || !/^[0-9]+$/.test(gid)) {
      return res.status(400).json({ error: 'Invalid Google Spreadsheet ID format' });
    }

    const exportUrl = `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`;

    const fetchResponse = await fetch(exportUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(12_000),
    });

    if (fetchResponse.status >= 300 && fetchResponse.status < 400) {
      return res.status(403).json({
        error:
          'Google Sheet requires login or redirected externally. Please set permissions to "Anyone with the link can view" (Viewer), or export as CSV/XLSX and upload.',
      });
    }

    if (!fetchResponse.ok) {
      return res.status(400).json({
        error: `Could not access Google Sheet (HTTP ${fetchResponse.status}). Please make sure the sheet is shared as "Anyone with the link can view".`,
      });
    }

    const text = await fetchResponse.text();

    if (
      text.includes('<!DOCTYPE html>') ||
      text.includes('<html') ||
      text.includes('accounts.google.com')
    ) {
      return res.status(403).json({
        error:
          'Google Sheet requires login. Please set permissions to "Anyone with the link can view" (Viewer), or export as CSV/XLSX and upload.',
      });
    }

    return res.json({ success: true, csvText: text, spreadsheetId: id });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch Google Sheet' });
  }
});

// ==========================================
// USER MANAGEMENT & INVITE FLOW
// ==========================================

// POST /api/users/invite - Create a new user invite (legacy alias of
// POST /api/team/invite; same team.manage gate, seat cap and guards
// via teamService so the old path cannot bypass them).
router.post(
  '/users/invite',
  requireActiveUser,
  requirePermission('team.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const inviter = req.dbUser!;
      const { email, firstName, lastName, role } = req.body || {};
      if (!email || !firstName || !role) {
        return res.status(400).json({ error: 'Email, first name, and role are required' });
      }
      const result = await inviteMember({
        organizationId: inviter.organizationId,
        actor: { userId: inviter.id, email: inviter.email, role: inviter.canonicalRole },
        ctx: { ip: req.ip || null, userAgent: req.headers['user-agent'] || null },
        input: { email, firstName, lastName, role },
      });
      return res.json({
        success: true,
        inviteLink: result.inviteLink,
        user: {
          id: result.user.id,
          email: result.user.email,
          displayName: result.user.displayName,
          role: result.user.role,
        },
      });
    } catch (error: any) {
      return sendTeamError(res, error, 'Failed to create invite');
    }
  }
);

// GET /api/users/invite/accept?token=xxx - Accept an invite (safe pre-signup metadata only)
router.get(['/users/invite/accept', '/db/users/invite/accept'], async (req: Request, res: Response) => {
  try {
    const { token } = req.query;

    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Invalid or missing token' });
    }

    const user = await findDbInvitedUserByTokenCandidates(inviteTokenLookupCandidates(token));
    if (!user) {
      return res.status(410).json({ error: 'Invite token is invalid or has expired' });
    }
    if (user.inviteExpiresAt && new Date(user.inviteExpiresAt) < new Date()) {
      return res.status(410).json({ error: 'Invite token has expired' });
    }
    // Legacy plaintext row: verify-then-rehash so plaintext does not remain at rest.
    if (!isHashedInviteToken(user.inviteToken, token)) {
      await updateDbInviteUser(user.id, { inviteToken: hashInviteToken(token) });
    }

    return res.json({
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      displayName: user.displayName,
    });
  } catch (error: any) {
    console.error('Accept invite error:', error);
    return res.status(500).json({ error: 'Failed to process invite' });
  }
});

// POST /api/users/invite/complete - Complete invite with authenticated Firebase token
router.post(
  ['/users/invite/complete', '/db/users/invite/complete'],
  requireAuth,
  async (req: AuthRequest, res: Response) => {
    try {
      const authUid = req.user?.uid;
      if (!authUid) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const { token, firebaseUid } = req.body || {};
      if (!token || typeof token !== 'string') {
        return res.status(400).json({ error: 'Invite token is required' });
      }
      if (firebaseUid && firebaseUid !== authUid) {
        return res.status(403).json({ error: 'Forbidden: Firebase UID mismatch' });
      }

      const user = await findDbInvitedUserByTokenCandidates(inviteTokenLookupCandidates(token));
      if (!user) {
        return res.status(410).json({ error: 'Invite token is invalid or has expired' });
      }
      if (user.inviteExpiresAt && new Date(user.inviteExpiresAt) < new Date()) {
        return res.status(410).json({ error: 'Invite token has expired' });
      }

      // MCA-008: only a verified email may claim an invite.
      if (req.user?.email_verified !== true) {
        return res.status(403).json({
          error: 'Forbidden: Your email address must be verified before accepting this invitation',
          code: 'EMAIL_NOT_VERIFIED',
        });
      }
      if (
        !req.user?.email ||
        req.user.email.trim().toLowerCase() !== String(user.email || '').trim().toLowerCase()
      ) {
        return res.status(403).json({ error: 'Forbidden: Signed-in email does not match this invitation' });
      }

      // Single-use: token cleared on claim.
      const updatedUser = await updateDbInviteUser(user.id, {
        uid: authUid,
        status: 'active',
        inviteToken: null,
        inviteExpiresAt: null,
      });
      if (!updatedUser) {
        return res.status(410).json({ error: 'Invite token is invalid or has expired' });
      }

      return res.json({
        success: true,
        user: {
          id: updatedUser.id,
          email: updatedUser.email,
          displayName: updatedUser.displayName,
          role: updatedUser.role,
        },
      });
    } catch (error: any) {
      console.error('Complete invite error:', error);
      return res.status(500).json({ error: 'Failed to complete invite' });
    }
  }
);

// GET /api/users - List agency users (Organization-scoped)
router.get(
  '/users',
  requireActiveUser,
  requirePermission('team.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const currentUser = req.dbUser!;
      if (!db) {
        // In-memory mode (dev/tests): same organisation scoping.
        return res.json({
          users: listInMemoryUsersForOrganization(currentUser.organizationId),
        });
      }
      const users = await db
        .select({
          id: schema.users.id,
          uid: schema.users.uid,
          displayName: schema.users.displayName,
          email: schema.users.email,
          firstName: schema.users.firstName,
          lastName: schema.users.lastName,
          role: schema.users.role,
          status: schema.users.status,
          lastLoginAt: schema.users.lastLoginAt,
          createdAt: schema.users.createdAt,
        })
        .from(schema.users)
        .where(sql`COALESCE(${schema.users.organizationId}, 1) = ${currentUser.organizationId}`)
        .orderBy(desc(schema.users.createdAt));

      return res.json({ users });
    } catch (error: any) {
      console.error('List users error:', error);
      return res.status(500).json({ error: 'Failed to list users' });
    }
  }
);

// PUT /api/users/:id/role - Update user role (legacy alias of
// PATCH /api/team/members/:id/role; team.manage + director/last-admin
// guards in teamService).
router.put(
  '/users/:id/role',
  requireActiveUser,
  requirePermission('team.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const currentUser = req.dbUser!;
      const { role } = req.body || {};
      if (!role) {
        return res.status(400).json({ error: 'Role is required' });
      }
      const result = await changeMemberRole({
        organizationId: currentUser.organizationId,
        actor: { userId: currentUser.id, email: currentUser.email, role: currentUser.canonicalRole },
        ctx: { ip: req.ip || null, userAgent: req.headers['user-agent'] || null },
        userId: Number(req.params.id),
        role,
      });
      return res.json({
        success: true,
        user: {
          id: result.user.id,
          displayName: result.user.displayName,
          email: result.user.email,
          role: result.user.role,
        },
      });
    } catch (error: any) {
      return sendTeamError(res, error, 'Failed to update role');
    }
  }
);

// PUT /api/users/:id/status - Update user status (legacy alias of
// PATCH /api/team/members/:id/status; team.manage + guards in
// teamService). Pending invites can no longer be force-activated
// here — they must claim via the verified-email invite flow.
router.put(
  '/users/:id/status',
  requireActiveUser,
  requirePermission('team.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const currentUser = req.dbUser!;
      const { status } = req.body || {};
      if (!status || !['active', 'suspended', 'invited'].includes(status)) {
        return res.status(400).json({ error: 'Status must be "active", "suspended", or "invited"' });
      }
      const result = await setMemberStatus({
        organizationId: currentUser.organizationId,
        actor: { userId: currentUser.id, email: currentUser.email, role: currentUser.canonicalRole },
        ctx: { ip: req.ip || null, userAgent: req.headers['user-agent'] || null },
        userId: Number(req.params.id),
        status,
      });
      return res.json({
        success: true,
        user: {
          id: result.user.id,
          displayName: result.user.displayName,
          email: result.user.email,
          status: result.user.status,
        },
      });
    } catch (error: any) {
      return sendTeamError(res, error, 'Failed to update status');
    }
  }
);

export { router as databaseRoutes };
