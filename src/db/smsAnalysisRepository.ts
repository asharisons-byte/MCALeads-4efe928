import { createHash } from 'node:crypto';
import { formatSmsPersistErrorForLog } from '../server/smsPersist.js';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import * as schema from './schema.js';
import {
  canUserAccessLead,
  getInMemorySmsRepositoryRefs,
  getPhoneLast10,
  isRestrictedSalesRole,
} from './repositoryShared.js';
import {
  SophiaSmsAnalyzerMetrics,
  SophiaSmsAnalyzerOverview,
  SophiaSmsCategory,
  SophiaSmsConversationAnalysis,
  SophiaSmsConversationMessage,
  SophiaSmsProcessingStatus,
  SophiaSmsScoreTier,
} from '../types.js';
import { formatMmsPreviewText, normalizeSmsMediaList } from '../utils/smsMedia.js';

export interface CollectedSmsConversation {
  conversationKey: string;
  leadId: number | null;
  publicLeadId: string | null;
  isLinkedToLead: boolean;
  phone: string;
  phoneLast10: string | null;
  businessName: string;
  contactName: string | null;
  niche: string | null;
  city: string | null;
  recommendedService: string | null;
  estimatedRetainer: number | null;
  websiteStatus: string | null;
  gmbStatus: string | null;
  leadScore: number | null;
  pipelineStage: string | null;
  doNotContact: boolean;
  assignedUserId: number | null;
  organizationId: number | null;
  messages: SophiaSmsConversationMessage[];
  lastMessageIdSeen: number | null;
  totalMessageCount: number;
  inboundCount: number;
  latestIncomingMessage: string | null;
  latestIncomingAt: string | null;
  latestMessageAt: string | null;
  conversationHash: string;
}

export interface SaveSmsAnalysisPayload {
  category: SophiaSmsCategory;
  leadPotentialScore: number;
  buyingIntent: string;
  sentiment: string;
  identifiedServiceOpportunity: string;
  reasonSummary: string;
  evidenceMessages: string[];
  recommendedNextAction: string;
  suggestedFollowUpMessage: string;
  lastAnalyzedMessageId: number | null;
  messageCountAnalyzed: number;
  conversationHash: string;
}

let smsConversationAnalysesInitPromise: Promise<void> | null = null;
let inMemorySmsConversationAnalyses: any[] = [];
let nextInMemoryAnalysisId = 1;

export function __resetInMemorySmsAnalyses(): void {
  inMemorySmsConversationAnalyses = [];
  nextInMemoryAnalysisId = 1;
  smsConversationAnalysesInitPromise = null;
}

export function getCanonicalSmsConversationKey(
  leadDbId?: number | null,
  phone?: string | null
): string {
  if (typeof leadDbId === 'number' && Number.isFinite(leadDbId) && leadDbId > 0) {
    return `lead:${leadDbId}`;
  }
  const last10 = getPhoneLast10(phone);
  if (last10) {
    return `phone:${last10}`;
  }
  const cleaned = String(phone || 'unknown').trim() || 'unknown';
  return `phone:${cleaned}`;
}

export function computeScoreTier(score: number): SophiaSmsScoreTier {
  const s = Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : 0;
  if (s >= 90) return 'Very High';
  if (s >= 75) return 'High';
  if (s >= 50) return 'Medium';
  if (s >= 25) return 'Low';
  return 'Not Qualified';
}

export function computeSmsConversationHash(messages: SophiaSmsConversationMessage[]): string {
  const canonical = messages
    .map((m) => `${m.id}|${m.direction}|${m.status}|${m.timestamp}|${m.content}`)
    .join('\n');
  return createHash('sha256').update(canonical).digest('hex');
}

