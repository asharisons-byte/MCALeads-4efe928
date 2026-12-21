/**
 * SMS inbox/read-state/attempts/history, no-reply archive, cron
 * reconcile and SMS analyzer routes (Sprint 7 batch C, MCA-059):
 * extracted verbatim from databaseRoutes.ts and mounted by it at the
 * exact same position, so route order and behaviour are unchanged.
 */
import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import { sql, eq, and, desc, count, sum } from 'drizzle-orm';
import {
  requireAuth,
  requireActiveUser,
  requirePermission,
  requireRoles,
  resolveOptionalAuthUser,
  AuthRequest,
} from '../middleware/auth.js';
import { normalizeAppRole, canAssignSophia } from '../utils/roleUtils.js';
import { smsExportHandler } from './smsExport.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { auditActorFromRequest, recordAudit } from '../server/auditLog.js';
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
  getDbSmsCounts,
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
  getSmsConversationAnalyzerOverview,
  getSmsConversationAnalysisDetail,
} from '../db/smsAnalysisRepository.js';
import { runSmsConversationAnalysis } from '../services/smsConversationAnalyzer.js';

const router = express.Router();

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
  res.set('Cache-Control', 'private, max-age=30');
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

// Truthful header totals: one aggregate query, short private cache.
const smsCountsCache = new Map<string, { at: number; counts: unknown }>();
router.get('/sms/counts', requireActiveUser, async (req: AuthRequest, res: Response) => {
  res.set('Cache-Control', 'private, max-age=45');
  try {
    const dbUser = req.dbUser!;
    const key = `${dbUser.organizationId ?? 1}:${dbUser.id}:${dbUser.role}`;
    const hit = smsCountsCache.get(key);
    if (hit && Date.now() - hit.at < 45_000) return res.json({ counts: hit.counts, cached: true });
    const counts = await getDbSmsCounts(dbUser);
    smsCountsCache.set(key, { at: Date.now(), counts });
    return res.json({ counts });
  } catch (err: any) {
    console.error('GET /api/sms/counts error:', err);
    return res.status(500).json({ error: 'Failed to load SMS counts' });
  }
});

router.get('/sms/messages', requireActiveUser, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const dbUser = req.dbUser!;

    const since = req.query.since ? String(req.query.since) : undefined;
    const before = req.query.before ? String(req.query.before) : undefined;
    const leadId = req.query.leadId ? String(req.query.leadId).trim() : undefined;
    const parsedLimit = req.query.limit !== undefined ? Number(req.query.limit) : 100;
    // Low-usage: table loads last 100 only; totals come from /sms/counts.
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 100) : 100;
    const messages = await getDbAllSmsMessages({
      user: dbUser,
      leadIdentifier: leadId,
      since,
      before,
      limit,
      search: req.query.q ? String(req.query.q).slice(0, 120) : undefined,
      direction: req.query.direction ? String(req.query.direction) : undefined,
      unreadOnly: String(req.query.unreadOnly || '') === 'true',
      unlinkedOnly: String(req.query.unlinkedOnly || '') === 'true',
      optedOutOnly: String(req.query.optedOutOnly || '') === 'true',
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

export { router as smsDatabaseRouter };
