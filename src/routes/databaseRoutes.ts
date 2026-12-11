import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import { getDatabaseDetails, db, schema } from '../db/index.js';
import { sql, eq, and, desc, count, sum } from 'drizzle-orm';
import { requireAuth, resolveOptionalAuthUser, AuthRequest } from '../middleware/auth.js';
import { normalizeAppRole, canAccessTeamManagement, canAssignSophia } from '../utils/roleUtils.js';
import { validateYelpUrl, hasYelpUrlField, resolveYelpUrlAlias } from '../utils/yelpUrl.js';
import { generateAiSmsReply, AiSmsReplyError } from '../utils/aiSmsReply.js';
import {
  normalizeSmsMediaList,
  isPrivateOrRestrictedHostname,
} from '../utils/smsMedia.js';
import {
  initDatabaseDefaults,
  getDbLeads,
  getDbLeadById,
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
  getNoReplySmsArchiveSummary,
  archiveNoReplySmsLeads,
  updateDbNoReplySmsArchiveSettings,
  runAutoArchiveNoReplySmsIfDue,
} from '../db/repository.js';
import {
  getSmsConversationAnalyzerOverview,
  getSmsConversationAnalysisDetail,
} from '../db/smsAnalysisRepository.js';
import { runSmsConversationAnalysis } from '../services/smsConversationAnalyzer.js';

const router = express.Router();

// ── AI Routes (must be first to avoid wildcard conflicts) ──────────────
router.get('/ai/env-check', async (req: Request, res: Response) => {
  return res.json({
    GEMINI_API: !!process.env.GEMINI_API,
    GEMINI_API_KEY: !!process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: !!process.env.GOOGLE_API_KEY,
    GOOGLE_GENERATIVE_AI_KEY: !!process.env.GOOGLE_GENERATIVE_AI_KEY,
    AI_STUDIO_API_KEY: !!process.env.AI_STUDIO_API_KEY,
    GEMINI_KEY: !!process.env.GEMINI_KEY,
    SQL_ADMIN_USER: !!process.env.SQL_ADMIN_USER,
    NODE_ENV: process.env.NODE_ENV,
  });
});

router.post('/ai/analyze-sms-reply', async (req: Request, res: Response) => {
  try {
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

    // If caller is authenticated and provides a lead/phone reference, merge server DB history
    // so AI Reply always has the full chronological chat above even if client state was partial.
    if (resolvedLeadId || resolvedPhone) {
      try {
        const authUser = await resolveOptionalAuthUser(req);
        if (authUser?.uid) {
          const dbUser = await resolveDbUserByAuth(authUser);
          if (dbUser) {
            const dbHistoryResult = await getDbLeadSmsHistory({
              user: dbUser,
              leadIdentifier: resolvedLeadId || `unlinked:${resolvedPhone}`,
              phone: resolvedPhone || undefined,
            });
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
        }
      } catch {
        // Non-fatal: continue with client-provided conversationHistory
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
      error: err?.message || 'Failed to generate reply',
    });
  }
});
// ──────────────────────────────────────────────────────────────────────

// ── SMS Read / Unread & Inbound Feed (Authenticated & Role-Scoped) ─────
function setSmsNoStoreHeaders(res: Response): void {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.set('Pragma', 'no-cache');
}

router.get('/sms/unread', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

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
    const summary = await getDbUnreadSmsSummary(dbUser, { includeMessages });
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

router.get('/sms/unread/:leadId', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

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

router.post('/sms/read', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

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

router.post('/sms/messages/:id/read', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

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

router.get('/sms/inbound', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }

    const since = req.query.since ? String(req.query.since) : undefined;
    const leadId = req.query.leadId ? String(req.query.leadId).trim() : undefined;
    const messages = await getDbInboundSms(since, { user: dbUser, leadIdentifier: leadId });
    return res.json({ messages });
  } catch (err: any) {
    console.error('GET /api/sms/inbound error:', err);
    return res.status(500).json({ error: 'Failed to load inbound SMS messages' });
  }
});

router.get('/sms/messages', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

    const since = req.query.since ? String(req.query.since) : undefined;
    const leadId = req.query.leadId ? String(req.query.leadId).trim() : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const messages = await getDbAllSmsMessages({
      user: dbUser,
      leadIdentifier: leadId,
      since,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    return res.json({ messages });
  } catch (err: any) {
    console.error('GET /api/sms/messages error:', err);
    return res.status(500).json({ error: 'Failed to load SMS messages' });
  }
});

router.get('/sms/history/:leadId', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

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

router.get('/sms/media-proxy', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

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

router.post('/sms/reconcile', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

    const force = req.body?.force === true;
    const report = await reconcileDbContactedFromSms(force);
    return res.json({ success: true, ...report });
  } catch (err: any) {
    console.error('POST /api/sms/reconcile error:', err);
    return res.status(500).json({ error: 'Failed to reconcile SMS lead statuses' });
  }
});

// ── No-Reply SMS Auto-Archive Automation ───────────────────────────────
router.get('/sms/no-reply-archive/preview', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not registered' });
    }

    const summary = await getNoReplySmsArchiveSummary(dbUser);
    return res.json({ success: true, ...summary });
  } catch (err: any) {
    console.error('GET /api/sms/no-reply-archive/preview error:', err);
    return res.status(500).json({ error: 'Failed to preview no-reply SMS archive candidates' });
  }
});