function parseTsMs(value: unknown): number {
  if (!value) return 0;
  const ms = new Date(value as string | number | Date).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  const d = new Date(value as string | number | Date);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function parseNumericMessageId(id: unknown): number | null {
  if (typeof id === 'number' && Number.isFinite(id) && id > 0) return Math.floor(id);
  if (typeof id === 'string' && /^\d+$/.test(id.trim())) {
    const n = Number(id.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

export function getCategoryIntentRank(category: string, buyingIntent?: string | null): number {
  let base = 150;
  switch (category) {
    case 'Ready to Buy':
      base = 600;
      break;
    case 'Potential Lead':
      base = 500;
      break;
    case 'Interested – Follow Up':
      base = 400;
      break;
    case 'Uncertain':
      base = 200;
      break;
    case 'Unclassified':
      base = 150;
      break;
    case 'Not Interested':
      base = 100;
      break;
    case 'Wrong Number':
      base = 50;
      break;
    case 'Opted Out':
      base = 0;
      break;
  }
  const bi = String(buyingIntent || '').toLowerCase();
  if (bi.includes('ready') || bi.includes('immediate') || bi.includes('purchas')) base += 30;
  else if (bi.includes('strong') || bi.includes('high') || bi.includes('pricing') || bi.includes('demo')) base += 20;
  else if (bi.includes('medium') || bi.includes('follow')) base += 10;
  return base;
}

export async function ensureSmsConversationAnalysesInitialized(): Promise<void> {
  if (!isDbConfigured || !db) return;
  if (!smsConversationAnalysesInitPromise) {
    smsConversationAnalysesInitPromise = (async () => {
      try {
        await db.execute(
          sql.raw(`
            CREATE TABLE IF NOT EXISTS sms_conversation_analyses (
              id SERIAL PRIMARY KEY,
              conversation_key TEXT NOT NULL,
              organization_id INTEGER,
              lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
              public_lead_id TEXT,
              phone TEXT,
              phone_last10 TEXT,
              business_name TEXT,
              contact_name TEXT,
              category TEXT NOT NULL DEFAULT 'Unclassified',
              lead_potential_score INTEGER NOT NULL DEFAULT 0,
              buying_intent TEXT,
              sentiment TEXT DEFAULT 'Neutral',
              identified_service_opportunity TEXT,
              latest_incoming_message TEXT,
              latest_incoming_at TIMESTAMP,
              latest_message_at TIMESTAMP,
              reason_summary TEXT,
              evidence_messages JSONB,
              recommended_next_action TEXT,
              suggested_follow_up_message TEXT,
              last_analyzed_message_id INTEGER,
              last_message_id_seen INTEGER,
              message_count_analyzed INTEGER NOT NULL DEFAULT 0,
              total_message_count INTEGER NOT NULL DEFAULT 0,
              conversation_hash TEXT,
              needs_reanalysis BOOLEAN NOT NULL DEFAULT TRUE,
              processing_status TEXT NOT NULL DEFAULT 'PENDING',
              analysis_version INTEGER NOT NULL DEFAULT 0,
              retry_count INTEGER NOT NULL DEFAULT 0,
              last_error TEXT,
              locked_at TIMESTAMP,
              last_analyzed_at TIMESTAMP,
              unlinked_messages JSONB,
              created_at TIMESTAMP DEFAULT NOW(),
              updated_at TIMESTAMP DEFAULT NOW()
            );
            CREATE UNIQUE INDEX IF NOT EXISTS sms_conv_analyses_conv_key_idx
              ON sms_conversation_analyses(conversation_key);
            CREATE INDEX IF NOT EXISTS sms_conv_analyses_lead_id_idx
              ON sms_conversation_analyses(lead_id);
            CREATE INDEX IF NOT EXISTS sms_conv_analyses_phone_last10_idx
              ON sms_conversation_analyses(phone_last10);
            CREATE INDEX IF NOT EXISTS sms_conv_analyses_status_idx
              ON sms_conversation_analyses(processing_status);
            CREATE INDEX IF NOT EXISTS sms_conv_analyses_score_idx
              ON sms_conversation_analyses(lead_potential_score);
            ALTER TABLE sms_conversation_analyses
              ADD COLUMN IF NOT EXISTS organization_id INTEGER;
          `)
        );
      } catch (err: any) {
        console.warn('[Sophia SMS Analyzer] Schema init warning:', formatSmsPersistErrorForLog(err));
        smsConversationAnalysesInitPromise = null;
      }
    })();
  }
  await smsConversationAnalysesInitPromise;
}

/**
 * Marks a single SMS conversation dirty (PENDING + needsReanalysis = true)
 * when a new inbound or outbound SMS arrives/sends. Never touches other conversations.
 */
export async function markSmsConversationNeedsAnalysis(params: {
  leadId?: number | null;
  publicLeadId?: string | null;
  phone?: string | null;
  businessName?: string | null;
  contactName?: string | null;
  messageId?: number | null;
  direction: 'INBOUND' | 'OUTBOUND' | string;
  content: string;
  status?: string | null;
  messageAt?: Date | string;
  isOptOut?: boolean;
  organizationId?: number | null;
}): Promise<void> {
  await ensureSmsConversationAnalysesInitialized();

  const leadDbId =
    typeof params.leadId === 'number' && Number.isFinite(params.leadId) && params.leadId > 0
      ? params.leadId
      : null;
  const phoneStr = String(params.phone || '').trim();
  const phoneLast10 = getPhoneLast10(phoneStr);
  const convKey = getCanonicalSmsConversationKey(leadDbId, phoneStr);
  const now = params.messageAt ? new Date(params.messageAt) : new Date();
  const validMsgAt = Number.isFinite(now.getTime()) ? now : new Date();
  const isInbound = String(params.direction || '').toLowerCase() === 'inbound';
  const msgId = parseNumericMessageId(params.messageId);
  const unlinkedEntry =
    leadDbId === null
      ? {
          id: msgId || `unlinked_${Date.now()}`,
          direction: isInbound ? 'INBOUND' : 'OUTBOUND',
          content: String(params.content || ''),
          status: String(params.status || (isInbound ? 'RECEIVED' : 'SENT')),
          timestamp: validMsgAt.toISOString(),
          phone: phoneStr,
        }
      : null;

  if (isDbConfigured && db) {
    try {
      const existingRows = await db
        .select()
        .from(schema.smsConversationAnalyses)
        .where(eq(schema.smsConversationAnalyses.conversationKey, convKey))
        .limit(1);
      const existing = existingRows[0];

      if (!existing) {
        await db
          .insert(schema.smsConversationAnalyses)
          .values({
            conversationKey: convKey,
            organizationId: params.organizationId ?? null,
            leadId: leadDbId,
            publicLeadId: params.publicLeadId || null,
            phone: phoneStr || null,
            phoneLast10: phoneLast10 || null,
            businessName: params.businessName || (leadDbId ? null : phoneStr || 'Unlinked Prospect'),
            contactName: params.contactName || null,
            category: params.isOptOut ? 'Opted Out' : 'Unclassified',
            leadPotentialScore: 0,
            latestIncomingMessage: isInbound ? String(params.content || '') : null,
            latestIncomingAt: isInbound ? validMsgAt : null,
            latestMessageAt: validMsgAt,
            lastMessageIdSeen: msgId,
            totalMessageCount: 1,
            needsReanalysis: true,
            processingStatus: 'PENDING',
            unlinkedMessages: unlinkedEntry ? [unlinkedEntry] : null,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoNothing();
      } else {
        const nextStatus = existing.processingStatus === 'PROCESSING' ? 'PROCESSING' : 'PENDING';
        const nextMaxId =
          msgId !== null
            ? Math.max(Number(existing.lastMessageIdSeen || 0), msgId)
            : existing.lastMessageIdSeen;

        let nextUnlinked = existing.unlinkedMessages;
        if (unlinkedEntry) {
          const prevArr = Array.isArray(existing.unlinkedMessages) ? existing.unlinkedMessages : [];
          const alreadyHas = prevArr.some(
            (m: any) => String(m.id) === String(unlinkedEntry.id)
          );
          nextUnlinked = alreadyHas ? prevArr : [...prevArr, unlinkedEntry].slice(-100);
        }

        await db
          .update(schema.smsConversationAnalyses)
          .set({
            organizationId: existing.organizationId ?? (params.organizationId ?? null),
            leadId: existing.leadId ?? leadDbId,
            publicLeadId: existing.publicLeadId ?? (params.publicLeadId || null),
            phone: phoneStr || existing.phone,
            phoneLast10: phoneLast10 || existing.phoneLast10,
            businessName: params.businessName || existing.businessName,
            contactName: params.contactName || existing.contactName,
            latestIncomingMessage: isInbound
              ? String(params.content || '')
              : existing.latestIncomingMessage,
            latestIncomingAt: isInbound ? validMsgAt : existing.latestIncomingAt,
            latestMessageAt: validMsgAt,
            lastMessageIdSeen: nextMaxId,
            totalMessageCount: Number(existing.totalMessageCount || 0) + 1,
            needsReanalysis: true,
            processingStatus: nextStatus,
            lastError: null,
            unlinkedMessages: nextUnlinked,
            updatedAt: new Date(),
          })
          .where(eq(schema.smsConversationAnalyses.id, existing.id));
      }
      return;
    } catch (err: any) {
      console.warn('[Sophia SMS Analyzer] DB dirty-mark warning:', formatSmsPersistErrorForLog(err));
    }
  }

  // In-memory parity
  const existingMem = inMemorySmsConversationAnalyses.find(
    (r) => r.conversationKey === convKey
  );
  if (!existingMem) {
    inMemorySmsConversationAnalyses.push({
      id: nextInMemoryAnalysisId++,
      conversationKey: convKey,
      organizationId: params.organizationId ?? null,
      leadId: leadDbId,
      publicLeadId: params.publicLeadId || null,
      phone: phoneStr || null,
      phoneLast10: phoneLast10 || null,
      businessName: params.businessName || (leadDbId ? null : phoneStr || 'Unlinked Prospect'),
      contactName: params.contactName || null,
      category: params.isOptOut ? 'Opted Out' : 'Unclassified',
      leadPotentialScore: 0,
      buyingIntent: null,
      sentiment: 'Neutral',
      identifiedServiceOpportunity: null,
      latestIncomingMessage: isInbound ? String(params.content || '') : null,
      latestIncomingAt: isInbound ? validMsgAt : null,
      latestMessageAt: validMsgAt,
      reasonSummary: null,
      evidenceMessages: [],
      recommendedNextAction: null,
      suggestedFollowUpMessage: null,
      lastAnalyzedMessageId: null,
      lastMessageIdSeen: msgId,
      messageCountAnalyzed: 0,
      totalMessageCount: 1,
      conversationHash: null,
      needsReanalysis: true,
      processingStatus: 'PENDING',
      analysisVersion: 0,
      retryCount: 0,
      lastError: null,
      lockedAt: null,
      lastAnalyzedAt: null,
      unlinkedMessages: unlinkedEntry ? [unlinkedEntry] : null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  } else {
    existingMem.organizationId = existingMem.organizationId ?? (params.organizationId ?? null);
    existingMem.leadId = existingMem.leadId ?? leadDbId;
    existingMem.publicLeadId = existingMem.publicLeadId ?? (params.publicLeadId || null);
    if (phoneStr) existingMem.phone = phoneStr;
    if (phoneLast10) existingMem.phoneLast10 = phoneLast10;
    if (params.businessName) existingMem.businessName = params.businessName;
    if (params.contactName) existingMem.contactName = params.contactName;
    if (isInbound) {
      existingMem.latestIncomingMessage = String(params.content || '');
      existingMem.latestIncomingAt = validMsgAt;
    }
    existingMem.latestMessageAt = validMsgAt;
    if (msgId !== null) {
      existingMem.lastMessageIdSeen = Math.max(Number(existingMem.lastMessageIdSeen || 0), msgId);
    }
    existingMem.totalMessageCount = Number(existingMem.totalMessageCount || 0) + 1;
    existingMem.needsReanalysis = true;
    existingMem.processingStatus =
      existingMem.processingStatus === 'PROCESSING' ? 'PROCESSING' : 'PENDING';
    existingMem.lastError = null;
    if (unlinkedEntry) {
      const prevArr = Array.isArray(existingMem.unlinkedMessages) ? existingMem.unlinkedMessages : [];
      if (!prevArr.some((m: any) => String(m.id) === String(unlinkedEntry.id))) {
        existingMem.unlinkedMessages = [...prevArr, unlinkedEntry].slice(-100);
      }
    }
    existingMem.updatedAt = new Date();
  }
}

async function fetchStoredAnalysisRows(): Promise<any[]> {
  await ensureSmsConversationAnalysesInitialized();
  if (isDbConfigured && db) {
    try {
      return await db.select().from(schema.smsConversationAnalyses);
    } catch (err: any) {
      console.warn('[Sophia SMS Analyzer] Failed to read DB analyses:', formatSmsPersistErrorForLog(err));
    }
  }
  return [...inMemorySmsConversationAnalyses];
}

function buildDeduplicatedMessageList(rawMessages: any[]): SophiaSmsConversationMessage[] {
  const sortedRaw = [...rawMessages].sort((a, b) => {
    const tsA = parseTsMs(a.sentAt || a.createdAt || a.timestamp);
    const tsB = parseTsMs(b.sentAt || b.createdAt || b.timestamp);
    if (tsA !== tsB) return tsA - tsB;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  const seenExt = new Set<string>();
  const seenBuckets = new Set<string>();
  const out: SophiaSmsConversationMessage[] = [];

  for (const m of sortedRaw) {
    const rawText = String(m.message ?? m.content ?? '').trim();
    const media = normalizeSmsMediaList(m.mediaUrls ?? m.media_urls);
    const text = rawText || (media.length > 0 ? formatMmsPreviewText('', media) : '');
    const dirUpper: 'INBOUND' | 'OUTBOUND' =
      String(m.direction || '').toLowerCase() === 'inbound' ? 'INBOUND' : 'OUTBOUND';
    const tsMs = parseTsMs(m.sentAt || m.createdAt || m.timestamp);
    const tsIso = tsMs > 0 ? new Date(tsMs).toISOString() : new Date(0).toISOString();
    const extId = m.externalMessageId ? String(m.externalMessageId) : '';
    const bucket = `${dirUpper}:${Math.floor(tsMs / 120000)}:${text}`;

    if (extId && seenExt.has(extId)) continue;
    if (text && seenBuckets.has(bucket)) continue;
    if (extId) seenExt.add(extId);
    if (text) seenBuckets.add(bucket);

    out.push({
      id: m.id ?? extId ?? `msg-${out.length + 1}`,
      direction: dirUpper,
      content: text,
      status: String(m.status || (dirUpper === 'INBOUND' ? 'RECEIVED' : 'SENT')),
      timestamp: tsIso,
      phone: m.phone ? String(m.phone) : undefined,
    });
  }

  return out;
}

/**
 * Collects all SMS conversations from Neon DB (or in-memory store),
 * grouping messages reliably into canonical lead-linked or unlinked conversations
 * while enforcing per-user lead access control.
 */
export async function collectSmsConversationsForAnalysis(options?: {
  user?: { id: number; role: string; organizationId?: number | null };
  conversationKeys?: string[];
}): Promise<CollectedSmsConversation[]> {
  await ensureSmsConversationAnalysesInitialized();

  const user = options?.user;
  const userOrgId =
    user?.organizationId != null ? Number(user.organizationId) : null;
  if (user && (userOrgId === null || !Number.isInteger(userOrgId) || userOrgId <= 0)) {
    return [];
  }
  const restricted = user ? isRestrictedSalesRole(user.role) : false;
  const filterKeys =
    Array.isArray(options?.conversationKeys) && options.conversationKeys.length > 0
      ? new Set(options.conversationKeys)
      : null;

  const storedRows = await fetchStoredAnalysisRows();
  const storedByKey = new Map<string, any>();
  for (const r of storedRows) {
    storedByKey.set(r.conversationKey, r);
  }

  const conversations: CollectedSmsConversation[] = [];

  if (isDbConfigured && db) {
    try {
      const activeLeads = await db
        .select()
        .from(schema.leads)
        .where(sql`${schema.leads.deletedAt} IS NULL`)
        .orderBy(asc(schema.leads.id));

      const allSmsRows = await db
        .select()
        .from(schema.smsMessages)
        .orderBy(
          asc(sql`COALESCE(${schema.smsMessages.sentAt}, ${schema.smsMessages.createdAt})`),
          asc(schema.smsMessages.id)
        );

      const leadById = new Map<number, any>();
      const leadByLast10 = new Map<string, any>();
      const smsByLeadId = new Map<number, any[]>();
      const orphanMsgsByLast10 = new Map<string, any[]>();

      for (const l of activeLeads) {
        leadById.set(l.id, l);
        const l10 = getPhoneLast10(l.phoneE164 || l.phone || l.normalizedPhone);
        if (l10 && !leadByLast10.has(l10)) {
          leadByLast10.set(l10, l);
        }
      }

      for (const m of allSmsRows) {
        let targetLead = m.leadId ? leadById.get(Number(m.leadId)) : undefined;
        const m10 = getPhoneLast10(m.phone);
        if (!targetLead && m10) {
          targetLead = leadByLast10.get(m10);
        }
        if (targetLead) {
          const arr = smsByLeadId.get(targetLead.id) || [];
          arr.push(m);
          smsByLeadId.set(targetLead.id, arr);
        } else if (m10) {
          const arr = orphanMsgsByLast10.get(m10) || [];
          arr.push(m);
          orphanMsgsByLast10.set(m10, arr);
        }
      }

      // Build lead-linked conversations
      for (const [leadId, msgs] of smsByLeadId.entries()) {
        const lead = leadById.get(leadId);
        if (!lead) continue;
        if (user && !canUserAccessLead(user, lead)) continue;

        const convKey = getCanonicalSmsConversationKey(lead.id, lead.phoneE164 || lead.phone);
        if (filterKeys && !filterKeys.has(convKey)) continue;

        const messages = buildDeduplicatedMessageList(msgs);
        if (messages.length === 0) continue;

        const rawPayload = (lead.rawPayload as Record<string, any>) || {};
        const phone = lead.phone || lead.phoneE164 || messages[messages.length - 1]?.phone || '';
        const phoneLast10 = getPhoneLast10(lead.phoneE164 || lead.phone || phone);
        const inboundMsgs = messages.filter((m) => m.direction === 'INBOUND');
        const latestInbound = inboundMsgs.length > 0 ? inboundMsgs[inboundMsgs.length - 1] : null;
        const latestMsg = messages[messages.length - 1];
        const numericIds = messages
          .map((m) => parseNumericMessageId(m.id))
          .filter((id): id is number => id !== null);
        const lastMessageIdSeen = numericIds.length > 0 ? Math.max(...numericIds) : null;

        conversations.push({
          conversationKey: convKey,
          leadId: lead.id,
          publicLeadId: lead.leadId || null,
          isLinkedToLead: true,
          phone,
          phoneLast10,
          businessName: lead.businessName || phone || 'Contractor',
          contactName: lead.contactName || null,
          niche: lead.niche || lead.industry || null,
          city: lead.city || null,
          recommendedService: lead.recommendedService || null,
          estimatedRetainer: typeof lead.estimatedRetainer === 'number' ? lead.estimatedRetainer : null,
          websiteStatus: rawPayload.website_status || null,
          gmbStatus: rawPayload.gmb_status || null,
          leadScore: typeof lead.leadScore === 'number' ? lead.leadScore : null,
          pipelineStage: lead.leadStatus || null,
          doNotContact: Boolean(lead.doNotContact || rawPayload.sms_opt_out),
          assignedUserId: lead.assignedUserId ?? null,
          organizationId: lead.organizationId != null ? Number(lead.organizationId) : 1,
          messages,
          lastMessageIdSeen,
          totalMessageCount: messages.length,
          inboundCount: inboundMsgs.length,
          latestIncomingMessage: latestInbound?.content || null,
          latestIncomingAt: latestInbound?.timestamp || null,
          latestMessageAt: latestMsg?.timestamp || null,
          conversationHash: computeSmsConversationHash(messages),
        });
      }

      // Unlinked conversations (non-restricted roles, own organisation only;
      // legacy rows with no organisation belong to org 1)
      if (!restricted) {
        for (const r of storedRows) {
          if (r.leadId !== null) continue;
          const rowOrgId = r.organizationId != null ? Number(r.organizationId) : 1;
          if (user && rowOrgId !== userOrgId) continue;
          const l10 = r.phoneLast10 || getPhoneLast10(r.phone);
          // If a lead was later created/imported matching this phone, prefer the lead conversation above
          if (l10 && leadByLast10.has(l10)) continue;
          const unlinkedArr = Array.isArray(r.unlinkedMessages) ? r.unlinkedMessages : [];
          const orphanFromTable = l10 ? orphanMsgsByLast10.get(l10) || [] : [];
          const combined = [...orphanFromTable, ...unlinkedArr];
          if (combined.length === 0) continue;
          if (filterKeys && !filterKeys.has(r.conversationKey)) continue;

          const messages = buildDeduplicatedMessageList(combined);
          if (messages.length === 0) continue;
          const inboundMsgs = messages.filter((m) => m.direction === 'INBOUND');
          const latestInbound = inboundMsgs.length > 0 ? inboundMsgs[inboundMsgs.length - 1] : null;
          const latestMsg = messages[messages.length - 1];
          const numericIds = messages
            .map((m) => parseNumericMessageId(m.id))
            .filter((id): id is number => id !== null);
          const lastMessageIdSeen = numericIds.length > 0 ? Math.max(...numericIds) : null;

          conversations.push({
            conversationKey: r.conversationKey,
            leadId: null,
            publicLeadId: null,
            isLinkedToLead: false,
            phone: r.phone || messages[messages.length - 1]?.phone || '',
            phoneLast10: l10,
            businessName: r.businessName || r.phone || 'Unlinked Prospect',
            contactName: r.contactName || null,
            niche: null,
            city: null,
            recommendedService: null,
            estimatedRetainer: null,
            websiteStatus: null,
            gmbStatus: null,
            leadScore: null,
            pipelineStage: null,
            doNotContact: r.category === 'Opted Out',
            assignedUserId: null,
            organizationId: rowOrgId,
            messages,
            lastMessageIdSeen,
            totalMessageCount: messages.length,
            inboundCount: inboundMsgs.length,
            latestIncomingMessage: latestInbound?.content || r.latestIncomingMessage || null,
            latestIncomingAt: latestInbound?.timestamp || toIsoOrNull(r.latestIncomingAt),
            latestMessageAt: latestMsg?.timestamp || toIsoOrNull(r.latestMessageAt),
            conversationHash: computeSmsConversationHash(messages),
          });
        }
      }

      return conversations;
    } catch (err: any) {
      console.warn('[Sophia SMS Analyzer] DB conversation scan fallback:', formatSmsPersistErrorForLog(err));
    }
  }

  // In-memory parity
  const { leads: memLeads, orphanSms: memOrphans } = getInMemorySmsRepositoryRefs();
  const activeMemLeads = memLeads.filter((l) => l && !l.deletedAt);
  const memLeadByLast10 = new Map<string, any>();
  const memMsgsByLeadId = new Map<number, any[]>();
  const memOrphanByLast10 = new Map<string, any[]>();

  for (const l of activeMemLeads) {
    const l10 = getPhoneLast10(l.phoneE164 || l.phone || l.normalizedPhone);
    if (l10 && !memLeadByLast10.has(l10)) {
      memLeadByLast10.set(l10, l);
    }
    if (Array.isArray(l.sms) && l.sms.length > 0) {
      memMsgsByLeadId.set(l.id, [...l.sms]);
    }
  }

  // Also associate phone-matched messages cleanly without duplicates
  for (const orphan of memOrphans) {
    const o10 = getPhoneLast10(orphan.phone);
    const matchedLead = o10 ? memLeadByLast10.get(o10) : undefined;
    if (matchedLead) {
      const arr = memMsgsByLeadId.get(matchedLead.id) || [];
      arr.push(orphan);
      memMsgsByLeadId.set(matchedLead.id, arr);
    } else {
      const key10 = o10 || String(orphan.phone || 'unknown');
      const arr = memOrphanByLast10.get(key10) || [];
      arr.push(orphan);
      memOrphanByLast10.set(key10, arr);
    }
  }

  for (const l of activeMemLeads) {
    if (user && !canUserAccessLead(user, l)) continue;
    const rawMsgs = memMsgsByLeadId.get(l.id) || [];
    if (rawMsgs.length === 0) continue;

    const convKey = getCanonicalSmsConversationKey(l.id, l.phoneE164 || l.phone);
    if (filterKeys && !filterKeys.has(convKey)) continue;

    const messages = buildDeduplicatedMessageList(rawMsgs);
    if (messages.length === 0) continue;

    const rawPayload = (l.rawPayload as Record<string, any>) || {};
    const phone = l.phone || l.phoneE164 || messages[messages.length - 1]?.phone || '';
    const phoneLast10 = getPhoneLast10(l.phoneE164 || l.phone || phone);
    const inboundMsgs = messages.filter((m) => m.direction === 'INBOUND');
    const latestInbound = inboundMsgs.length > 0 ? inboundMsgs[inboundMsgs.length - 1] : null;
    const latestMsg = messages[messages.length - 1];
    const numericIds = messages
      .map((m) => parseNumericMessageId(m.id))
      .filter((id): id is number => id !== null);
    const lastMessageIdSeen = numericIds.length > 0 ? Math.max(...numericIds) : null;

    conversations.push({
      conversationKey: convKey,
      leadId: l.id,
      publicLeadId: l.leadId || null,
      isLinkedToLead: true,
      phone,
      phoneLast10,
      businessName: l.businessName || phone || 'Contractor',
      contactName: l.contactName || null,
      niche: l.niche || l.industry || null,
      city: l.city || null,
      recommendedService: l.recommendedService || null,
      estimatedRetainer: typeof l.estimatedRetainer === 'number' ? l.estimatedRetainer : null,
      websiteStatus: rawPayload.website_status || null,
      gmbStatus: rawPayload.gmb_status || null,
      leadScore: typeof l.leadScore === 'number' ? l.leadScore : null,
      pipelineStage: l.leadStatus || null,
      doNotContact: Boolean(l.doNotContact || rawPayload.sms_opt_out),
      assignedUserId: l.assignedUserId ?? null,
      organizationId: l.organizationId != null ? Number(l.organizationId) : 1,
      messages,
      lastMessageIdSeen,
      totalMessageCount: messages.length,
      inboundCount: inboundMsgs.length,
      latestIncomingMessage: latestInbound?.content || null,
      latestIncomingAt: latestInbound?.timestamp || null,
      latestMessageAt: latestMsg?.timestamp || null,
      conversationHash: computeSmsConversationHash(messages),
    });
  }

  if (!restricted) {
    for (const [key10, rawMsgs] of memOrphanByLast10.entries()) {
      const convKey = `phone:${key10}`;
      if (filterKeys && !filterKeys.has(convKey)) continue;
      const storedRow = storedByKey.get(convKey);
      const rowOrgId =
        storedRow?.organizationId != null ? Number(storedRow.organizationId) : 1;
      if (user && rowOrgId !== userOrgId) continue;
      const messages = buildDeduplicatedMessageList(rawMsgs);
      if (messages.length === 0) continue;

      const phone = messages[messages.length - 1]?.phone || key10;
      const stored = storedByKey.get(convKey);
      const inboundMsgs = messages.filter((m) => m.direction === 'INBOUND');
      const latestInbound = inboundMsgs.length > 0 ? inboundMsgs[inboundMsgs.length - 1] : null;
      const latestMsg = messages[messages.length - 1];
      const numericIds = messages
        .map((m) => parseNumericMessageId(m.id))
        .filter((id): id is number => id !== null);
      const lastMessageIdSeen = numericIds.length > 0 ? Math.max(...numericIds) : null;

      conversations.push({
        conversationKey: convKey,
        leadId: null,
        publicLeadId: null,
        isLinkedToLead: false,
        phone,
        phoneLast10: getPhoneLast10(phone),
        businessName: stored?.businessName || phone || 'Unlinked Prospect',
        contactName: stored?.contactName || null,
        niche: null,
        city: null,
        recommendedService: null,
        estimatedRetainer: null,
        websiteStatus: null,
        gmbStatus: null,
        leadScore: null,
        pipelineStage: null,
        doNotContact: stored?.category === 'Opted Out',
        assignedUserId: null,
        organizationId: rowOrgId,
        messages,
        lastMessageIdSeen,
        totalMessageCount: messages.length,
        inboundCount: inboundMsgs.length,
        latestIncomingMessage: latestInbound?.content || null,
        latestIncomingAt: latestInbound?.timestamp || null,
        latestMessageAt: latestMsg?.timestamp || null,
        conversationHash: computeSmsConversationHash(messages),
      });
    }
  }

  return conversations;
}

export function isStoredAnalysisUpToDate(
  stored: any | undefined,
  conv: CollectedSmsConversation
): boolean {
  if (!stored) return false;
  if (stored.processingStatus !== 'COMPLETED') return false;
  if (stored.needsReanalysis) return false;
  if (stored.conversationHash && stored.conversationHash !== conv.conversationHash) return false;
  if (
    conv.lastMessageIdSeen !== null &&
    (stored.lastAnalyzedMessageId === null ||
      stored.lastAnalyzedMessageId === undefined ||
      Number(stored.lastAnalyzedMessageId) < Number(conv.lastMessageIdSeen))
  ) {
    return false;
  }
  if (Number(stored.messageCountAnalyzed || 0) < conv.totalMessageCount) {
    return false;
  }
  return true;
}

export async function getStoredAnalysisByKeyMap(): Promise<Map<string, any>> {
  const rows = await fetchStoredAnalysisRows();
  const map = new Map<string, any>();
  for (const r of rows) {
    map.set(r.conversationKey, r);
  }
  return map;
}

const STALE_LOCK_MS = 3 * 60 * 1000;

/**
 * Concurrency-safe claim before calling Gemini on a conversation.
 * Prevents two concurrent batch runs from analyzing the exact same conversation simultaneously.
 */
export async function claimSmsConversationForAnalysis(
  conv: CollectedSmsConversation
): Promise<{ claimed: boolean; existingRow?: any }> {
  await ensureSmsConversationAnalysesInitialized();
  const now = new Date();
  const staleBefore = new Date(now.getTime() - STALE_LOCK_MS);

  if (isDbConfigured && db) {
    try {
      const result = await db.execute(sql`
        INSERT INTO sms_conversation_analyses (
          conversation_key,
          organization_id,
          lead_id,
          public_lead_id,
          phone,
          phone_last10,
          business_name,
          contact_name,
          category,
          lead_potential_score,
          latest_incoming_message,
          latest_incoming_at,
          latest_message_at,
          last_message_id_seen,
          total_message_count,
          needs_reanalysis,
          processing_status,
          locked_at,
          created_at,
          updated_at
        )
        VALUES (
          ${conv.conversationKey},
          ${conv.organizationId ?? null},
          ${conv.leadId},
          ${conv.publicLeadId},
          ${conv.phone || null},
          ${conv.phoneLast10},
          ${conv.businessName || null},
          ${conv.contactName || null},
          'Unclassified',
          0,
          ${conv.latestIncomingMessage},
          ${conv.latestIncomingAt ? new Date(conv.latestIncomingAt) : null},
          ${conv.latestMessageAt ? new Date(conv.latestMessageAt) : null},
          ${conv.lastMessageIdSeen},
          ${conv.totalMessageCount},
          TRUE,
          'PROCESSING',
          ${now},
          ${now},
          ${now}
        )
        ON CONFLICT (conversation_key) DO UPDATE SET
          organization_id = COALESCE(sms_conversation_analyses.organization_id, EXCLUDED.organization_id),
          lead_id = COALESCE(EXCLUDED.lead_id, sms_conversation_analyses.lead_id),
          public_lead_id = COALESCE(EXCLUDED.public_lead_id, sms_conversation_analyses.public_lead_id),
          phone = COALESCE(EXCLUDED.phone, sms_conversation_analyses.phone),
          phone_last10 = COALESCE(EXCLUDED.phone_last10, sms_conversation_analyses.phone_last10),
          business_name = COALESCE(EXCLUDED.business_name, sms_conversation_analyses.business_name),
          contact_name = COALESCE(EXCLUDED.contact_name, sms_conversation_analyses.contact_name),
          processing_status = 'PROCESSING',
          locked_at = ${now},
          updated_at = ${now}
        WHERE
          sms_conversation_analyses.processing_status <> 'PROCESSING'
          OR sms_conversation_analyses.locked_at IS NULL
          OR sms_conversation_analyses.locked_at < ${staleBefore}
        RETURNING *
      `);
      const rows = (result as any)?.rows || [];
      if (rows.length === 0) {
        return { claimed: false };
      }
      return { claimed: true, existingRow: rows[0] };
    } catch (err: any) {
      console.warn('[Sophia SMS Analyzer] DB claim warning:', formatSmsPersistErrorForLog(err));
    }
  }

  // In-memory concurrency claim
  const existing = inMemorySmsConversationAnalyses.find(
    (r) => r.conversationKey === conv.conversationKey
  );
  if (existing) {
    const lockedMs = existing.lockedAt ? new Date(existing.lockedAt).getTime() : 0;
    if (existing.processingStatus === 'PROCESSING' && lockedMs > staleBefore.getTime()) {
      return { claimed: false };
    }
    existing.organizationId = existing.organizationId ?? (conv.organizationId ?? null);
    existing.leadId = existing.leadId ?? conv.leadId;
    existing.publicLeadId = existing.publicLeadId ?? conv.publicLeadId;
    existing.phone = conv.phone || existing.phone;
    existing.phoneLast10 = conv.phoneLast10 || existing.phoneLast10;
    existing.businessName = conv.businessName || existing.businessName;
    existing.contactName = conv.contactName || existing.contactName;
    existing.processingStatus = 'PROCESSING';
    existing.lockedAt = now;
    existing.updatedAt = now;
    return { claimed: true, existingRow: existing };
  }

  const created = {
    id: nextInMemoryAnalysisId++,
    conversationKey: conv.conversationKey,
    organizationId: conv.organizationId ?? null,
    leadId: conv.leadId,
    publicLeadId: conv.publicLeadId,
    phone: conv.phone,
    phoneLast10: conv.phoneLast10,
    businessName: conv.businessName,
    contactName: conv.contactName,
    category: 'Unclassified',
    leadPotentialScore: 0,
    buyingIntent: null,
    sentiment: 'Neutral',
    identifiedServiceOpportunity: null,
    latestIncomingMessage: conv.latestIncomingMessage,
    latestIncomingAt: conv.latestIncomingAt ? new Date(conv.latestIncomingAt) : null,
    latestMessageAt: conv.latestMessageAt ? new Date(conv.latestMessageAt) : null,
    reasonSummary: null,
    evidenceMessages: [],
    recommendedNextAction: null,
    suggestedFollowUpMessage: null,
    lastAnalyzedMessageId: null,
    lastMessageIdSeen: conv.lastMessageIdSeen,
    messageCountAnalyzed: 0,
    totalMessageCount: conv.totalMessageCount,
    conversationHash: null,
    needsReanalysis: true,
    processingStatus: 'PROCESSING',
    analysisVersion: 0,
    retryCount: 0,
    lastError: null,
    lockedAt: now,
    lastAnalyzedAt: null,
    unlinkedMessages: conv.leadId === null ? conv.messages : null,
    createdAt: now,
    updatedAt: now,
  };
  inMemorySmsConversationAnalyses.push(created);
  return { claimed: true, existingRow: created };
}

export async function saveSmsConversationAnalysisResult(
  conv: CollectedSmsConversation,
  payload: SaveSmsAnalysisPayload
): Promise<any> {
  await ensureSmsConversationAnalysesInitialized();
  const now = new Date();
  const clampedScore = Math.max(0, Math.min(100, Math.round(payload.leadPotentialScore)));

  // If Opted Out, enforce CRM lead suppression immediately (never modify other leads)
  if (payload.category === 'Opted Out' && conv.leadId) {
    if (isDbConfigured && db) {
      try {
        const rows = await db
          .select({ rawPayload: schema.leads.rawPayload })
          .from(schema.leads)
          .where(eq(schema.leads.id, conv.leadId))
          .limit(1);
        const prevRaw = (rows[0]?.rawPayload as Record<string, any>) || {};
        await db
          .update(schema.leads)
          .set({
            doNotContact: true,
            rawPayload: {
              ...prevRaw,
              sms_opt_out: true,
              sms_opt_out_timestamp: prevRaw.sms_opt_out_timestamp || now.toISOString(),
              sms_opt_out_reason:
                prevRaw.sms_opt_out_reason || 'Detected opt-out during Sophia SMS conversation analysis',
            },
            updatedAt: now,
          })
          .where(eq(schema.leads.id, conv.leadId));
      } catch (err: any) {
        console.warn('[Sophia SMS Analyzer] Opt-out lead sync warning:', formatSmsPersistErrorForLog(err));
      }
    }
    const { leads: memLeads } = getInMemorySmsRepositoryRefs();
    const memLead = memLeads.find((l) => l && l.id === conv.leadId);
    if (memLead) {
      memLead.doNotContact = true;
      memLead.rawPayload = {
        ...(memLead.rawPayload || {}),
        sms_opt_out: true,
        sms_opt_out_timestamp: memLead.rawPayload?.sms_opt_out_timestamp || now.toISOString(),
        sms_opt_out_reason:
          memLead.rawPayload?.sms_opt_out_reason || 'Detected opt-out during Sophia SMS conversation analysis',
      };
    }
  }

  if (isDbConfigured && db) {
    try {
      const existingRows = await db
        .select()
        .from(schema.smsConversationAnalyses)
        .where(eq(schema.smsConversationAnalyses.conversationKey, conv.conversationKey))
        .limit(1);
      const existing = existingRows[0];

      // Check if an even newer message arrived while Gemini was analyzing
      const newerArrivedDuringRun =
        existing?.lastMessageIdSeen !== null &&
        existing?.lastMessageIdSeen !== undefined &&
        payload.lastAnalyzedMessageId !== null &&
        Number(existing.lastMessageIdSeen) > Number(payload.lastAnalyzedMessageId);

      const nextStatus: SophiaSmsProcessingStatus = newerArrivedDuringRun ? 'PENDING' : 'COMPLETED';
      const nextNeedsReanalysis = Boolean(newerArrivedDuringRun);
      const nextVersion = Number(existing?.analysisVersion || 0) + 1;

      const values = {
        organizationId: conv.organizationId ?? null,
        leadId: conv.leadId,
        publicLeadId: conv.publicLeadId,
        phone: conv.phone || null,
        phoneLast10: conv.phoneLast10,
        businessName: conv.businessName || null,
        contactName: conv.contactName || null,
        category: payload.category,
        leadPotentialScore: clampedScore,
        buyingIntent: payload.buyingIntent,
        sentiment: payload.sentiment,
        identifiedServiceOpportunity: payload.identifiedServiceOpportunity,
        latestIncomingMessage: conv.latestIncomingMessage,
        latestIncomingAt: conv.latestIncomingAt ? new Date(conv.latestIncomingAt) : null,
        latestMessageAt: conv.latestMessageAt ? new Date(conv.latestMessageAt) : null,
        reasonSummary: payload.reasonSummary,
        evidenceMessages: payload.evidenceMessages,
        recommendedNextAction: payload.recommendedNextAction,
        suggestedFollowUpMessage: payload.suggestedFollowUpMessage,
        lastAnalyzedMessageId: payload.lastAnalyzedMessageId,
        lastMessageIdSeen: Math.max(
          Number(existing?.lastMessageIdSeen || 0),
          Number(conv.lastMessageIdSeen || 0)
        ) || null,
        messageCountAnalyzed: payload.messageCountAnalyzed,
        totalMessageCount: Math.max(
          Number(existing?.totalMessageCount || 0),
          conv.totalMessageCount
        ),
        conversationHash: payload.conversationHash,
        needsReanalysis: nextNeedsReanalysis,
        processingStatus: nextStatus,
        analysisVersion: nextVersion,
        retryCount: 0,
        lastError: null,
        lockedAt: null,
        lastAnalyzedAt: now,
        updatedAt: now,
      };

      const [updated] = await db
        .insert(schema.smsConversationAnalyses)
        .values({
          conversationKey: conv.conversationKey,
          ...values,
          unlinkedMessages: conv.leadId === null ? conv.messages : null,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: schema.smsConversationAnalyses.conversationKey,
          set: values,
        })
        .returning();

      return updated;
    } catch (err: any) {
      console.error('[Sophia SMS Analyzer] Failed to save DB analysis:', formatSmsPersistErrorForLog(err));
      throw err;
    }
  }

  // In-memory parity
  const existing = inMemorySmsConversationAnalyses.find(
    (r) => r.conversationKey === conv.conversationKey
  );
  const newerArrivedDuringRun =
    existing?.lastMessageIdSeen !== null &&
    existing?.lastMessageIdSeen !== undefined &&
    payload.lastAnalyzedMessageId !== null &&
    Number(existing.lastMessageIdSeen) > Number(payload.lastAnalyzedMessageId);

  const nextStatus: SophiaSmsProcessingStatus = newerArrivedDuringRun ? 'PENDING' : 'COMPLETED';
  const nextNeedsReanalysis = Boolean(newerArrivedDuringRun);
  const nextVersion = Number(existing?.analysisVersion || 0) + 1;

  const updatedObj = {
    id: existing?.id ?? nextInMemoryAnalysisId++,
    conversationKey: conv.conversationKey,
    organizationId: conv.organizationId ?? null,
    leadId: conv.leadId,
    publicLeadId: conv.publicLeadId,
    phone: conv.phone || null,
    phoneLast10: conv.phoneLast10,
    businessName: conv.businessName || null,
    contactName: conv.contactName || null,
    category: payload.category,
    leadPotentialScore: clampedScore,
    buyingIntent: payload.buyingIntent,
    sentiment: payload.sentiment,
    identifiedServiceOpportunity: payload.identifiedServiceOpportunity,
    latestIncomingMessage: conv.latestIncomingMessage,
    latestIncomingAt: conv.latestIncomingAt ? new Date(conv.latestIncomingAt) : null,
    latestMessageAt: conv.latestMessageAt ? new Date(conv.latestMessageAt) : null,
    reasonSummary: payload.reasonSummary,
    evidenceMessages: payload.evidenceMessages,
    recommendedNextAction: payload.recommendedNextAction,
    suggestedFollowUpMessage: payload.suggestedFollowUpMessage,
    lastAnalyzedMessageId: payload.lastAnalyzedMessageId,
    lastMessageIdSeen:
      Math.max(Number(existing?.lastMessageIdSeen || 0), Number(conv.lastMessageIdSeen || 0)) ||
      null,
    messageCountAnalyzed: payload.messageCountAnalyzed,
    totalMessageCount: Math.max(Number(existing?.totalMessageCount || 0), conv.totalMessageCount),
    conversationHash: payload.conversationHash,
    needsReanalysis: nextNeedsReanalysis,
    processingStatus: nextStatus,
    analysisVersion: nextVersion,
    retryCount: 0,
    lastError: null,
    lockedAt: null,
    lastAnalyzedAt: now,
    unlinkedMessages: conv.leadId === null ? conv.messages : existing?.unlinkedMessages || null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  if (existing) {
    Object.assign(existing, updatedObj);
  } else {
    inMemorySmsConversationAnalyses.push(updatedObj);
  }
  return updatedObj;
}

export async function markSmsConversationAnalysisFailed(
  conv: CollectedSmsConversation,
  errorMessage: string
): Promise<void> {
  await ensureSmsConversationAnalysesInitialized();
  const now = new Date();
  const cleanErr = String(errorMessage || 'Unknown analysis error').slice(0, 500);

  if (isDbConfigured && db) {
    try {
      await db
        .insert(schema.smsConversationAnalyses)
        .values({
          conversationKey: conv.conversationKey,
          leadId: conv.leadId,
          publicLeadId: conv.publicLeadId,
          phone: conv.phone || null,
          phoneLast10: conv.phoneLast10,
          businessName: conv.businessName || null,
          contactName: conv.contactName || null,
          category: 'Unclassified',
          leadPotentialScore: 0,
          latestIncomingMessage: conv.latestIncomingMessage,
          latestIncomingAt: conv.latestIncomingAt ? new Date(conv.latestIncomingAt) : null,
          latestMessageAt: conv.latestMessageAt ? new Date(conv.latestMessageAt) : null,
          lastMessageIdSeen: conv.lastMessageIdSeen,
          totalMessageCount: conv.totalMessageCount,
          needsReanalysis: true,
          processingStatus: 'FAILED',
          retryCount: 1,
          lastError: cleanErr,
          lockedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.smsConversationAnalyses.conversationKey,
          set: {
            processingStatus: 'FAILED',
            needsReanalysis: true,
            retryCount: sql`${schema.smsConversationAnalyses.retryCount} + 1`,
            lastError: cleanErr,
            lockedAt: null,
            updatedAt: now,
          },
        });
      return;
    } catch (err: any) {
      console.warn('[Sophia SMS Analyzer] Failed to record DB failure:', formatSmsPersistErrorForLog(err));
    }
  }

  const existing = inMemorySmsConversationAnalyses.find(
    (r) => r.conversationKey === conv.conversationKey
  );
  if (existing) {
    existing.processingStatus = 'FAILED';
    existing.needsReanalysis = true;
    existing.retryCount = Number(existing.retryCount || 0) + 1;
    existing.lastError = cleanErr;
    existing.lockedAt = null;
    existing.updatedAt = now;
  } else {
    inMemorySmsConversationAnalyses.push({
      id: nextInMemoryAnalysisId++,
      conversationKey: conv.conversationKey,
      leadId: conv.leadId,
      publicLeadId: conv.publicLeadId,
      phone: conv.phone || null,
      phoneLast10: conv.phoneLast10,
      businessName: conv.businessName || null,
      contactName: conv.contactName || null,
      category: 'Unclassified',
      leadPotentialScore: 0,
      latestIncomingMessage: conv.latestIncomingMessage,
      latestIncomingAt: conv.latestIncomingAt ? new Date(conv.latestIncomingAt) : null,
      latestMessageAt: conv.latestMessageAt ? new Date(conv.latestMessageAt) : null,
      lastAnalyzedMessageId: null,
      lastMessageIdSeen: conv.lastMessageIdSeen,
      messageCountAnalyzed: 0,
      totalMessageCount: conv.totalMessageCount,
      conversationHash: null,
      needsReanalysis: true,
      processingStatus: 'FAILED',
      analysisVersion: 0,
      retryCount: 1,
      lastError: cleanErr,
      lockedAt: null,
      lastAnalyzedAt: null,
      unlinkedMessages: conv.leadId === null ? conv.messages : null,
      createdAt: now,
      updatedAt: now,
    });
  }
}

function hydrateAnalysisRecord(
  conv: CollectedSmsConversation,
  stored: any | undefined,
  includeMessages = false
): SophiaSmsConversationAnalysis {
  const isCompleted = stored?.processingStatus === 'COMPLETED';
  const upToDate = isStoredAnalysisUpToDate(stored, conv);
  const effectiveCategory: SophiaSmsCategory =
    conv.doNotContact || stored?.category === 'Opted Out'
      ? 'Opted Out'
      : (stored?.category as SophiaSmsCategory) || 'Unclassified';

  const score =
    effectiveCategory === 'Opted Out'
      ? 0
      : isCompleted
      ? Number(stored?.leadPotentialScore ?? 0)
      : Number(stored?.leadPotentialScore ?? 0);

  const status: SophiaSmsProcessingStatus = !stored
    ? 'PENDING'
    : upToDate
    ? 'COMPLETED'
    : stored.processingStatus === 'PROCESSING'
    ? 'PROCESSING'
    : stored.processingStatus === 'FAILED'
    ? 'FAILED'
    : isCompleted && !upToDate
    ? 'PENDING'
    : (stored.processingStatus as SophiaSmsProcessingStatus);

  const needsReanalysis = !upToDate;

  return {
    conversationKey: conv.conversationKey,
    leadId: conv.leadId,
    publicLeadId: conv.publicLeadId,
    isLinkedToLead: conv.isLinkedToLead,
    phone: conv.phone,
    phoneLast10: conv.phoneLast10,
    businessName: conv.businessName,
    contactName: conv.contactName,
    niche: conv.niche,
    city: conv.city,
    category: effectiveCategory,
    leadPotentialScore: score,
    scoreTier: computeScoreTier(score),
    buyingIntent:
      effectiveCategory === 'Opted Out'
        ? 'Opted Out'
        : stored?.buyingIntent || (isCompleted ? 'Unclear' : 'Awaiting Analysis'),
    sentiment: stored?.sentiment || (effectiveCategory === 'Opted Out' ? 'Negative' : 'Neutral'),
    identifiedServiceOpportunity:
      stored?.identifiedServiceOpportunity || conv.recommendedService || 'General Digital Growth',
    latestIncomingMessage: conv.latestIncomingMessage,
    latestIncomingAt: conv.latestIncomingAt,
    latestMessageAt: conv.latestMessageAt,
    reasonSummary:
      stored?.reasonSummary ||
      (status === 'FAILED'
        ? `Analysis failed: ${stored?.lastError || 'Unknown error'}`
        : 'Conversation awaiting Sophia AI analysis.'),
    evidenceMessages: Array.isArray(stored?.evidenceMessages) ? stored.evidenceMessages : [],
    recommendedNextAction:
      effectiveCategory === 'Opted Out'
        ? 'Suppress all future SMS outreach immediately (Opt-Out honored).'
        : stored?.recommendedNextAction || 'Run Sophia analysis to evaluate buying intent.',
    suggestedFollowUpMessage:
      effectiveCategory === 'Opted Out' || effectiveCategory === 'Wrong Number'
        ? ''
        : stored?.suggestedFollowUpMessage || '',
    lastAnalyzedMessageId:
      stored?.lastAnalyzedMessageId !== undefined && stored?.lastAnalyzedMessageId !== null
        ? Number(stored.lastAnalyzedMessageId)
        : null,
    lastMessageIdSeen: conv.lastMessageIdSeen,
    messageCountAnalyzed: Number(stored?.messageCountAnalyzed || 0),
    totalMessageCount: conv.totalMessageCount,
    needsReanalysis,
    processingStatus: status,
    analysisVersion: Number(stored?.analysisVersion || 0),
    retryCount: Number(stored?.retryCount || 0),
    lastError: stored?.lastError || null,
    lastAnalyzedAt: toIsoOrNull(stored?.lastAnalyzedAt),
    leadScore: conv.leadScore,
    pipelineStage: conv.pipelineStage,
    doNotContact: conv.doNotContact || effectiveCategory === 'Opted Out',
    ...(includeMessages ? { messages: conv.messages } : {}),
  };
}

/**
 * Pure read-only dashboard query. NEVER invokes Gemini on page loads or GET requests.
 */
export async function getSmsConversationAnalyzerOverview(options?: {
  user?: { id: number; role: string; organizationId?: number | null };
}): Promise<SophiaSmsAnalyzerOverview> {
  const [conversations, storedMap] = await Promise.all([
    collectSmsConversationsForAnalysis({ user: options?.user }),
    getStoredAnalysisByKeyMap(),
  ]);

  const hydrated: SophiaSmsConversationAnalysis[] = conversations.map((conv) =>
    hydrateAnalysisRecord(conv, storedMap.get(conv.conversationKey), false)
  );

  // Sort strictly by:
  // 1) Analyzed / opportunities first (or highest leadPotentialScore desc),
  // 2) Strongest buying intent,
  // 3) Most recent meaningful incoming reply (then latestMessageAt)
  hydrated.sort((a, b) => {
    const scoreDiff = b.leadPotentialScore - a.leadPotentialScore;
    if (scoreDiff !== 0) return scoreDiff;

    const intentDiff =
      getCategoryIntentRank(b.category, b.buyingIntent) -
      getCategoryIntentRank(a.category, a.buyingIntent);
    if (intentDiff !== 0) return intentDiff;

    const aInc = parseTsMs(a.latestIncomingAt);
    const bInc = parseTsMs(b.latestIncomingAt);
    if (bInc !== aInc) return bInc - aInc;

    return parseTsMs(b.latestMessageAt) - parseTsMs(a.latestMessageAt);
  });

  let totalAnalyzed = 0;
  let potentialLeadsCount = 0;
  let highPotentialCount = 0;
  let interestedCount = 0;
  let followUpCount = 0;
  let readyToBuyCount = 0;
  let notInterestedCount = 0;
  let wrongNumberCount = 0;
  let optedOutCount = 0;
  let unclassifiedCount = 0;
  let awaitingAnalysisCount = 0;
  let pendingCount = 0;
  let failedCount = 0;
  let newMessagesAwaitingCount = 0;
  let maxAnalyzedAtMs = 0;

  for (const item of hydrated) {
    const stored = storedMap.get(item.conversationKey);
    const hasCompletedVersion = Boolean(stored && stored.lastAnalyzedAt);
    if (hasCompletedVersion && item.processingStatus === 'COMPLETED') {
      totalAnalyzed += 1;
    } else if (hasCompletedVersion && item.analysisVersion > 0 && item.processingStatus !== 'FAILED') {
      // Previously analyzed, currently awaiting re-analysis for newer messages
      totalAnalyzed += 1;
    }

    if (item.lastAnalyzedAt) {
      const ms = parseTsMs(item.lastAnalyzedAt);
      if (ms > maxAnalyzedAtMs) maxAnalyzedAtMs = ms;
    }

    if (item.processingStatus === 'FAILED') {
      failedCount += 1;
    }
    if (item.needsReanalysis || item.processingStatus === 'PENDING' || item.processingStatus === 'PROCESSING') {
      awaitingAnalysisCount += 1;
      pendingCount += 1;
      const diffMsgs = Math.max(0, item.totalMessageCount - item.messageCountAnalyzed);
      newMessagesAwaitingCount += diffMsgs > 0 ? diffMsgs : 1;
    }

    switch (item.category) {
      case 'Potential Lead':
        interestedCount += 1;
        potentialLeadsCount += 1;
        if (item.leadPotentialScore >= 75) highPotentialCount += 1;
        break;
      case 'Interested – Follow Up':
        followUpCount += 1;
        potentialLeadsCount += 1;
        if (item.leadPotentialScore >= 75) highPotentialCount += 1;
        break;
      case 'Ready to Buy':
        readyToBuyCount += 1;
        potentialLeadsCount += 1;
        if (item.leadPotentialScore >= 75) highPotentialCount += 1;
        break;
      case 'Not Interested':
        notInterestedCount += 1;
        break;
      case 'Wrong Number':
        wrongNumberCount += 1;
        break;
      case 'Opted Out':
        optedOutCount += 1;
        break;
      case 'Uncertain':
      case 'Unclassified':
      default:
        unclassifiedCount += 1;
        break;
    }
  }

  const metrics: SophiaSmsAnalyzerMetrics = {
    totalConversations: hydrated.length,
    totalAnalyzed,
    potentialLeadsCount,
    highPotentialCount,
    interestedCount,
    followUpCount,
    readyToBuyCount,
    notInterestedCount,
    wrongNumberCount,
    optedOutCount,
    unclassifiedCount,
    awaitingAnalysisCount,
    pendingCount,
    failedCount,
    newMessagesAwaitingCount,
    lastAnalysisAt: maxAnalyzedAtMs > 0 ? new Date(maxAnalyzedAtMs).toISOString() : null,
  };

  return {
    metrics,
    conversations: hydrated,
  };
}

export async function getSmsConversationAnalysisDetail(options: {
  user?: { id: number; role: string; organizationId?: number | null };
  conversationKey: string;
}): Promise<{
  status: 'ok' | 'not_found' | 'forbidden';
  analysis?: SophiaSmsConversationAnalysis;
}> {
  const key = String(options.conversationKey || '').trim();
  if (!key) return { status: 'not_found' };

  const [allConversations, storedMap] = await Promise.all([
    collectSmsConversationsForAnalysis({ user: options.user, conversationKeys: [key] }),
    getStoredAnalysisByKeyMap(),
  ]);

  const conv = allConversations.find((c) => c.conversationKey === key);
  if (!conv) return { status: 'not_found' };

  if (options.user) {
    if (conv.isLinkedToLead) {
      if (
        !canUserAccessLead(options.user, {
          assignedUserId: conv.assignedUserId,
          organizationId: conv.organizationId,
          deletedAt: null,
        })
      ) {
        return { status: 'forbidden' };
      }
    } else if (
      isRestrictedSalesRole(options.user.role) ||
      Number(conv.organizationId ?? 1) !== Number(options.user.organizationId)
    ) {
      return { status: 'forbidden' };
    }
  }

  return {
    status: 'ok',
    analysis: hydrateAnalysisRecord(conv, storedMap.get(conv.conversationKey), true),
  };
}