router.post('/sms/no-reply-archive/run', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not registered' });
    }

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

function verifyCronSecretBearer(authHeader: string, cronSecret?: string): boolean {
  if (!cronSecret || !cronSecret.trim()) return false;
  const expected = `Bearer ${cronSecret}`;
  const a = Buffer.from(authHeader, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

router.put('/sms/no-reply-archive/settings', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not registered' });
    }

    if (!canManageAutoArchiveRole(dbUser.role as string)) {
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
});

router.get('/cron/auto-archive-sms', async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    const cronSecret = process.env.CRON_SECRET;
    const authHeader = req.headers.authorization || '';
    const matchesCronSecret = verifyCronSecretBearer(authHeader, cronSecret);

    if (!matchesCronSecret) {
      const authUser = await resolveOptionalAuthUser(req);
      if (!authUser?.uid) {
        return res.status(401).json({ error: 'Unauthorized: Missing authentication' });
      }
      const dbUser = await resolveDbUserByAuth(authUser);
      if (!dbUser || dbUser.status === 'suspended' || !canManageAutoArchiveRole(dbUser.role as string)) {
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
router.get('/sms/analyzer/summary', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

    const overview = await getSmsConversationAnalyzerOverview({ user: dbUser });
    return res.json(overview);
  } catch (err: any) {
    console.error('GET /api/sms/analyzer/summary error:', err);
    return res.status(500).json({ error: 'Failed to load Sophia SMS analyzer summary' });
  }
});

router.post('/sms/analyzer/run', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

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

router.get('/sms/analyzer/conversation/:conversationKey', requireAuth, async (req: AuthRequest, res: Response) => {
  setSmsNoStoreHeaders(res);
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser) {
      return res.status(403).json({ error: 'Forbidden: User account not registered' });
    }
    if (dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is suspended' });
    }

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
    if (!db) return res.status(503).json({ error: 'Database not configured' });
    const firebaseUid = req.user?.uid;
    if (!firebaseUid) return res.status(401).json({ error: 'Unauthorized' });

    let result = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.uid, firebaseUid))
      .limit(1);

    if (result.length === 0 && req.user?.email) {
      const email = req.user.email.toLowerCase();
      const existing = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.email, email))
        .limit(1);

      if (existing.length > 0) {
        // Link existing user to new UID
        await db
          .update(schema.users)
          .set({ uid: firebaseUid, updatedAt: new Date() })
          .where(eq(schema.users.id, existing[0].id));
        result = [ { ...existing[0], uid: firebaseUid } ];
      }
    }

    if (result.length === 0) {
      return res.status(403).json({
        error: 'Access denied',
        details: 'Your account has not been set up. Contact your administrator for an invitation.',
        code: 'NO_INVITE',
      });
    }

    return res.json({ role: result[0].role, userId: result[0].id });
  } catch (error) {
    console.error('GET /users/me error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Team Performance endpoint with proper authentication and authorization
router.get('/team/performance', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    // Get Firebase UID from authenticated request
    const firebaseUid = req.user?.uid;
    
    if (!firebaseUid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    
    // Load user from Neon database using Firebase UID
    const userResult = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.uid, firebaseUid))
      .limit(1);
    
    if (userResult.length === 0) {
      return res.status(401).json({ error: 'Unauthorized: User not found in database' });
    }
    
    const dbUser = userResult[0];
    
    // Normalize role to canonical form
    const canonicalRole = normalizeAppRole(dbUser.role);
    
    // Check if user has AGENCY_DIRECTOR role for team access
    if (!canonicalRole || !canAccessTeamManagement(canonicalRole)) {
      return res.status(403).json({ 
        error: 'Forbidden: Only Agency Director can access team management',
        requiredRole: 'AGENCY_DIRECTOR',
        userRole: canonicalRole || dbUser.role
      });
    }
    
    // Get period from query parameter
    const period = req.query.period as string || 'This Month';
    
    // Fetch team performance data from Neon
    const performance = await getDbTeamPerformance(period);
    
    return res.json({ 
      success: true,
      performance,
      period,
      currentUser: {
        id: dbUser.id,
        displayName: dbUser.displayName,
        role: dbUser.role,
        canonicalRole
      }
    });
  } catch (error: any) {
    console.error('Team performance API error:', error);
    return res.status(500).json({ 
      error: 'Failed to fetch team performance',
      details: error.message 
    });
  }
});

// 1b. Database Diagnostic
router.get('/debug/db-diagnostic', async (req: Request, res: Response) => {
  try {
    const details = getDatabaseDetails();
    const countResult = await db.select({ count: sql<number>`count(*)` }).from(schema.leads);
    const smsDiagnostics = await getDbSmsDiagnostics().catch((e: any) => ({ error: e?.message }));
    return res.json({
      databaseConfigured: details.configured,
      databaseProvider: details.provider,
      databaseHost: details.host,
      databaseName: details.database,
      databaseConnection: details.configured ? 'SUCCESS' : 'FAIL',
      leadTableExists: true, // If query didn't throw, table exists
      totalDatabaseLeads: Number(countResult[0]?.count || 0),
      smsDiagnostics,
    });
  } catch (err: any) {
    return res.status(500).json({
      error: 'Database diagnostic failed',
      details: err.message
    });
  }
});

// Database Connection Details Endpoint
router.get('/database/details', async (req: Request, res: Response) => {
  try {
    const details = getDatabaseDetails();
    const health = await getDbSystemHealth();
    return res.json({
      success: true,
      details,
      health: health.services.cloudSqlPostgres,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/db-details', async (req: Request, res: Response) => {
  try {
    const details = getDatabaseDetails();
    const health = await getDbSystemHealth();
    return res.json({
      success: true,
      details,
      health: health.services.cloudSqlPostgres,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 2. Leads: List & Search
router.get('/leads', async (req: Request, res: Response) => {
  // Optional auth — extract user if token provided, don't reject if missing
  let callerRole = 'AGENCY_DIRECTOR';
  let callerUid = '';
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const { createRemoteJWKSet, jwtVerify } = await import('jose');
      const JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'));
      const { payload } = await jwtVerify(authHeader.split('Bearer ')[1], JWKS, {
        issuer: `https://securetoken.google.com/${process.env.FIREBASE_PROJECT_ID || 'ai-studio-applet-webapp-cf859'}`,
        audience: process.env.FIREBASE_PROJECT_ID || 'ai-studio-applet-webapp-cf859',
      });
      callerUid = payload.sub as string;
      if (db && callerUid) {
        const userRows = await db.select().from(schema.users).where(eq(schema.users.uid, callerUid)).limit(1);
        if (userRows[0]) callerRole = userRows[0].role;
      }
    } catch {}
  }

  try {
    const { search, status, niche, city, isHotTarget, limit, offset } = req.query;
    
    const normalizedCallerRole = normalizeAppRole(callerRole) || callerRole;
    
    // SDR and APPOINTMENT_SETTER see only their assigned leads
    const restrictedRoles = ['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'];
    let assignedUserIdFilter: number | undefined = undefined;
    
    if (restrictedRoles.includes(normalizedCallerRole) && db && callerUid) {
      const userRows = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.uid, callerUid)).limit(1);
      if (userRows[0]) {
        assignedUserIdFilter = userRows[0].id;
      }
    }

    if (!process.env.NODE_TEST_CONTEXT) {
      await runAutoArchiveNoReplySmsIfDue().catch(() => null);
    }

    const leads = await getDbLeads({
      search: search ? String(search) : undefined,
      status: status ? String(status) : undefined,
      niche: niche ? String(niche) : undefined,
      city: city ? String(city) : undefined,
      isHotTarget: isHotTarget === 'true',
      assignedUserId: assignedUserIdFilter,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
    return res.json({ leads, total: leads.length });
  } catch (err: any) {
    console.error('API /leads error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 3. Leads: Check Duplicates across ENTIRE database
router.post('/leads/check-duplicate', async (req: Request, res: Response) => {
  try {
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
    });
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 3b. Leads: Dry-Run Duplicate Audit Report across ENTIRE database
router.get('/leads/duplicates/report', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not found' });
    }
    const canonicalRole = normalizeAppRole(dbUser.role as string) || dbUser.role;
    if (!['AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST', 'Director'].includes(canonicalRole)) {
      return res.status(403).json({ error: 'Forbidden: Director or Manager role required for database duplicate audit' });
    }

    const report = await generateDbDuplicateReport();
    return res.json({ success: true, report });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3c. Leads: List Reversible Duplicate Cleanup Backups
router.get('/leads/duplicates/backups', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not found' });
    }
    const canonicalRole = normalizeAppRole(dbUser.role as string) || dbUser.role;
    if (!['AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST', 'Director'].includes(canonicalRole)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
    }

    const backups = await listDbDuplicateBackups();
    return res.json({ success: true, backups });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3d. Leads: Execute Transactional Backup + Consolidation + Cleanup
router.post('/leads/duplicates/cleanup', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not found' });
    }
    const canonicalRole = normalizeAppRole(dbUser.role as string) || dbUser.role;
    if (!['AGENCY_DIRECTOR', 'SALES_MANAGER', 'Director'].includes(canonicalRole)) {
      return res.status(403).json({ error: 'Forbidden: Director or Manager role required to consolidate duplicate leads' });
    }

    const { groupKeys } = req.body || {};
    const result = await executeDbDuplicateCleanup({
      executedBy: dbUser.displayName || dbUser.email || 'Agency Admin',
      groupKeys: Array.isArray(groupKeys) ? groupKeys : undefined,
    });

    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3e. Leads: Rollback / Restore a Duplicate Cleanup Backup Batch
router.post('/leads/duplicates/restore', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not found' });
    }
    const canonicalRole = normalizeAppRole(dbUser.role as string) || dbUser.role;
    if (!['AGENCY_DIRECTOR', 'SALES_MANAGER', 'Director'].includes(canonicalRole)) {
      return res.status(403).json({ error: 'Forbidden: Director or Manager role required to restore duplicate cleanup backups' });
    }

    const { batchId } = req.body || {};
    if (!batchId || typeof batchId !== 'string') {
      return res.status(400).json({ success: false, error: 'batchId is required' });
    }

    const result: any = await restoreDbDuplicateCleanup(batchId);
    return res.status(result.status || (result.success ? 200 : 400)).json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3f. Leads: Manually Merge a Specific Duplicate Pair (with full reversible backup)
router.post('/leads/duplicates/merge-pair', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not found' });
    }
    const canonicalRole = normalizeAppRole(dbUser.role as string) || dbUser.role;
    if (!['AGENCY_DIRECTOR', 'SALES_MANAGER', 'Director'].includes(canonicalRole)) {
      return res.status(403).json({ error: 'Forbidden: Director or Manager role required to merge leads' });
    }

    const primaryId = Number(req.body?.primaryId);
    const duplicateId = Number(req.body?.duplicateId);
    if (!Number.isFinite(primaryId) || !Number.isFinite(duplicateId) || primaryId === duplicateId) {
      return res.status(400).json({ success: false, error: 'Valid distinct numeric primaryId and duplicateId are required' });
    }

    const result: any = await mergeDbDuplicatePair({
      primaryId,
      duplicateId,
      executedBy: dbUser.displayName || dbUser.email || 'Agency Admin',
    });
    return res.status(result.status || (result.success ? 200 : 400)).json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3g. Leads: Dismiss a Possible-Duplicate Pair as Distinct Businesses
router.post('/leads/duplicates/dismiss-pair', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not found' });
    }
    const canonicalRole = normalizeAppRole(dbUser.role as string) || dbUser.role;
    if (!['AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST', 'Director'].includes(canonicalRole)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions to dismiss duplicate review pairs' });
    }

    const leadAId = Number(req.body?.leadAId);
    const leadBId = Number(req.body?.leadBId);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    if (!Number.isFinite(leadAId) || !Number.isFinite(leadBId) || leadAId === leadBId) {
      return res.status(400).json({ success: false, error: 'Valid distinct numeric leadAId and leadBId are required' });
    }

    const result: any = await dismissDbPossibleDuplicatePair({
      leadAId,
      leadBId,
      reason,
      dismissedBy: dbUser.displayName || dbUser.email || 'Agency Admin',
    });
    return res.status(result.status || (result.success ? 200 : 400)).json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3h. Leads: Unlink Wrong Google Maps URL & Place ID from a Lead
router.post('/leads/duplicates/unlink-maps', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: Account suspended or not found' });
    }
    const canonicalRole = normalizeAppRole(dbUser.role as string) || dbUser.role;
    if (!['AGENCY_DIRECTOR', 'SALES_MANAGER', 'Director'].includes(canonicalRole)) {
      return res.status(403).json({ error: 'Forbidden: Director or Manager role required to clear Google Maps links' });
    }

    const leadId = Number(req.body?.leadId);
    if (!Number.isFinite(leadId)) {
      return res.status(400).json({ success: false, error: 'Valid numeric leadId is required' });
    }

    const result: any = await unlinkDbMismatchedMapsUrl({
      leadId,
      executedBy: dbUser.displayName || dbUser.email || 'Agency Admin',
    });
    return res.status(result.status || (result.success ? 200 : 400)).json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Leads: Batch Import (server-side dedup strictly enforced; skipDuplicateCheck bypass disallowed)
router.post('/leads/batch-import', async (req: Request, res: Response) => {
  try {
    const { rows, meta, allowPossibleRowIndices, allowPossible } = req.body || {};
    if (!Array.isArray(rows)) {
      return res.status(400).json({ error: 'rows must be an array' });
    }
    const result = await batchImportDbLeads(rows, {
      ...meta,
      fileName: meta?.fileName || 'upload.csv',
      allowPossibleRowIndices: Array.isArray(allowPossibleRowIndices)
        ? allowPossibleRowIndices
        : meta?.allowPossibleRowIndices,
      allowPossible: Boolean(allowPossible ?? meta?.allowPossible),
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
    return res.status(500).json({ error: err.message });
  }
});

// 5. Leads: Get by ID
router.get('/leads/:id', async (req: Request, res: Response) => {
  try {
    const lead = await getDbLeadById(req.params.id);
    if (!lead) {
      return res.status(404).json({ error: 'Lead not found' });
    }
    return res.json({ lead });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 6. Leads: Create (blocks duplicates with HTTP 409 Conflict + existing Serial No.)
router.post('/leads', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const dbUser = req.user ? await resolveDbUserByAuth(req.user) : null;

    let assignment = undefined;
    if (dbUser) {
      const canonicalRole = normalizeAppRole(dbUser.role);
      const salesRoles = ['SDR', 'ACCOUNT_EXECUTIVE', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'];
      if (canonicalRole && salesRoles.includes(canonicalRole)) {
        assignment = {
          userId: dbUser.id,
          displayName: dbUser.displayName,
          role: dbUser.role,
        };
      }
    }

    if (hasYelpUrlField(req.body)) {
      const yelpCheck = validateYelpUrl(resolveYelpUrlAlias(req.body));
      if (!yelpCheck.valid) {
        return res.status(400).json({
          success: false,
          error: yelpCheck.error,
        });
      }
      req.body.yelp_url = yelpCheck.normalized ?? null;
    }

    const allowPossibleDuplicate = req.body?.allowPossibleDuplicate === true;
    const lead: any = await createDbLead(req.body, assignment, { allowPossibleDuplicate });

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
    if (lead._dbSource === 'memory_only') {
      return res.status(200).json({
        success: false,
        warning: 'Lead held in memory only; database is not configured.',
        lead,
      });
    }
    return res.status(201).json({ success: true, lead });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 6b. Leads: Bulk Create (strictly deduplicated against entire DB + batch)
router.post('/leads/bulk', async (req: Request, res: Response) => {
  try {
    const { leads } = req.body;
    if (!Array.isArray(leads)) {
      return res.status(400).json({ error: 'leads must be an array' });
    }
    const result = await bulkSaveNewDbLeads(leads);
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
    return res.status(500).json({ error: err.message });
  }
});

// 6c. Leads: Bulk Reassign
router.post('/leads/reassign-bulk', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { leadIds, targetMemberId } = req.body;
    if (!Array.isArray(leadIds) || leadIds.length === 0 || !targetMemberId) {
      return res.status(400).json({ error: 'leadIds array and targetMemberId are required' });
    }

    const firebaseUid = req.user?.uid;
    const userResult = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.uid, firebaseUid!))
      .limit(1);

    const dbUser = userResult[0];
    const canonicalRole = normalizeAppRole(dbUser.role as string) || dbUser.role;

    if (!['AGENCY_DIRECTOR', 'SALES_MANAGER', 'Director'].includes(canonicalRole)) {
      return res.status(403).json({ error: 'Unauthorized to reassign leads' });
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
      // Validate target user
      const targetUserResult = await db
        .select({ 
          id: schema.users.id, 
          firstName: schema.users.firstName, 
          displayName: schema.users.displayName, 
          role: schema.users.role 
        })
        .from(schema.users)
        .where(eq(schema.users.id, Number(targetMemberId)))
        .limit(1);
      
      if (targetUserResult.length === 0) {
        return res.status(400).json({ error: 'Target user not found' });
      }
      
      const targetUser = targetUserResult[0];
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
    return res.status(500).json({ error: err.message });
  }
});

// 7. Leads: Update - Requires authentication for ownership changes
router.put('/leads/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const firebaseUid = req.user?.uid;
    if (!firebaseUid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    
    // Load authenticated user
    const [dbUser] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.uid, firebaseUid))
      .limit(1);
    
    if (!dbUser) {
      return res.status(404).json({ error: 'User not found in database' });
    }
    
    const canonicalRole = normalizeAppRole(dbUser.role as string) || dbUser.role;
    
    // Load existing lead
    const existingLead = await getDbLeadById(req.params.id);
    if (!existingLead) {
      return res.status(404).json({ error: `Lead not found (ID: ${req.params.id})` });
    }
    
    // Extract updates and handle assignment explicitly
    const { assigned_to_id, assigned_user, ...otherUpdates } = req.body;
    const updates: any = { ...otherUpdates };

    if (hasYelpUrlField(updates)) {
      const yelpCheck = validateYelpUrl(resolveYelpUrlAlias(updates));
      if (!yelpCheck.valid) {
        return res.status(400).json({ error: yelpCheck.error });
      }
      updates.yelp_url = yelpCheck.normalized ?? null;
    }
    
    // Handle assignment change
    if (assigned_to_id !== undefined || assigned_user !== undefined) {
      let targetUserId: number | null = null;
      let targetFirstName: string | null = null;
      let targetRole: string | null = null;
      let isSophia = false;

      // Handle Sophia assignment
      if (assigned_to_id === 'SOPHIA' || (assigned_user && assigned_user.firstName === 'Sophia')) {
         isSophia = true;
         if (!canAssignSophia(canonicalRole)) {
           return res.status(403).json({ error: 'Unauthorized to assign leads to Sophia.' });
         }
         targetFirstName = 'Sophia';
         targetRole = 'AI_SALES_REP';
      } else {
        // Handle human assignment
        const userId = Number(assigned_to_id || assigned_user?.id);
        if (isNaN(userId)) {
           return res.status(400).json({ error: 'Invalid assignment target ID' });
        }

        // Validate target user exists
        const [targetUser] = await db
          .select({ 
            id: schema.users.id, 
            firstName: schema.users.firstName, 
            displayName: schema.users.displayName, 
            role: schema.users.role 
          })
          .from(schema.users)
          .where(eq(schema.users.id, userId))
          .limit(1);
        
        if (!targetUser) {
          return res.status(400).json({ error: 'Target user not found' });
        }
        
        // Authorization check
        if (!['AGENCY_DIRECTOR', 'SALES_MANAGER', 'Director'].includes(canonicalRole)) {
          return res.status(403).json({ error: 'Unauthorized to reassign leads.' });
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
    return res.status(500).json({ error: err.message });
  }
});

// 8. Leads: Bulk Delete / Archive (Multi-Page Selection & Per-Record Authorization Validation)
router.post('/leads/bulk-delete', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Missing user identity' });
    }

    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: User account is not authorized to delete leads.',
      });
    }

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
router.post('/leads/bulk-stage', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Missing user identity' });
    }

    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: User account is not authorized to update leads.',
      });
    }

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
router.delete('/leads/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }
    const dbUser = await resolveDbUserByAuth(req.user);
    if (!dbUser || dbUser.status === 'suspended') {
      return res.status(403).json({ error: 'Forbidden: User account is not authorized to delete leads.' });
    }

    const existingLead = await getDbLeadById(req.params.id);
    if (!existingLead) {
      return res.status(404).json({ error: `Lead not found (ID: ${req.params.id})` });
    }
    if (!canUserAccessLead(dbUser, existingLead)) {
      return res.status(403).json({ error: 'Forbidden: Lead is outside your authorized access.' });
    }

    const soft = req.query.soft !== 'false';
    const deleted = await archiveOrDeleteDbLead(req.params.id, soft);
    return res.json({ success: true, lead: deleted });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 8b. Leads: DELETE ALL / TRUNCATE - Full database wipe endpoint
// This is the ONLY way to completely clear all leads from Neon
router.delete('/leads', requireAuth, async (req: Request, res: Response) => {
  try {
    const useTruncate = req.query.method === 'truncate';
    let result;
    
    if (useTruncate) {
      // TRUNCATE is faster and CASCADE deletes related records
      result = await truncateAllLeads();
    } else {
      // Standard DELETE respects foreign keys but may fail if constraints exist
      result = await deleteAllDbLeads();
    }
    
    if (result.success) {
      return res.json(result);
    } else {
      return res.status(500).json(result);
    }
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 9. Lead Notes: Add
router.post('/leads/:id/notes', async (req: Request, res: Response) => {
  try {
    const note = await addDbLeadNote(req.params.id, req.body);
    return res.status(201).json({ note });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 10. Notes: Delete
router.delete('/notes/:id', async (req: Request, res: Response) => {
  try {
    await deleteDbLeadNote(Number(req.params.id));
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 11. Lead Calls: Log
router.post('/leads/:id/calls', async (req: Request, res: Response) => {
  try {
    const call = await addDbLeadCall(req.params.id, req.body);
    return res.status(201).json({ call });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 12. Lead Emails: Log
router.post('/leads/:id/emails', async (req: Request, res: Response) => {
  try {
    const email = await addDbLeadEmail(req.params.id, req.body);
    return res.status(201).json({ email });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 12b. Lead: auto-advance New Lead -> Contacted after any outreach (never moves later stages)
router.post('/leads/:id/contacted', async (req: Request, res: Response) => {
  try {
    const result = await markDbLeadContacted(req.params.id, {
      channel: req.body?.channel,
      reason: req.body?.reason,
    });
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 13. Lead SMS: Log
router.post('/leads/:id/sms', async (req: AuthRequest, res: Response) => {
  try {
    const leadParam = String(req.params.id || '').trim();
    const messageText = String(req.body?.message || '').trim();
    const mediaUrls = normalizeSmsMediaList(
      req.body?.mediaUrls ?? req.body?.media_urls ?? req.body?.media
    );
    if (!leadParam || (!messageText && mediaUrls.length === 0)) {
      return res.status(400).json({ error: 'Valid lead id and SMS message or media attachment are required' });
    }
    const authUser = await resolveOptionalAuthUser(req);
    const dbUser = authUser ? await resolveDbUserByAuth(authUser) : null;
    const sms = await addDbLeadSms(leadParam, {
      ...req.body,
      message: messageText,
      ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
      user: dbUser || undefined,
    });
    return res.status(201).json({ sms });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 14. Lead Tasks: Schedule
router.post('/leads/:id/tasks', async (req: Request, res: Response) => {
  try {
    const task = await addDbLeadTask(req.params.id, req.body);
    return res.status(201).json({ task });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 15. Convert Lead to Client (Transactional)
router.post('/leads/:id/convert-client', async (req: Request, res: Response) => {
  try {
    const client = await convertDbLeadToClient(req.params.id, req.body);
    return res.status(201).json({ client });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 16. Clients: List
router.get('/clients', async (req: Request, res: Response) => {
  try {
    const clients = await getDbClients();
    return res.json({ clients, total: clients.length });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 17. Dashboard Metrics
router.get('/dashboard/metrics', async (req: Request, res: Response) => {
  try {
    const metrics = await getDbDashboardMetrics();
    return res.json(metrics);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 18. Activities Feed
router.get('/activities', async (req: Request, res: Response) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const leadId = req.query.leadId ? String(req.query.leadId).trim() : undefined;
    const activities = await getDbActivities(Number.isFinite(limit) ? limit : 50, leadId);
    return res.json({ activities });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 19. Audit Logs
router.get('/audit-logs', async (req: Request, res: Response) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const logs = await getDbAuditLogs(limit);
    return res.json({ logs });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 20. Agency Settings
router.get('/settings/agency', async (req: Request, res: Response) => {
  try {
    const settings = await getDbAgencySettings();
    return res.json({ settings });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

router.put('/settings/agency', async (req: Request, res: Response) => {
  try {
    const updated = await updateDbAgencySettings(req.body);
    return res.json({ settings: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 21. Google Sheet Fetch Proxy & Parser
router.post('/import/google-sheet', async (req: Request, res: Response) => {
  try {
    const { url, sheetId } = req.body;
    if (!url && !sheetId) {
      return res.status(400).json({ error: 'Google Sheet URL or Spreadsheet ID is required' });
    }

    let id = sheetId ? String(sheetId).trim() : '';
    let gid = '0';

    if (url) {
      const rawUrl = String(url).trim();
      const match = rawUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
      if (match) {
        id = match[1];
      } else if (rawUrl.startsWith('http')) {
        id = rawUrl;
      } else {
        id = rawUrl;
      }

      const gidMatch = rawUrl.match(/[#&?]gid=([0-9]+)/);
      if (gidMatch) {
        gid = gidMatch[1];
      }
    }

    const exportUrl = id.startsWith('http')
      ? id
      : `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`;

    const fetchResponse = await fetch(exportUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });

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
    return res.status(500).json({ error: err.message || 'Failed to fetch Google Sheet' });
  }
});

// ==========================================
// USER MANAGEMENT & INVITE FLOW
// ==========================================

// POST /api/users/invite - Create a new user invite
router.post('/users/invite', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const firebaseUid = req.user?.uid;
    if (!firebaseUid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }

    // Verify inviter is authorized (Agency Director or Sales Manager)
    const inviterResult = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.uid, firebaseUid))
      .limit(1);

    if (inviterResult.length === 0) {
      return res.status(401).json({ error: 'Unauthorized: User not found' });
    }

    const inviter = inviterResult[0];
    const inviterRole = normalizeAppRole(inviter.role);
    
    if (!inviterRole || !['AGENCY_DIRECTOR', 'SALES_MANAGER'].includes(inviterRole)) {
      return res.status(403).json({ error: 'Forbidden: Only Agency Director or Sales Manager can send invites' });
    }

    const { email, firstName, lastName, role } = req.body;

    if (!email || !firstName || !role) {
      return res.status(400).json({ error: 'Email, first name, and role are required' });
    }

    // Check if email already exists
    const existingUser = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, email.toLowerCase()))
      .limit(1);

    if (existingUser.length > 0) {
      return res.status(409).json({ error: 'Email already exists in the system' });
    }

    // Generate invite token
    const crypto = await import('crypto');
    const inviteToken = crypto.randomUUID();
    const inviteExpiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000); // 72 hours

    // Create displayName
    const displayName = `${firstName} ${lastName || ''}`.trim() || firstName;

    // Insert invited user
    const [newUser] = await db
      .insert(schema.users)
      .values({
        uid: `invite_${inviteToken}`, // Temporary UID for invited users
        email: email.toLowerCase(),
        firstName,
        lastName: lastName || null,
        displayName,
        role,
        status: 'invited',
        inviteToken,
        inviteExpiresAt,
        organizationId: inviter.organizationId,
      })
      .returning();

    return res.json({
      success: true,
      inviteLink: `/accept-invite?token=${inviteToken}`,
      user: {
        id: newUser.id,
        email: newUser.email,
        displayName: newUser.displayName,
        role: newUser.role,
      },
    });
  } catch (error: any) {
    console.error('Invite user error:', error);
    return res.status(500).json({ error: 'Failed to create invite', details: error.message });
  }
});

// GET /api/users/invite/accept?token=xxx - Accept an invite
router.get(['/users/invite/accept', '/db/users/invite/accept'], async (req: Request, res: Response) => {
  try {
    const { token } = req.query;

    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Invalid or missing token' });
    }

    const userResult = await db
      .select()
      .from(schema.users)
      .where(
        and(
          eq(schema.users.inviteToken, token),
          eq(schema.users.status, 'invited')
        )
      )
      .limit(1);

    if (userResult.length === 0) {
      return res.status(410).json({ error: 'Invite token is invalid or has expired' });
    }

    const user = userResult[0];

    // Check if invite has expired
    if (user.inviteExpiresAt && new Date(user.inviteExpiresAt) < new Date()) {
      return res.status(410).json({ error: 'Invite token has expired' });
    }

    return res.json({
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      displayName: user.displayName,
    });
  } catch (error: any) {
    console.error('Accept invite error:', error);
    return res.status(500).json({ error: 'Failed to process invite', details: error.message });
  }
});

// POST /api/users/invite/complete - Complete invite with Firebase UID
router.post(['/users/invite/complete', '/db/users/invite/complete'], async (req: Request, res: Response) => {
  try {
    const { token, firebaseUid } = req.body;

    if (!token || !firebaseUid) {
      return res.status(400).json({ error: 'Token and Firebase UID are required' });
    }

    const userResult = await db
      .select()
      .from(schema.users)
      .where(
        and(
          eq(schema.users.inviteToken, token),
          eq(schema.users.status, 'invited')
        )
      )
      .limit(1);

    if (userResult.length === 0) {
      return res.status(410).json({ error: 'Invite token is invalid or has expired' });
    }

    const user = userResult[0];

    // Check if invite has expired
    if (user.inviteExpiresAt && new Date(user.inviteExpiresAt) < new Date()) {
      return res.status(410).json({ error: 'Invite token has expired' });
    }

    // Update user with Firebase UID and activate
    const [updatedUser] = await db
      .update(schema.users)
      .set({
        uid: firebaseUid,
        status: 'active',
        inviteToken: null,
        inviteExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, user.id))
      .returning();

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
    return res.status(500).json({ error: 'Failed to complete invite', details: error.message });
  }
});

// GET /api/users - List all users
router.get('/users', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const firebaseUid = req.user?.uid;
    if (!firebaseUid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }

    // Get current user to verify access
    const currentUserResult = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.uid, firebaseUid))
      .limit(1);

    if (currentUserResult.length === 0) {
      return res.status(401).json({ error: 'Unauthorized: User not found' });
    }

    const currentUser = currentUserResult[0];
    const canonicalRole = normalizeAppRole(currentUser.role);

    // Only Agency Director and Sales Manager can view all users
    if (!canonicalRole || !['AGENCY_DIRECTOR', 'SALES_MANAGER'].includes(canonicalRole)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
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
      .orderBy(desc(schema.users.createdAt));

    return res.json({ users });
  } catch (error: any) {
    console.error('List users error:', error);
    return res.status(500).json({ error: 'Failed to list users', details: error.message });
  }
});

// PUT /api/users/:id/role - Update user role
router.put('/users/:id/role', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const firebaseUid = req.user?.uid;
    if (!firebaseUid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }

    const { id } = req.params;
    const { role } = req.body;

    if (!role) {
      return res.status(400).json({ error: 'Role is required' });
    }

    const canonicalRole = normalizeAppRole(role);
    if (!canonicalRole) {
      return res.status(400).json({ error: 'Invalid role provided' });
    }

    // Get current user
    const currentUserResult = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.uid, firebaseUid))
      .limit(1);

    if (currentUserResult.length === 0) {
      return res.status(401).json({ error: 'Unauthorized: User not found' });
    }

    const currentUser = currentUserResult[0];
    const currentUserRole = normalizeAppRole(currentUser.role);

    // Only Agency Director can update roles
    if (currentUserRole !== 'AGENCY_DIRECTOR') {
      return res.status(403).json({ error: 'Forbidden: Only Agency Director can update roles' });
    }

    // Cannot update own role
    if (Number(id) === currentUser.id) {
      return res.status(400).json({ error: 'Cannot update your own role' });
    }

    // Get target user
    const targetUserResult = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, Number(id)))
      .limit(1);

    if (targetUserResult.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const [updatedUser] = await db
      .update(schema.users)
      .set({ role: canonicalRole, updatedAt: new Date() })
      .where(eq(schema.users.id, Number(id)))
      .returning();

    return res.json({
      success: true,
      user: {
        id: updatedUser.id,
        displayName: updatedUser.displayName,
        email: updatedUser.email,
        role: updatedUser.role,
      },
    });
  } catch (error: any) {
    console.error('Update role error:', error);
    return res.status(500).json({ error: 'Failed to update role', details: error.message });
  }
});

// PUT /api/users/:id/status - Update user status
router.put('/users/:id/status', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const firebaseUid = req.user?.uid;
    if (!firebaseUid) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }

    const { id } = req.params;
    const { status } = req.body;

    if (!status || !['active', 'suspended', 'invited'].includes(status)) {
      return res.status(400).json({ error: 'Status must be "active", "suspended", or "invited"' });
    }

    // Get current user
    const currentUserResult = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.uid, firebaseUid))
      .limit(1);

    if (currentUserResult.length === 0) {
      return res.status(401).json({ error: 'Unauthorized: User not found' });
    }

    const currentUser = currentUserResult[0];
    const canonicalRole = normalizeAppRole(currentUser.role);

    // Only Agency Director can update status
    if (canonicalRole !== 'AGENCY_DIRECTOR') {
      return res.status(403).json({ error: 'Forbidden: Only Agency Director can update status' });
    }

    // Cannot suspend yourself
    if (Number(id) === currentUser.id) {
      return res.status(400).json({ error: 'Cannot suspend yourself' });
    }

    // Get target user
    const targetUserResult = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, Number(id)))
      .limit(1);

    if (targetUserResult.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const [updatedUser] = await db
      .update(schema.users)
      .set({ status, updatedAt: new Date() })
      .where(eq(schema.users.id, Number(id)))
      .returning();

    return res.json({
      success: true,
      user: {
        id: updatedUser.id,
        displayName: updatedUser.displayName,
        email: updatedUser.email,
        status: updatedUser.status,
      },
    });
  } catch (error: any) {
    console.error('Update status error:', error);
    return res.status(500).json({ error: 'Failed to update status', details: error.message });
  }
});

export { router as databaseRoutes };
