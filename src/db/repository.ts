import { eq, ilike, or, and, desc, asc, sql, inArray } from 'drizzle-orm';
import { db, isDbConfigured, getDatabaseDetails } from './index.js';
import { withOrganizationTransaction, runWithServiceContext } from './rls.js';
import { normalizeSmsTextForDedupe } from '../utils/smsTextNormalize.js';
import * as schema from './schema.js';
import { OREGON_CCB_LEADS } from '../data/ccbLeadsData.js';
import { TeamMemberPerformance } from '../types.js';
import { AppRole, ROLE_DISPLAY_TITLES } from '../constants.js';
import { normalizeAppRole, formatOwnerDisplay, getDefaultLeadOwner } from '../utils/roleUtils.js';
import { checkInboundSmsAction } from '../utils/smsOptOut.js';
import {
  formatSmsPersistErrorForLog,
  insertSmsRowWithConflictFallback,
} from '../server/smsPersist.js';
import { validateYelpUrl, hasYelpUrlField, resolveYelpUrlAlias } from '../utils/yelpUrl.js';
import { mapDbLeadRowToLead } from '../utils/leadMapper.js';
import {
  LeadPageQueryContext,
  normalizePageContext,
  filterAndSortLeads,
  getPaginatedPageLeads,
  verifyAllSelectedIdsBelongToPage,
} from '../utils/leadSelection.js';
import {
  findDuplicateMatches,
  buildDedupIndex,
  addToDedupIndex,
  findDuplicateMatchesIndexed,
  buildDuplicateAuditReport,
  choosePrimaryAndMergePayload,
  extractLeadDedupSnapshot,
  normalizePhoneForDedup,
  isMeaningfulValue,
  computeLeadDedupKeys,
  computeNonDestructiveEnrichment,
  canonicalPossiblePairKey,
  simulateImportDedupe,
} from '../utils/leadDeduplication.js';
import {
  __resetInMemorySmsAnalyses,
  markSmsConversationNeedsAnalysis,
} from './smsAnalysisRepository.js';
import {
  SmsMediaAttachment,
  normalizeSmsMediaList,
  formatMmsPreviewText,
} from '../utils/smsMedia.js';
import {
  registerInMemorySmsRepositoryRefsProvider,
  getInMemorySmsRepositoryRefs,
  normalizePhoneDigits,
  getPhoneLast10,
  isRestrictedSalesRole,
  canUserAccessLead,
} from './repositoryShared.js';
import {
  inMemoryLeads,
  inMemoryClients,
  inMemoryActivities,
  inMemoryAuditLogs,
  inMemoryAiContent,
  inMemoryWebhookEvents,
  inMemoryAutomationRuns,
  inMemoryIntegrations,
  inMemoryUsers,
  inMemorySmsReadStates,
  inMemorySmsSendAttempts,
  inMemorySmsOptOuts,
  inMemoryContactConsents,
  nextInMemorySmsId,
  nextInMemorySmsReadStateId,
  nextInMemorySmsAttemptId,
  nextInMemorySmsOptOutId,
  nextInMemoryConsentId,
  smsSendAttemptsInitPromise,
  smsOptOutsInitPromise,
  contactConsentsInitPromise,
  smsReadInitPromise,
  cachedTrackingStartedAt,
  leadsYelpColumnInitPromise,
  leadDedupBackupsInitPromise,
  leadDedupDismissalsInitPromise,
  leadDedupProtectionInitPromise,
  inMemoryDedupBackups,
  inMemoryDedupDismissals,
  inMemoryAutoArchiveSettings,
  lastAutoArchiveSweepAt,
  autoArchiveSweepPromise,
  inMemoryOrphanSms,
  smsContactedReconcilePromise,
  lastSmsContactedReconcileAt,
  lastSmsReconcileReport,
  inMemorySettingsByOrg,
  inFlightSmsByExternalId,
  inFlightWebhookEventsByExternalId,
  inFlightRecipientLocks,
  repoState,
  defaultAgencySettingsForOrg,
  inMemorySettingsForOrg,
  seedInMemoryAgencySettings,
  removeInMemoryAgencySettings,
  withInMemoryLeadWriteLock,
} from './repositoryState.js';
export { defaultAgencySettingsForOrg, seedInMemoryAgencySettings, removeInMemoryAgencySettings };
import {
  ensureLeadsYelpUrlColumn,
  ensureLeadDedupBackupsTable,
  ensureLeadDedupDismissalsTable,
  ensureLeadDeduplicationProtection,
} from './leadDedupSchema.js';
export {
  ensureLeadsYelpUrlColumn,
  ensureLeadDedupBackupsTable,
  ensureLeadDedupDismissalsTable,
  ensureLeadDeduplicationProtection,
};
import type { SmsReconciliationResult, NoReplySmsArchiveSettings, NoReplySmsArchiveCandidate, NoReplySmsArchiveResult, NoReplySmsArchiveSummary } from './repositoryState.js';
export type { SmsReconciliationResult, NoReplySmsArchiveSettings, NoReplySmsArchiveCandidate, NoReplySmsArchiveResult, NoReplySmsArchiveSummary };

import { isFailedSmsStatus, isQualifiedSmsContact, isSafePgInt, parseDateSafe } from './repositoryShared.js';
export { isFailedSmsStatus, isQualifiedSmsContact };
export { resolveDbUserByAuthWithClient, resolveDbUserByAuth, __upsertInMemoryUserForTest, findDbUserByEmail, createDbInviteUser, findDbInvitedUserByTokenCandidates, updateDbInviteUser, lookupOnboardingIdentity, registerInMemoryProvisionedUser, listInMemoryUsersForOrganization, listDbTeamUsers, getDbTeamUser, updateDbTeamUser, deleteDbInvitedUser, removeInMemoryProvisionedUser, maxInMemoryOrganizationId, getOnboardingAutoDetectCounts } from './usersRepository.js';
export type { OnboardingIdentityUser, TeamUserRecord, TeamUserPatch } from './usersRepository.js';
export { getDbClients, getDbDashboardMetrics, getDbTeamPerformance, getDbAgencySettings, updateDbAgencySettings, getDbSystemHealth, getDbActivities, getDbAuditLogs } from './dashboardRepository.js';
export { STANDARD_LEAD_CHILD_TABLES, generateDbDuplicateReport, listDbDuplicateBackups, executeDbDuplicateCleanup, restoreDbDuplicateCleanup, mergeDbDuplicatePair, dismissDbPossibleDuplicatePair, unlinkDbMismatchedMapsUrl } from './duplicateRepository.js';
export { getDbNoReplySmsArchiveSettings, updateDbNoReplySmsArchiveSettings, archiveNoReplySmsLeads, getNoReplySmsArchiveSummary, runAutoArchiveNoReplySmsIfDue } from './noReplyArchiveRepository.js';
import { STANDARD_LEAD_CHILD_TABLES } from './duplicateRepository.js';
import { getDbLeadById } from './leadReadRepository.js';
export { getDbLeadById };
import { runAutoArchiveNoReplySmsIfDue } from './noReplyArchiveRepository.js';
export {
  getInMemorySmsRepositoryRefs,
  normalizePhoneDigits,
  getPhoneLast10,
  isRestrictedSalesRole,
  canUserAccessLead,
};

export class LeadDuplicateConflictError extends Error {
  statusCode = 409;
  duplicate = true;
  classification: 'confirmed' | 'possible';
  matchReason: string;
  matchedFields: string[];
  serialNo: string | null;
  existingLead: any;
  possibleMatches: any[];

  constructor(params: {
    classification: 'confirmed' | 'possible';
    matchReason: string;
    matchedFields?: string[];
    serialNo?: string | null;
    existingLead?: any;
    possibleMatches?: any[];
  }) {
    super(`Duplicate lead detected (${params.matchReason}). Existing Serial No.: ${params.serialNo || 'N/A'}`);
    this.name = 'LeadDuplicateConflictError';
    this.classification = params.classification;
    this.matchReason = params.matchReason;
    this.matchedFields = params.matchedFields || [];
    this.serialNo = params.serialNo ?? null;
    this.existingLead = params.existingLead || null;
    this.possibleMatches = params.possibleMatches || [];
  }
}


/**
 * leads.lead_id is globally unique, but the dedupe pool is org-scoped and
 * excludes soft-deleted rows. A preview-new row whose mapped Lead ID sits
 * on an archived/other-org record would otherwise fail insert as a
 * duplicate, breaking preview=import parity (valid rows must be created).
 * Suffix only that collision; active same-org matches never reach insert
 * (dedupe confirms them first).
 */
export function resolveUniqueLeadIdForImport(leadId: string, takenLeadIds: Set<string>): string {
  const base = String(leadId || '').trim() || `MCA-${Date.now()}`;
  if (!takenLeadIds.has(base.toLowerCase())) {
    takenLeadIds.add(base.toLowerCase());
    return base;
  }
  for (let n = 2; ; n++) {
    const candidate = `${base}-R${n}`;
    if (!takenLeadIds.has(candidate.toLowerCase())) {
      takenLeadIds.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

function resolveSafeDedupKeys(
  rawKeys: {
    normalizedPhone: string | null;
    normalizedDomain: string | null;
    normalizedNameCity: string | null;
  },
  activeLeads: any[],
  excludeLeadId?: number | string
): {
  normalizedPhone: string | null;
  normalizedDomain: string | null;
  normalizedNameCity: string | null;
} {
  const exStr = excludeLeadId !== undefined && excludeLeadId !== null ? String(excludeLeadId) : null;
  let normalizedPhone = rawKeys.normalizedPhone;
  let normalizedDomain = rawKeys.normalizedDomain;

  for (const row of activeLeads || []) {
    if (!row || row.deletedAt) continue;
    if (exStr && (String(row.id) === exStr || String(row.leadId || '') === exStr)) continue;
    const rowKeys =
      row.normalizedPhone !== undefined || row.normalizedDomain !== undefined
        ? {
            normalizedPhone: row.normalizedPhone ?? null,
            normalizedDomain: row.normalizedDomain ?? null,
          }
        : computeLeadDedupKeys(row);
    if (normalizedPhone && rowKeys.normalizedPhone === normalizedPhone) {
      normalizedPhone = null;
    }
    if (normalizedDomain && rowKeys.normalizedDomain === normalizedDomain) {
      normalizedDomain = null;
    }
  }

  return {
    normalizedPhone,
    normalizedDomain,
    normalizedNameCity: rawKeys.normalizedNameCity,
  };
}

// ==========================================
// IN-MEMORY RESILIENT STATE STORAGE
// ==========================================










registerInMemorySmsRepositoryRefsProvider(() => ({
  leads: inMemoryLeads,
  orphanSms: inMemoryOrphanSms,
}));




function isNewLeadStatusValue(status?: string | null): boolean {
  const norm = String(status || '').trim().toLowerCase().replace(/[-_\s]+/g, ' ');
  return !norm || norm === 'new lead' || norm === 'new' || norm === 'new leads';
}


function reconcileInMemorySmsState(): SmsReconciliationResult {
  let correctedLeads = 0;
  let linkedOrphanSms = 0;
  let activitiesCreated = 0;

  const activeLeads = inMemoryLeads.filter((l) => l && !l.deletedAt);
  const activeByLast10 = new Map<string, any>();
  const activeById = new Map<number, any>();

  for (const mem of activeLeads) {
    if (typeof mem.id === 'number') activeById.set(mem.id, mem);
    const last10 = getPhoneLast10(mem.phoneE164 || mem.phone);
    if (last10 && !activeByLast10.has(last10)) {
      activeByLast10.set(last10, mem);
    }
  }

  // 1. Relink orphan SMS or SMS on deleted leads when an active lead matches by normalized phone
  const remainingOrphans: any[] = [];
  for (const orphan of inMemoryOrphanSms) {
    const last10 = getPhoneLast10(orphan?.phone);
    const targetLead =
      (orphan?.leadId && activeById.get(Number(orphan.leadId))) ||
      (last10 ? activeByLast10.get(last10) : undefined);
    if (targetLead) {
      orphan.leadId = targetLead.id;
      if (!Array.isArray(targetLead.sms)) targetLead.sms = [];
      const alreadyOnLead = targetLead.sms.some(
        (m: any) =>
          m.id === orphan.id ||
          (orphan.externalMessageId && m.externalMessageId === orphan.externalMessageId)
      );
      if (!alreadyOnLead) {
        targetLead.sms.unshift(orphan);
      }
      linkedOrphanSms++;
    } else {
      remainingOrphans.push(orphan);
    }
  }
  repoState.inMemoryOrphanSms = remainingOrphans;

  for (const deletedLead of inMemoryLeads.filter((l) => l && l.deletedAt)) {
    if (!Array.isArray(deletedLead.sms) || deletedLead.sms.length === 0) continue;
    const stillUnlinked: any[] = [];
    for (const msg of deletedLead.sms) {
      const last10 = getPhoneLast10(msg?.phone || deletedLead.phoneE164 || deletedLead.phone);
      const targetLead = last10 ? activeByLast10.get(last10) : undefined;
      if (targetLead) {
        msg.leadId = targetLead.id;
        if (!Array.isArray(targetLead.sms)) targetLead.sms = [];
        const alreadyOnLead = targetLead.sms.some(
          (m: any) =>
            m.id === msg.id ||
            (msg.externalMessageId && m.externalMessageId === msg.externalMessageId)
        );
        if (!alreadyOnLead) {
          targetLead.sms.unshift(msg);
        }
        linkedOrphanSms++;
      } else {
        stillUnlinked.push(msg);
      }
    }
    deletedLead.sms = stillUnlinked;
  }

  // 2. Count matched & unmatched SMS and reconcile lead stages/timestamps without downgrading later stages
  let matchedSmsRecords = 0;
  let unmatchedSmsRecords = inMemoryOrphanSms.length;
  for (const deletedLead of inMemoryLeads.filter((l) => l && l.deletedAt)) {
    unmatchedSmsRecords += Array.isArray(deletedLead.sms) ? deletedLead.sms.length : 0;
  }

  for (const mem of activeLeads) {
    const leadSmsList: any[] = Array.isArray(mem.sms) ? mem.sms : [];
    matchedSmsRecords += leadSmsList.length;

    // Backfill missing in-memory activities idempotently
    for (const m of leadSmsList) {
      const dir = String(m?.direction || 'Outbound').toLowerCase();
      const st = String(m?.status || 'Sent').toUpperCase();
      const expectedType =
        dir === 'inbound'
          ? st === 'OPTED_OUT'
            ? 'contact_opted_out'
            : 'sms_received'
          : isFailedSmsStatus(st)
          ? 'sms_failed'
          : 'sms_sent';
      const hasAct = inMemoryActivities.some(
        (a) =>
          a.leadId === mem.id &&
          (a.metadata?.smsId === m.id ||
            (m.externalMessageId && a.metadata?.externalMessageId === m.externalMessageId))
      );
      if (!hasAct) {
        inMemoryActivities.unshift({
          id: inMemoryActivities.length + 1,
          leadId: mem.id,
          activityType: expectedType,
          title:
            expectedType === 'contact_opted_out'
              ? `Contact Opted Out via SMS: ${mem.businessName || m.phone}`
              : expectedType === 'sms_received'
              ? `Inbound SMS Received: ${mem.businessName || m.phone}`
              : expectedType === 'sms_failed'
              ? `SMS Failed to ${m.phone}`
              : `SMS Sent to ${m.phone}`,
          description: String(m.message || '').slice(0, 120),
          metadata: {
            smsId: m.id,
            externalMessageId: m.externalMessageId,
            phone: m.phone,
            status: m.status,
            direction: dir === 'inbound' ? 'INBOUND' : 'OUTBOUND',
            method: 'SMS',
          },
          createdAt: parseDateSafe(m.sentAt || m.createdAt) || new Date(),
        });
        activitiesCreated++;
      }
    }

    const qualifiedSms = leadSmsList.filter((m) => isQualifiedSmsContact(m));
    const qualifiedActivities = inMemoryActivities.filter(
      (a) =>
        a.leadId === mem.id &&
        (a.activityType === 'sms_sent' || a.activityType === 'sms_delivered') &&
        !isFailedSmsStatus(a.metadata?.status)
    );
    const hasSmsLabel = mem.rawPayload?.first_connection_label === 'SMS-1';

    if (qualifiedSms.length === 0 && qualifiedActivities.length === 0 && !hasSmsLabel) {
      continue;
    }

    const allQualifiedDates = [
      ...qualifiedSms.map((m) => parseDateSafe(m.sentAt || m.createdAt)),
      ...qualifiedActivities.map((a) => parseDateSafe(a.createdAt)),
      parseDateSafe(mem.firstConnectionAttempt),
    ].filter((d): d is Date => Boolean(d));

    const outboundDates = [
      ...qualifiedSms
        .filter((m) => String(m?.direction || 'outbound').toLowerCase() !== 'inbound')
        .map((m) => parseDateSafe(m.sentAt || m.createdAt)),
      ...qualifiedActivities.map((a) => parseDateSafe(a.createdAt)),
    ].filter((d): d is Date => Boolean(d));

    const earliestDate =
      allQualifiedDates.length > 0
        ? new Date(Math.min(...allQualifiedDates.map((d) => d.getTime())))
        : new Date();
    const latestContactedDate =
      outboundDates.length > 0
        ? new Date(Math.max(...outboundDates.map((d) => d.getTime())))
        : earliestDate;
    const latestActivityDate =
      allQualifiedDates.length > 0
        ? new Date(Math.max(...allQualifiedDates.map((d) => d.getTime())))
        : earliestDate;

    const wasNew = isNewLeadStatusValue(mem.leadStatus);
    if (wasNew) {
      const prev = mem.leadStatus || 'New Lead';
      mem.leadStatus = 'Contacted';
      correctedLeads++;
      mem.statusHistory = mem.statusHistory || [];
      mem.statusHistory.unshift({
        id: Date.now() + Math.floor(Math.random() * 1000),
        leadId: mem.id,
        previousStatus: prev,
        newStatus: 'Contacted',
        changedBy: 'CRM Automation',
        reason: 'Automatic: reconciled existing SMS outreach to Contacted',
        createdAt: new Date(),
      });
    }

    mem.firstConnectionAttempt = mem.firstConnectionAttempt || earliestDate;
    mem.rawPayload = {
      ...(mem.rawPayload || {}),
      first_connection_label: mem.rawPayload?.first_connection_label || 'SMS-1',
      first_connection_attempt:
        mem.rawPayload?.first_connection_attempt ||
        new Date(mem.firstConnectionAttempt).toISOString(),
      pipeline_stage: mem.leadStatus || 'Contacted',
      last_contact_method: mem.rawPayload?.last_contact_method || 'SMS',
      last_contacted_at:
        mem.rawPayload?.last_contacted_at || latestContactedDate.toISOString(),
      last_activity_at:
        mem.rawPayload?.last_activity_at || latestActivityDate.toISOString(),
    };
    const currentUpdated = parseDateSafe(mem.updatedAt);
    if (!currentUpdated || latestActivityDate.getTime() > currentUpdated.getTime()) {
      mem.updatedAt = latestActivityDate;
    }
  }

  return {
    ran: true,
    correctedLeads,
    matchedSmsRecords,
    unmatchedSmsRecords,
    linkedOrphanSms,
    activitiesCreated,
  };
}

export async function reconcileDbContactedFromSms(force = false): Promise<SmsReconciliationResult> {
  const nowMs = Date.now();
  if (smsContactedReconcilePromise) {
    return await smsContactedReconcilePromise;
  }
  if (!force && nowMs - lastSmsContactedReconcileAt < 30000) {
    return {
      ran: false,
      correctedLeads: 0,
      matchedSmsRecords: 0,
      unmatchedSmsRecords: 0,
      linkedOrphanSms: 0,
      activitiesCreated: 0,
    };
  }

  const memResult = reconcileInMemorySmsState();

  if (!isDbConfigured || !db) {
    repoState.lastSmsContactedReconcileAt = nowMs;
    return memResult;
  }

  // Cross-org system sweep: service RLS context regardless of caller.
  const run = runWithServiceContext(async (): Promise<SmsReconciliationResult> => {
    let linkedOrphanSms = memResult.linkedOrphanSms;
    let correctedLeads = memResult.correctedLeads;
    let matchedSmsRecords = memResult.matchedSmsRecords;
    let unmatchedSmsRecords = memResult.unmatchedSmsRecords;
    let activitiesCreated = memResult.activitiesCreated;

    try {
      // 1. Relink orphan SMS or SMS attached to soft-deleted/re-imported leads via normalized phone
      const relinkRes: any = await db.execute(sql.raw(`
        WITH candidate_links AS (
          SELECT DISTINCT ON (m.id)
            m.id AS sms_id,
            l.id AS target_lead_id
          FROM sms_messages m
          LEFT JOIN leads cur ON cur.id = m.lead_id
          JOIN leads l
            ON l.deleted_at IS NULL
           AND length(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g')) >= 10
           AND (
             right(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
             OR right(regexp_replace(coalesce(l.phone_e164, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
           )
          WHERE m.lead_id IS NULL OR cur.id IS NULL OR cur.deleted_at IS NOT NULL
          ORDER BY m.id, l.updated_at DESC NULLS LAST, l.id DESC
        ),
        relinked AS (
          UPDATE sms_messages m
          SET lead_id = c.target_lead_id
          FROM candidate_links c
          WHERE m.id = c.sms_id
            AND m.lead_id IS DISTINCT FROM c.target_lead_id
          RETURNING m.id
        )
        SELECT count(*)::int AS linked_count FROM relinked;
      `));
      linkedOrphanSms += Number(relinkRes?.rows?.[0]?.linked_count || 0);

      // 2. Reconcile all leads that have non-failed SMS (by lead_id, normalized phone, activities, or SMS-1)
      //    Never downgrade any stage beyond New Lead; backfill metadata/timestamps cleanly without duplicates.
      const repairRes: any = await db.execute(sql.raw(`
        WITH sms_matched AS (
          SELECT
            m.id AS sms_id,
            l.id AS active_lead_id,
            LOWER(COALESCE(m.direction, '')) AS dir,
            UPPER(COALESCE(m.status, '')) AS st,
            COALESCE(m.sent_at, m.created_at, NOW()) AS msg_ts
          FROM sms_messages m
          JOIN leads l
            ON l.deleted_at IS NULL
           AND (
             m.lead_id = l.id
             OR (
               length(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g')) >= 10
               AND (
                 right(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
                 OR right(regexp_replace(coalesce(l.phone_e164, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
               )
             )
           )
        ),
        lead_sms_rollup AS (
          SELECT
            active_lead_id,
            MIN(msg_ts) FILTER (
              WHERE (
                (dir IN ('outbound', '') AND st NOT IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED'))
                OR (dir = 'inbound' AND st NOT IN ('OPTED_OUT','FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED'))
              )
            ) AS earliest_qualified_ts,
            MAX(msg_ts) FILTER (
              WHERE dir IN ('outbound', '')
                AND st NOT IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
            ) AS latest_outbound_ts,
            MAX(msg_ts) FILTER (
              WHERE st NOT IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
            ) AS latest_activity_ts
          FROM sms_matched
          GROUP BY active_lead_id
        ),
        activity_sms_leads AS (
          SELECT
            a.lead_id AS active_lead_id,
            MIN(COALESCE(a.created_at, NOW())) AS earliest_act_ts,
            MAX(COALESCE(a.created_at, NOW())) AS latest_act_ts
          FROM activities a
          JOIN leads l ON l.id = a.lead_id AND l.deleted_at IS NULL
          WHERE a.activity_type IN ('sms_sent', 'sms_delivered')
            AND UPPER(COALESCE(a.metadata->>'status', '')) NOT IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
          GROUP BY a.lead_id
        ),
        qualified_leads AS (
          SELECT
            l.id,
            COALESCE(r.earliest_qualified_ts, act.earliest_act_ts, l.first_connection_attempt, NOW()) AS effective_first_ts,
            COALESCE(r.latest_outbound_ts, act.latest_act_ts, r.latest_activity_ts, l.first_connection_attempt, NOW()) AS effective_contacted_ts,
            COALESCE(r.latest_activity_ts, act.latest_act_ts, r.latest_outbound_ts, l.updated_at, NOW()) AS effective_activity_ts
          FROM leads l
          LEFT JOIN lead_sms_rollup r ON r.active_lead_id = l.id
          LEFT JOIN activity_sms_leads act ON act.active_lead_id = l.id
          WHERE l.deleted_at IS NULL
            AND (
              r.earliest_qualified_ts IS NOT NULL
              OR act.earliest_act_ts IS NOT NULL
              OR COALESCE(l.raw_payload->>'first_connection_label', '') = 'SMS-1'
            )
        ),
        repaired_new AS (
          UPDATE leads l
          SET
            lead_status = 'Contacted',
            first_connection_attempt = COALESCE(l.first_connection_attempt, q.effective_first_ts),
            raw_payload = COALESCE(l.raw_payload, '{}'::jsonb) || jsonb_build_object(
              'first_connection_label', COALESCE(NULLIF(l.raw_payload->>'first_connection_label', ''), 'SMS-1'),
              'first_connection_attempt', COALESCE(
                NULLIF(l.raw_payload->>'first_connection_attempt', ''),
                to_char(COALESCE(l.first_connection_attempt, q.effective_first_ts) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ),
              'pipeline_stage', 'Contacted',
              'last_contact_method', 'SMS',
              'last_contacted_at', COALESCE(
                NULLIF(l.raw_payload->>'last_contacted_at', ''),
                to_char(q.effective_contacted_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ),
              'last_activity_at', COALESCE(
                NULLIF(l.raw_payload->>'last_activity_at', ''),
                to_char(q.effective_activity_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              )
            ),
            updated_at = GREATEST(COALESCE(l.updated_at, NOW()), q.effective_activity_ts)
          FROM qualified_leads q
          WHERE l.id = q.id
            AND (
              l.lead_status IS NULL
              OR LOWER(REGEXP_REPLACE(TRIM(l.lead_status), '[-_\\s]+', ' ', 'g')) IN ('', 'new', 'new lead', 'new leads')
            )
          RETURNING l.id
        ),
        hist_ins AS (
          INSERT INTO lead_status_history (organization_id, lead_id, previous_status, new_status, changed_by, change_source, reason, created_at)
          SELECT COALESCE(l.organization_id, 1), r.id, 'New Lead', 'Contacted', 'CRM Automation', 'Automation', 'Automatic: reconciled existing SMS outreach to Contacted', NOW()
          FROM repaired_new r JOIN leads l ON l.id = r.id
        ),
        metadata_backfill AS (
          UPDATE leads l
          SET
            first_connection_attempt = COALESCE(l.first_connection_attempt, q.effective_first_ts),
            raw_payload = COALESCE(l.raw_payload, '{}'::jsonb) || jsonb_build_object(
              'first_connection_label', COALESCE(NULLIF(l.raw_payload->>'first_connection_label', ''), 'SMS-1'),
              'first_connection_attempt', COALESCE(
                NULLIF(l.raw_payload->>'first_connection_attempt', ''),
                to_char(COALESCE(l.first_connection_attempt, q.effective_first_ts) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ),
              'last_contact_method', COALESCE(NULLIF(l.raw_payload->>'last_contact_method', ''), 'SMS'),
              'last_contacted_at', COALESCE(
                NULLIF(l.raw_payload->>'last_contacted_at', ''),
                to_char(q.effective_contacted_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ),
              'last_activity_at', COALESCE(
                NULLIF(l.raw_payload->>'last_activity_at', ''),
                to_char(q.effective_activity_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              )
            )
          FROM qualified_leads q
          WHERE l.id = q.id
            AND l.id NOT IN (SELECT id FROM repaired_new)
            AND (
              l.first_connection_attempt IS NULL
              OR COALESCE(l.raw_payload->>'first_connection_label', '') = ''
              OR COALESCE(l.raw_payload->>'last_contact_method', '') = ''
              OR COALESCE(l.raw_payload->>'last_contacted_at', '') = ''
              OR COALESCE(l.raw_payload->>'last_activity_at', '') = ''
            )
          RETURNING l.id
        )
        SELECT (SELECT count(*)::int FROM repaired_new) AS corrected_leads;
      `));
      correctedLeads += Number(repairRes?.rows?.[0]?.corrected_leads || 0);

      // 3. Idempotently backfill missing activities rows for historical SMS messages
      const actRes: any = await db.execute(sql.raw(`
        WITH sms_act_candidates AS (
          SELECT DISTINCT ON (m.id)
            m.id AS sms_id,
            l.id AS lead_id,
            l.organization_id,
            m.phone,
            m.message,
            LOWER(COALESCE(m.direction, 'outbound')) AS dir,
            UPPER(COALESCE(m.status, 'SENT')) AS st,
            m.external_message_id,
            COALESCE(m.sent_at, m.created_at, NOW()) AS ts
          FROM sms_messages m
          JOIN leads l
            ON l.deleted_at IS NULL
           AND m.lead_id = l.id
          WHERE NOT EXISTS (
            SELECT 1 FROM activities a
            WHERE a.lead_id = l.id
              AND a.activity_type IN ('sms_sent', 'sms_received', 'sms_failed', 'contact_opted_out')
              AND (
                (a.metadata->>'smsId') = m.id::text
                OR (m.external_message_id IS NOT NULL AND (a.metadata->>'externalMessageId') = m.external_message_id)
              )
          )
        ),
        inserted_acts AS (
          INSERT INTO activities (organization_id, lead_id, activity_type, title, description, metadata, created_at)
          SELECT
            c.organization_id,
            c.lead_id,
            CASE
              WHEN c.dir = 'inbound' AND c.st = 'OPTED_OUT' THEN 'contact_opted_out'
              WHEN c.dir = 'inbound' THEN 'sms_received'
              WHEN c.st IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED') THEN 'sms_failed'
              ELSE 'sms_sent'
            END,
            CASE
              WHEN c.dir = 'inbound' AND c.st = 'OPTED_OUT' THEN 'Contact Opted Out via SMS (' || COALESCE(c.phone, '') || ')'
              WHEN c.dir = 'inbound' THEN 'Inbound SMS Received from ' || COALESCE(c.phone, '')
              WHEN c.st IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED') THEN 'SMS Failed to ' || COALESCE(c.phone, '')
              ELSE 'SMS Sent to ' || COALESCE(c.phone, '')
            END,
            LEFT(COALESCE(c.message, ''), 120),
            jsonb_build_object(
              'smsId', c.sms_id,
              'externalMessageId', c.external_message_id,
              'phone', c.phone,
              'status', c.st,
              'direction', CASE WHEN c.dir = 'inbound' THEN 'INBOUND' ELSE 'OUTBOUND' END,
              'method', 'SMS'
            ),
            c.ts
          FROM sms_act_candidates c
          RETURNING id
        )
        SELECT count(*)::int AS activities_created FROM inserted_acts;
      `));
      activitiesCreated += Number(actRes?.rows?.[0]?.activities_created || 0);

      // 4. Report matched vs unmatched SMS counts
      const statsRes: any = await db.execute(sql.raw(`
        SELECT
          COUNT(*) FILTER (
            WHERE EXISTS (
              SELECT 1 FROM leads l
              WHERE l.deleted_at IS NULL
                AND (
                  m.lead_id = l.id
                  OR (
                    length(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g')) >= 10
                    AND (
                      right(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
                      OR right(regexp_replace(coalesce(l.phone_e164, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
                    )
                  )
                )
            )
          )::int AS matched_count,
          COUNT(*) FILTER (
            WHERE NOT EXISTS (
              SELECT 1 FROM leads l
              WHERE l.deleted_at IS NULL
                AND (
                  m.lead_id = l.id
                  OR (
                    length(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g')) >= 10
                    AND (
                      right(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
                      OR right(regexp_replace(coalesce(l.phone_e164, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
                    )
                  )
                )
            )
          )::int AS unmatched_count
        FROM sms_messages m;
      `));
      matchedSmsRecords = Number(statsRes?.rows?.[0]?.matched_count ?? matchedSmsRecords);
      unmatchedSmsRecords = Number(statsRes?.rows?.[0]?.unmatched_count ?? unmatchedSmsRecords);

      repoState.lastSmsContactedReconcileAt = Date.now();
    } catch (err: any) {
      console.warn('[Leads Reconciliation] reconcileDbContactedFromSms warning:', err?.message);
    } finally {
      repoState.smsContactedReconcilePromise = null;
    }

    const report: SmsReconciliationResult = {
      ran: true,
      correctedLeads,
      matchedSmsRecords,
      unmatchedSmsRecords,
      linkedOrphanSms,
      activitiesCreated,
    };
    repoState.lastSmsReconcileReport = report;
    return report;
  });

  repoState.smsContactedReconcilePromise = run;
  return await run;
}


export async function getDbSmsDiagnostics() {
  if (!isDbConfigured || !db) {
    return { configured: false, lastReconcileReport: lastSmsReconcileReport };
  }
  if (!lastSmsReconcileReport) {
    await reconcileDbContactedFromSms(true).catch(() => null);
  }
  const res: any = await db.execute(sql.raw(`
    SELECT
      (SELECT count(*)::int FROM sms_messages) AS total_sms_messages,
      (SELECT count(*)::int FROM sms_messages WHERE LOWER(COALESCE(direction, 'outbound')) = 'outbound' AND UPPER(COALESCE(status, 'SENT')) NOT IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')) AS outbound_sms_messages,
      (SELECT count(*)::int FROM sms_messages WHERE LOWER(COALESCE(direction, '')) = 'inbound') AS inbound_sms_messages,
      (SELECT count(*)::int FROM sms_messages WHERE UPPER(COALESCE(status, '')) IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')) AS failed_sms_messages,
      (SELECT count(*)::int FROM sms_messages WHERE lead_id IS NULL) AS orphan_sms_messages,
      (SELECT count(*)::int FROM leads WHERE deleted_at IS NULL AND (lead_status IS NULL OR LOWER(REGEXP_REPLACE(TRIM(lead_status), '[-_\\s]+', ' ', 'g')) IN ('', 'new', 'new lead', 'new leads')) AND (
        EXISTS (
          SELECT 1 FROM sms_messages m
          WHERE UPPER(COALESCE(m.status, 'SENT')) NOT IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
            AND (
              m.lead_id = leads.id
              OR (
                length(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g')) >= 10
                AND right(regexp_replace(coalesce(leads.phone_e164, leads.phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
              )
            )
        )
        OR COALESCE(raw_payload->>'first_connection_label', '') = 'SMS-1'
      )) AS active_new_leads_with_sms
  `));
  return {
    configured: true,
    counts: res?.rows?.[0] || null,
    lastReconcileReport: lastSmsReconcileReport,
  };
}

export function isUnlinkedLeadRef(ref: unknown): boolean {
  const s = String(ref || '').trim().toLowerCase();
  return s === 'unlinked' || s.startsWith('unlinked:');
}

export function extractPhoneLast10FromUnlinkedRef(ref: unknown): string | null {
  const s = String(ref || '').trim();
  if (!s.toLowerCase().startsWith('unlinked:')) return null;
  const raw = s.slice('unlinked:'.length);
  return getPhoneLast10(raw);
}

export function resolveSmsSyntheticLeadId(
  leadIdStr: string | null | undefined,
  phone: string | null | undefined
): string {
  if (leadIdStr && String(leadIdStr).trim()) {
    return String(leadIdStr).trim();
  }
  const last10 = getPhoneLast10(phone);
  if (last10) return `unlinked:${last10}`;
  const fallback = String(phone || '').replace(/[^a-zA-Z0-9+_-]/g, '').slice(0, 32) || 'unknown';
  return `unlinked:${fallback}`;
}

export async function ensureSmsReadStatesInitialized(): Promise<Date | null> {
  if (!isDbConfigured || !db) {
    return cachedTrackingStartedAt;
  }

  if (!smsReadInitPromise) {
    repoState.smsReadInitPromise = (async () => {
      try {
        await db.execute(sql.raw(`
          ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS media_urls JSONB;
          ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS error_code TEXT;
          ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS organization_id INTEGER;
          ALTER TABLE sms_messages ALTER COLUMN lead_id DROP NOT NULL;
          UPDATE sms_messages m SET organization_id = COALESCE(l.organization_id, 1)
            FROM leads l WHERE m.lead_id = l.id AND m.organization_id IS NULL;
          CREATE INDEX IF NOT EXISTS sms_messages_org_idx ON sms_messages(organization_id);
        `));
        await db.execute(sql.raw(`
          CREATE TABLE IF NOT EXISTS sms_read_states (
            id SERIAL PRIMARY KEY,
            sms_message_id INTEGER NOT NULL REFERENCES sms_messages(id) ON DELETE CASCADE,
            lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            is_read BOOLEAN NOT NULL DEFAULT TRUE,
            read_at TIMESTAMP,
            created_at TIMESTAMP DEFAULT NOW()
          );
          ALTER TABLE sms_read_states ADD COLUMN IF NOT EXISTS organization_id INTEGER;
          ALTER TABLE sms_read_states ALTER COLUMN lead_id DROP NOT NULL;
          UPDATE sms_read_states rs SET organization_id = COALESCE(u.organization_id, 1)
            FROM users u WHERE rs.user_id = u.id AND rs.organization_id IS NULL;
          CREATE UNIQUE INDEX IF NOT EXISTS sms_read_states_sms_user_idx
            ON sms_read_states(sms_message_id, user_id);
          CREATE INDEX IF NOT EXISTS sms_read_states_user_lead_idx
            ON sms_read_states(user_id, lead_id);
          CREATE INDEX IF NOT EXISTS sms_messages_lead_dir_created_idx
            ON sms_messages(lead_id, direction, created_at);
          CREATE INDEX IF NOT EXISTS sms_messages_phone_dir_created_idx
            ON sms_messages(phone, direction, created_at);
        `));

        const existingSetting = await db
          .select({ settingValue: schema.organizationSettings.settingValue })
          .from(schema.organizationSettings)
          .where(eq(schema.organizationSettings.settingKey, 'sms_read_tracking_started_at'))
          .limit(1);

        if (existingSetting.length > 0 && existingSetting[0].settingValue) {
          const parsed = new Date(existingSetting[0].settingValue);
          if (!isNaN(parsed.getTime())) {
            // Clamp against clock/timezone skew so a future watermark never hides newly arrived live SMS
            const nowMs = Date.now();
            repoState.cachedTrackingStartedAt = parsed.getTime() > nowMs ? new Date(nowMs) : parsed;
          }
        } else {
          const maxCreatedRes = await db.execute(
            sql.raw(`SELECT EXTRACT(EPOCH FROM COALESCE(MAX(created_at), TO_TIMESTAMP(0))) AS max_epoch FROM sms_messages`)
          );
          const maxEpochRaw = Number((maxCreatedRes as any)?.rows?.[0]?.max_epoch ?? 0);
          const maxMs = Number.isFinite(maxEpochRaw) && maxEpochRaw > 0 ? Math.floor(maxEpochRaw * 1000) : 0;
          const clampedMs = Math.min(maxMs, Date.now());
          repoState.cachedTrackingStartedAt = new Date(clampedMs);

          await db.execute(sql`
            INSERT INTO organization_settings (organization_id, setting_key, setting_value, updated_by, updated_at)
            SELECT
              (SELECT id FROM organizations ORDER BY id ASC LIMIT 1),
              'sms_read_tracking_started_at',
              ${cachedTrackingStartedAt.toISOString()},
              'system_sms_read_init',
              NOW()
            WHERE NOT EXISTS (
              SELECT 1 FROM organization_settings WHERE setting_key = 'sms_read_tracking_started_at'
            )
          `);

          await db.execute(sql.raw(`
            INSERT INTO sms_read_states (organization_id, sms_message_id, lead_id, user_id, is_read, read_at, created_at)
            SELECT COALESCE(u.organization_id, m.organization_id, 1), m.id, m.lead_id, u.id, TRUE, COALESCE(m.created_at, NOW()), NOW()
            FROM sms_messages m
            CROSS JOIN users u
            WHERE LOWER(m.direction) = 'inbound'
            ON CONFLICT (sms_message_id, user_id) DO NOTHING
          `));
        }
      } catch (err: any) {
        console.warn('[SMS Read States] Schema init warning:', err?.message);
        repoState.smsReadInitPromise = null;
      }
    })();
  }

  await smsReadInitPromise;
  return cachedTrackingStartedAt;
}

export function __resetInMemorySmsTestState() {
  repoState.inMemoryLeads = [];
  repoState.inMemoryUsers = [];
  repoState.inMemorySmsReadStates = [];
  repoState.inMemoryActivities = [];
  repoState.inMemoryAuditLogs = [];
  repoState.inMemoryClients = [];
  repoState.inMemoryAiContent = [];
  repoState.inMemoryOrphanSms = [];
  repoState.inMemorySmsSendAttempts = [];
  repoState.inMemorySmsOptOuts = [];
  repoState.inMemoryContactConsents = [];
  inMemorySettingsByOrg.clear();
  repoState.inMemoryWebhookEvents = [];
  repoState.inMemoryDedupBackups = [];
  repoState.inMemoryDedupDismissals = new Map<string, number>();
  inFlightSmsByExternalId.clear();
  inFlightWebhookEventsByExternalId.clear();
  inFlightRecipientLocks.clear();
  repoState.leadDedupProtectionInitPromise = null;
  repoState.leadsYelpColumnInitPromise = null;
  repoState.leadDedupBackupsInitPromise = null;
  repoState.leadDedupDismissalsInitPromise = null;
  repoState.smsSendAttemptsInitPromise = null;
  repoState.smsOptOutsInitPromise = null;
  repoState.contactConsentsInitPromise = null;
  repoState.nextInMemorySmsId = 100001;
  repoState.nextInMemorySmsReadStateId = 1;
  repoState.nextInMemorySmsAttemptId = 1;
  repoState.nextInMemorySmsOptOutId = 1;
  repoState.nextInMemoryConsentId = 1;
  repoState.inMemoryAutoArchiveSettings = {
    enabled: true,
    afterDays: 3,
    lastAutoRunAt: null,
    lastAutoArchivedCount: 0,
  };
  repoState.lastAutoArchiveSweepAt = 0;
  repoState.autoArchiveSweepPromise = null;
  __resetInMemorySmsAnalyses();
}

export const __resetInMemoryTestState = __resetInMemorySmsTestState;

let isInitialized = false;

// DISABLED: initInMemoryDefaults() - was seeding fake CCB data into memory
// This function populated inMemoryLeads with 202 fabricated OREGON_CCB_LEADS records
// causing duplicate check false positives and data contamination
export function initInMemoryDefaults() {
  // No-op: disabled to prevent fake seed data contamination
  // All legitimate data should come from Neon database or user imports
  return;
}

// initInMemoryDefaults() removed - was seeding fake CCB data causing contamination
// Ensure defaults are initialized (now no-op)
// initInMemoryDefaults(); // REMOVED

// ==========================================
// 1. INITIALIZATION & SEEDING REPOSITORY
// ==========================================
export async function initDatabaseDefaults() {
  // Startup seeding / runtime DDL / cross-org sweeps run in service RLS
  // context; without it FORCE RLS returns 0 rows and seeding silently
  // no-ops (or WITH CHECK rejects inserts).
  return runWithServiceContext(() => initDatabaseDefaultsInner());
}

async function initDatabaseDefaultsInner() {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  if (!isDbConfigured) {
    console.log('[Database Engine] Active in resilient high-speed in-memory mode (Cloud SQL ready when configured).');
    return;
  }

  try {
    await ensureLeadDeduplicationProtection();
    await ensureSmsReadStatesInitialized();
    await ensureSmsSendAttemptsTable();
    await ensureSmsOptOutsTable();
    await reconcileDbContactedFromSms(true);
    runAutoArchiveNoReplySmsIfDue({ force: true }).catch((err: any) => {
      console.warn('[Auto-Archive SMS] Startup sweep warning:', err?.message);
    });

    // 1. Organization
    const existingOrg = await db.select().from(schema.organizations).limit(1);
    let orgId = existingOrg[0]?.id;
    if (!orgId) {
      const [newOrg] = await db
        .insert(schema.organizations)
        .values({
          name: 'Marketing Charm Agency',
          slug: 'marketing-charm-agency',
          organizationType: 'AGENCY',
          website: 'https://marketingcharmagency.com',
          email: 'contact@marketingcharmagency.com',
          phone: '+1-503-241-7998',
          status: 'ACTIVE',
        })
        .returning();
      orgId = newOrg.id;
    }

    // 2. Agency Settings
    const existingSettings = await db
      .select()
      .from(schema.agencySettings)
      .where(eq(schema.agencySettings.organizationId, orgId))
      .limit(1);
    if (existingSettings.length === 0) {
      await db.insert(schema.agencySettings).values({
        organizationId: orgId,
        companyName: 'Marketing Charm Agency',
        productName: 'MCA Lead Agency Suite',
        defaultSenderName: 'Sophia',
        defaultAiAgent: 'Sophia',
        currency: 'USD',
        timezone: 'America/Los_Angeles',
      });
    }

    // 3. Roles
    const existingRoles = await db.select().from(schema.roles).limit(1);
    if (existingRoles.length === 0) {
      await db.insert(schema.roles).values([
        { name: 'Super Admin', description: 'Complete system authority and billing management' },
        { name: 'Agency Owner', description: 'Full access to CRM, financial telemetry, and AI workforce' },
        { name: 'Admin', description: 'Enterprise administrative and team management capabilities' },
        { name: 'Manager', description: 'Pipeline review and sales rep orchestration' },
        { name: 'Sales', description: 'Lead discovery, dialing, outreach, and pitch generation' },
        { name: 'Account Manager', description: 'Client retention, service delivery, and renewals' },
        { name: 'User', description: 'Standard read and collaborative permissions' },
      ]);
    }

    // 4. Agency Services
    const existingServices = await db.select().from(schema.agencyServices).limit(1);
    if (existingServices.length === 0) {
      await db.insert(schema.agencyServices).values([
        { organizationId: orgId, name: 'SEO & Content Growth', category: 'SEO', defaultPrice: 2000, minimumPrice: 1500, maximumPrice: 4000, active: true },
        { organizationId: orgId, name: 'High-Converting Contractor Website', category: 'Development', defaultPrice: 4500, minimumPrice: 3000, maximumPrice: 8500, active: true },
        { organizationId: orgId, name: 'Google Local Service Ads (LSA)', category: 'PPC', defaultPrice: 1800, minimumPrice: 1200, maximumPrice: 3500, active: true },
        { organizationId: orgId, name: 'Meta / Facebook Hyperlocal Ads', category: 'Social Ads', defaultPrice: 1600, minimumPrice: 1000, maximumPrice: 3000, active: true },
        { organizationId: orgId, name: 'GMB / Google Business Profile Domination', category: 'Reputation', defaultPrice: 1200, minimumPrice: 800, maximumPrice: 2500, active: true },
        { organizationId: orgId, name: 'Voice Search & AI Overview Readiness', category: 'AI SEO', defaultPrice: 2200, minimumPrice: 1800, maximumPrice: 5000, active: true },
        { organizationId: orgId, name: 'Technical Site Performance & CWV Fix', category: 'Technical', defaultPrice: 1500, minimumPrice: 1000, maximumPrice: 3000, active: true },
      ]);
    }

    // 5. AI Agents
    const existingAgents = await db.select().from(schema.aiAgents).limit(1);
    if (existingAgents.length === 0) {
      await db.insert(schema.aiAgents).values([
        { organizationId: orgId, name: 'Sophia', role: 'Lead AI Representative & Executive Orchestrator', defaultModel: 'gemini-3.8-flash' },
        { organizationId: orgId, name: 'Atlas', role: 'Strategic Market Analyst & CCB Intelligence', defaultModel: 'gemini-3.8-flash' },
        { organizationId: orgId, name: 'Nova', role: 'Multi-Channel Outreach & Email Architect', defaultModel: 'gemini-3.8-flash' },
        { organizationId: orgId, name: 'Orbit', role: 'Reputation & Google Maps Optimization Specialist', defaultModel: 'gemini-3.8-flash' },
        { organizationId: orgId, name: 'Aria', role: 'Conversion Copywriter & Loom Script Designer', defaultModel: 'gemini-3.8-flash' },
        { organizationId: orgId, name: 'Pulse', role: 'Client Health & Retention Sentinel', defaultModel: 'gemini-3.8-flash' },
        { organizationId: orgId, name: 'Nexus', role: 'Automation & Integration Bridge', defaultModel: 'gemini-3.8-flash' },
      ]);
    }

    // 6. Check if leads table in DB has records
    const leadCountResult = await db.select({ count: sql<number>`count(*)` }).from(schema.leads);
    const count = Number(leadCountResult[0]?.count || 0);

    // DISABLED: Auto-seeding fake CCB leads on empty database
    // This was creating fabricated data with hardcoded ratings/scores that contaminated production data
    // if (count === 0 && OREGON_CCB_LEADS.length > 0) {
    //   console.log(`[Database Seed] Seeding initial CCB contractor leads to Cloud SQL...`);
    //   ... (removed seeding logic)
    // }
    
    if (count === 0) {
      console.log('[Database Seed] No auto-seeding performed. Database is empty and ready for legitimate user imports.');
    }

    console.log('[Cloud SQL Init] Database defaults confirmed operational.');
  } catch (error: any) {
    console.warn('[Cloud SQL Init Notice] Database connected or provisioning pending, continuing with resilient memory store:', error?.message);
  }
}

// ==========================================
// 2. LEADS REPOSITORY
// ==========================================
/** Table fields only — excludes raw_payload jsonb (the fat column). */
export const LEAD_LIST_COLUMNS = {
  id: schema.leads.id, leadId: schema.leads.leadId, organizationId: schema.leads.organizationId,
  businessName: schema.leads.businessName, contactName: schema.leads.contactName,
  phone: schema.leads.phone, phoneE164: schema.leads.phoneE164, email: schema.leads.email,
  website: schema.leads.website, yelpUrl: schema.leads.yelpUrl, industry: schema.leads.industry,
  serviceCategory: schema.leads.serviceCategory, niche: schema.leads.niche, address: schema.leads.address,
  city: schema.leads.city, county: schema.leads.county, stateRegion: schema.leads.stateRegion,
  country: schema.leads.country, postalCode: schema.leads.postalCode,
  googleMapsUrl: schema.leads.googleMapsUrl, googlePlaceId: schema.leads.googlePlaceId,
  leadSource: schema.leads.leadSource, leadStatus: schema.leads.leadStatus,
  leadScore: schema.leads.leadScore, estimatedRetainer: schema.leads.estimatedRetainer,
  estimatedValue: schema.leads.estimatedValue, ownershipType: schema.leads.ownershipType,
  assignedTo: schema.leads.assignedTo, assignedUserId: schema.leads.assignedUserId,
  ccbLicenseNumber: schema.leads.ccbLicenseNumber, isHotTarget: schema.leads.isHotTarget,
  doNotContact: schema.leads.doNotContact, opportunityAngle: schema.leads.opportunityAngle,
  recommendedService: schema.leads.recommendedService,
  normalizedPhone: schema.leads.normalizedPhone, normalizedDomain: schema.leads.normalizedDomain,
  normalizedNameCity: schema.leads.normalizedNameCity,
  createdAt: schema.leads.createdAt, updatedAt: schema.leads.updatedAt,
  archivedAt: schema.leads.archivedAt, deletedAt: schema.leads.deletedAt,
  firstConnectionAttempt: schema.leads.firstConnectionAttempt,
};

export function normalizeStageFilter(status?: string): string[] {
  if (!status || status === 'All') return [];
  return status.split(',').map((x) => normalizePipelineStageInput(x.trim()) || x.trim()).filter(Boolean);
}
export async function getDbLeads(params: {
  search?: string;
  status?: string;
  niche?: string;
  city?: string;
  isHotTarget?: boolean;
  assignedTo?: string;
  assignedUserId?: number;
  organizationId?: number;
  limit?: number;
  offset?: number;
  /** List view: select table fields only, never raw_payload. */
  slim?: boolean;
}) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  // Try Cloud SQL if configured
  if (isDbConfigured) {
    try {
      await ensureLeadDeduplicationProtection();

      const conditions = [];
      conditions.push(sql`${schema.leads.deletedAt} IS NULL`);

      if (params.organizationId !== undefined && params.organizationId !== null) {
        const orgId = Number(params.organizationId);
        conditions.push(orgId === 1
          ? sql`(${schema.leads.organizationId} = 1 OR ${schema.leads.organizationId} IS NULL)`
          : eq(schema.leads.organizationId, orgId));
      }

      if (params.search && params.search.trim()) {
        const q = `%${params.search.trim()}%`;
        conditions.push(
          or(
            ilike(schema.leads.businessName, q),
            ilike(schema.leads.contactName, q),
            ilike(schema.leads.phone, q),
            ilike(schema.leads.email, q),
            ilike(schema.leads.city, q),
            ilike(schema.leads.niche, q),
            ilike(schema.leads.leadId, q),
            ilike(schema.leads.yelpUrl, q)
          )
        );
      }

      if (params.status && params.status !== 'All') {
        const stages = normalizeStageFilter(params.status);
        conditions.push(stages.length > 1 ? inArray(schema.leads.leadStatus, stages) : eq(schema.leads.leadStatus, stages[0]));
      }

      if (params.niche && params.niche !== 'All') {
        conditions.push(ilike(schema.leads.niche, `%${params.niche}%`));
      }

      if (params.city && params.city !== 'All') {
        conditions.push(ilike(schema.leads.city, `%${params.city}%`));
      }

      if (params.isHotTarget) {
        conditions.push(eq(schema.leads.isHotTarget, true));
      }

      if (params.assignedTo) {
        conditions.push(eq(schema.leads.assignedTo, params.assignedTo));
      }

      if (params.assignedUserId) {
        conditions.push(eq(schema.leads.assignedUserId, params.assignedUserId));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      let query = (params.slim ? db.select(LEAD_LIST_COLUMNS) : db.select()).from(schema.leads).$dynamic();
      if (whereClause) {
        query = query.where(whereClause);
      }
      
      const rows = await query
        .orderBy(desc(schema.leads.createdAt), desc(schema.leads.leadScore))
        .limit(Math.min(params.limit || 25000, 25000))
        .offset(params.offset || 0);

      return rows || [];
    } catch (error: any) {
      console.error('getDbLeads DB query failed:', error?.message);
      // Do not fallback to memory if DB query failed when configured
      throw error;
    }
  }

  // Resilient In-Memory Fallback
  let filtered = inMemoryLeads.filter((l) => !l.deletedAt);

  if (params.organizationId !== undefined && params.organizationId !== null) {
    const orgId = Number(params.organizationId);
    filtered = filtered.filter((l) => Number(l.organizationId ?? 1) === orgId);
  }

  if (params.search && params.search.trim()) {
    const q = params.search.trim().toLowerCase();
    filtered = filtered.filter(
      (l) =>
        (l.businessName && l.businessName.toLowerCase().includes(q)) ||
        (l.contactName && l.contactName.toLowerCase().includes(q)) ||
        (l.phone && l.phone.toLowerCase().includes(q)) ||
        (l.email && l.email.toLowerCase().includes(q)) ||
        (l.city && l.city.toLowerCase().includes(q)) ||
        (l.niche && l.niche.toLowerCase().includes(q)) ||
        (l.leadId && l.leadId.toLowerCase().includes(q)) ||
        (l.yelpUrl && l.yelpUrl.toLowerCase().includes(q))
    );
  }

  if (params.status && params.status !== 'All') {
    const _stages = normalizeStageFilter(params.status); filtered = filtered.filter((l) => _stages.includes(String(l.leadStatus)));
  }

  if (params.niche && params.niche !== 'All') {
    const nq = params.niche.toLowerCase();
    filtered = filtered.filter((l) => l.niche && l.niche.toLowerCase().includes(nq));
  }

  if (params.city && params.city !== 'All') {
    const cq = params.city.toLowerCase();
    filtered = filtered.filter((l) => l.city && l.city.toLowerCase().includes(cq));
  }

  if (params.isHotTarget) {
    filtered = filtered.filter((l) => l.isHotTarget === true);
  }

  if (params.assignedTo) {
    filtered = filtered.filter((l) => l.assignedTo === params.assignedTo);
  }

  if (params.assignedUserId) {
    filtered = filtered.filter((l) => Number(l.assignedUserId) === Number(params.assignedUserId));
  }

  // Sort by createdAt desc, then lead score desc (matches DB ordering)
  filtered.sort((a, b) => {
    const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (bTime !== aTime) return bTime - aTime;
    return (b.leadScore || 0) - (a.leadScore || 0);
  });

  const offset = params.offset || 0;
  const limit = Math.min(params.limit || 25000, 25000);
  const pageRows = filtered.slice(offset, offset + limit);
  return params.slim ? pageRows.map(({ rawPayload, ...rest }: any) => rest) : pageRows;
}

/**
 * MCA-026: true filtered total for server-side pagination (the list
 * endpoint previously reported leads.length, wrong under limit/offset).
 */
const leadsCountCache = new Map<string, { n: number; at: number }>();
export async function getDbLeadsCount(params: {
  search?: string; status?: string; niche?: string; city?: string;
  isHotTarget?: boolean; assignedTo?: string; assignedUserId?: number;
  organizationId?: number;
}): Promise<number> {
  const cacheKey = JSON.stringify(params);
  const cached = leadsCountCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 30_000) return cached.n;
  const n = await getDbLeadsCountUncached(params);
  leadsCountCache.set(cacheKey, { n, at: Date.now() });
  return n;
}

async function getDbLeadsCountUncached(params: {
  search?: string; status?: string; niche?: string; city?: string;
  isHotTarget?: boolean; assignedTo?: string; assignedUserId?: number;
  organizationId?: number;
}): Promise<number> {
  if (isDbConfigured && db) {
    const conditions: any[] = [sql`${schema.leads.deletedAt} IS NULL`];
    if (params.organizationId != null) {
      const oid = Number(params.organizationId);
      conditions.push(oid === 1
        ? sql`(${schema.leads.organizationId} = 1 OR ${schema.leads.organizationId} IS NULL)`
        : eq(schema.leads.organizationId, oid));
    }
    if (params.search?.trim()) {
      const q = `%${params.search.trim()}%`;
      conditions.push(or(
        ilike(schema.leads.businessName, q), ilike(schema.leads.contactName, q),
        ilike(schema.leads.phone, q), ilike(schema.leads.email, q),
        ilike(schema.leads.city, q), ilike(schema.leads.niche, q),
        ilike(schema.leads.leadId, q), ilike(schema.leads.yelpUrl, q)
      ));
    }
    if (params.status && params.status !== 'All') { const st=normalizeStageFilter(params.status); conditions.push(st.length>1?inArray(schema.leads.leadStatus,st):eq(schema.leads.leadStatus,st[0])); }
    if (params.niche && params.niche !== 'All') conditions.push(ilike(schema.leads.niche, `%${params.niche}%`));
    if (params.city && params.city !== 'All') conditions.push(ilike(schema.leads.city, `%${params.city}%`));
    if (params.isHotTarget) conditions.push(eq(schema.leads.isHotTarget, true));
    if (params.assignedTo) conditions.push(eq(schema.leads.assignedTo, params.assignedTo));
    if (params.assignedUserId) conditions.push(eq(schema.leads.assignedUserId, params.assignedUserId));
    const rows: any = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.leads)
      .where(and(...conditions));
    return Number(rows[0]?.n || 0);
  }
  const all = await getDbLeads({ ...params, limit: 25000, offset: 0 });
  return all.length;
}

/** Pipeline stage counts: ONE aggregate query, 30s cache. */
const stageCountsCache = new Map<string, { counts: Record<string, number>; at: number }>();
export async function getDbLeadStageCounts(
  organizationId: number,
  assignedUserId?: number
): Promise<Record<string, number>> {
  const key = `${organizationId}:${assignedUserId || ''}`;
  const cached = stageCountsCache.get(key);
  if (cached && Date.now() - cached.at < 30_000) return cached.counts;
  let counts: Record<string, number> = {};
  if (isDbConfigured && db) {
    const rows: any = await db
      .select({ status: schema.leads.leadStatus, n: sql<number>`count(*)::int` })
      .from(schema.leads)
      .where(and(
        sql`${schema.leads.deletedAt} IS NULL`,
        organizationId === 1
          ? sql`(${schema.leads.organizationId} = 1 OR ${schema.leads.organizationId} IS NULL)`
          : eq(schema.leads.organizationId, organizationId),
        ...(assignedUserId ? [eq(schema.leads.assignedUserId, assignedUserId)] : [])
      ))
      .groupBy(schema.leads.leadStatus);
    for (const r of rows) counts[String(r.status || 'New Lead')] = Number(r.n || 0);
  } else {
    for (const l of inMemoryLeads) {
      if (l.deletedAt || Number(l.organizationId ?? 1) !== organizationId) continue;
      if (assignedUserId && Number(l.assignedUserId) !== assignedUserId) continue;
      const st = String(l.leadStatus || 'New Lead');
      counts[st] = (counts[st] || 0) + 1;
    }
  }
  stageCountsCache.set(key, { counts, at: Date.now() });
  return counts;
}


/**
 * Import preview: the shared simulateImportDedupe rule, so preview counts
 * predict batchImportDbLeads counts exactly (new=created, merged=merged,
 * confirmed+possible=skipped, fatal=errors; sum = file rows).
 */
export function previewImportDuplicatesPure(candidates: any[], existing: any[], offset = 0, priorCandidates: any[] = []) {
  const sim = simulateImportDedupe(candidates, existing, { offset, priorCandidates });
  return {
    confirmedCount: sim.confirmedCount,
    possibleCount: sim.possibleCount,
    fatalCount: sim.fatalCount,
    mergedCount: sim.mergedCount,
    missingContactCount: sim.missingContactCount,
    missingWebsiteCount: sim.missingWebsiteCount,
    newRowIndices: sim.newRowIndices,
    confirmedRowIndices: sim.confirmedRowIndices,
    possibleRowIndices: sim.possibleRowIndices,
    fatalRowIndices: sim.fatalRowIndices,
    mergedRowIndices: sim.mergedRowIndices,
    sampleDuplicates: sim.sampleDuplicates,
  };
}
export async function previewImportDuplicates(organizationId: number, candidates: any[], offset=0, priorCandidates: any[] = []) {
  let existing: any[] = [];
  if (isDbConfigured && db) {
    // Same pool as batchImportDbLeads: not soft-deleted, org match with
    // legacy NULL-org rows belonging to org 1. Archived-but-not-deleted
    // rows stay in both pools; soft-archived (deleted_at set) in neither.
    existing = await db.select(LEAD_LIST_COLUMNS).from(schema.leads).where(and(
      sql`${schema.leads.deletedAt} IS NULL`,
      sql`COALESCE(${schema.leads.organizationId}, 1) = ${organizationId}`
    ));
  } else {
    existing = inMemoryLeads.filter((l:any)=>!l.deletedAt && Number(l.organizationId??1)===organizationId);
  }
  return previewImportDuplicatesPure(candidates, existing, offset, priorCandidates);
}

/**
 * Leads-count diagnostics (Sprint 2 carryover: DB 5,105 vs UI 3,103).
 * Explains the gap from data: soft-deleted rows are excluded by every
 * list query; archived-but-not-deleted rows remain visible.
 */
export async function getDbLeadsCountDiagnostics(organizationId: number) {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT
        count(*)::int AS total_rows,
        count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS soft_deleted,
        count(*) FILTER (WHERE deleted_at IS NULL)::int AS visible_to_api,
        count(*) FILTER (WHERE deleted_at IS NULL AND lead_status = 'Archived')::int AS archived_but_visible,
        count(*) FILTER (WHERE organization_id IS NULL)::int AS null_org_rows
      FROM leads
      WHERE COALESCE(organization_id, 1) = ${organizationId}`);
    const row = (res.rows || res)[0] || {};
    return {
      organizationId,
      totalRows: Number(row.total_rows || 0),
      softDeleted: Number(row.soft_deleted || 0),
      visibleToApi: Number(row.visible_to_api || 0),
      archivedButVisible: Number(row.archived_but_visible || 0),
      nullOrgRows: Number(row.null_org_rows || 0),
    };
  }
  const visible = inMemoryLeads.filter(
    (l) => !l.deletedAt && Number(l.organizationId ?? 1) === organizationId
  ).length;
  const softDeleted = inMemoryLeads.filter(
    (l) => l.deletedAt && Number(l.organizationId ?? 1) === organizationId
  ).length;
  return {
    organizationId,
    totalRows: visible + softDeleted,
    softDeleted,
    visibleToApi: visible,
    archivedButVisible: inMemoryLeads.filter(
      (l) => !l.deletedAt && l.leadStatus === 'Archived' && Number(l.organizationId ?? 1) === organizationId
    ).length,
    nullOrgRows: inMemoryLeads.filter((l) => l.organizationId == null).length,
  };
}

export async function checkLeadDuplicate(params: {
  leadId?: string;
  lead_id?: string;
  ccbLicenseNumber?: string;
  ccb_license_number?: string;
  businessName: string;
  business_name?: string;
  phone?: string;
  phoneE164?: string;
  phone_e164?: string;
  email?: string;
  website?: string;
  googleMapsUrl?: string;
  google_maps_url?: string;
  googlePlaceId?: string;
  google_place_id?: string;
  address?: string;
  city?: string;
  state?: string;
  stateRegion?: string;
  postalCode?: string;
  postal_code?: string;
  excludeId?: number | string;
  organizationId?: number;
}) {
  const orgFilter = params.organizationId != null ? Number(params.organizationId) : null;
  if (orgFilter === null || !Number.isInteger(orgFilter) || orgFilter <= 0) {
    // Fail closed: never run a duplicate check across tenants.
    return {
      isDuplicate: false,
      hasConfirmedDuplicate: false,
      hasPossibleDuplicate: false,
      classification: 'none' as const,
      status: 'clear' as const,
      serialNo: null,
      matchReason: null,
      existingLead: null,
      confirmedMatch: null,
      possibleMatches: [],
      matches: [],
    };
  }
  let activeLeads: any[] = [];
  if (isDbConfigured && db) {
    try {
      await ensureLeadsYelpUrlColumn();
      const whereCond =
        orgFilter !== null
          ? and(
              sql`${schema.leads.deletedAt} IS NULL`,
              sql`COALESCE(${schema.leads.organizationId}, 1) = ${orgFilter}`
            )
          : sql`${schema.leads.deletedAt} IS NULL`;
      activeLeads = await db.select().from(schema.leads).where(whereCond);
    } catch (error: any) {
      console.error('checkLeadDuplicate DB query failed:', error?.message);
      return {
        isDuplicate: false,
        hasConfirmedDuplicate: false,
        hasPossibleDuplicate: false,
        classification: 'none' as const,
        status: 'clear' as const,
        serialNo: null,
        matchReason: null,
        existingLead: null,
        confirmedMatch: null,
        possibleMatches: [],
        matches: [],
      };
    }
  } else {
    activeLeads = inMemoryLeads.filter(
      (l) => l && !l.deletedAt && (orgFilter === null || Number(l.organizationId ?? 1) === orgFilter)
    );
  }

  if (params.excludeId !== undefined && params.excludeId !== null && params.excludeId !== '') {
    const exStr = String(params.excludeId);
    activeLeads = activeLeads.filter(
      (l) => String(l.id) !== exStr && String(l.leadId || '') !== exStr
    );
  }

  const summary = findDuplicateMatches(params, activeLeads);
  return {
    isDuplicate: summary.isDuplicate,
    hasConfirmedDuplicate: summary.hasConfirmedDuplicate,
    hasPossibleDuplicate: summary.hasPossibleDuplicate,
    classification: summary.classification,
    status: summary.status,
    serialNo: summary.existingLead?.serialNo || null,
    matchReason: summary.confirmedMatch?.reason || summary.possibleMatches[0]?.reason || null,
    existingLead: summary.existingLead,
    confirmedMatch: summary.confirmedMatch,
    possibleMatches: summary.possibleMatches,
    matches: summary.matches.map((m) => ({
      id: m.existingLead.id,
      serialNo: m.serialNo,
      leadId: m.leadId,
      businessName: m.businessName,
      phone: m.existingLead.phone,
      email: m.existingLead.email,
      website: m.existingLead.website,
      googleMapsUrl: m.existingLead.googleMapsUrl,
      googlePlaceId: m.existingLead.googlePlaceId,
      address: m.existingLead.address,
      city: m.existingLead.city,
      state: m.existingLead.state,
      leadStatus: m.leadStatus,
      classification: m.classification,
      confidence: m.confidence,
      reason: m.reason,
      matchedFields: m.matchedFields,
    })),
  };
}

function buildLeadPersistencePayload(
  leadData: any,
  assignment?: { userId: number; displayName: string; role: string }
) {
  const rawBusinessName =
    leadData.business_name ||
    leadData.businessName ||
    leadData.company_name ||
    leadData.companyName ||
    leadData['Business Name'] ||
    leadData['Company Name'] ||
    leadData['name'] ||
    leadData.name ||
    'Contractor';

  const rawContactName =
    leadData.contact_name ||
    leadData.contactName ||
    leadData['Contact Name'] ||
    leadData['Contact Person'] ||
    rawBusinessName;

  const rawPhone =
    leadData.phone ||
    leadData.phone_e164 ||
    leadData.phoneE164 ||
    leadData['Phone'] ||
    leadData['Phone Number'] ||
    '';

  const normPhone = normalizePhoneForDedup(rawPhone);
  const rawEmail =
    leadData.email ||
    leadData['Email'] ||
    leadData['Email Address'] ||
    '';

  const rawCity = leadData.city || leadData.City || null;
  const rawState =
    leadData.state ||
    leadData.State ||
    leadData.state_region ||
    leadData.stateRegion ||
    null;

  const rawNiche =
    leadData.niche ||
    leadData.Niche ||
    leadData.trade ||
    leadData.Trade ||
    leadData.industry ||
    leadData.Industry ||
    'General Contractor';

  const rawPostal =
    leadData.postal_code ||
    leadData.postalCode ||
    leadData.zip ||
    leadData.Zip ||
    leadData.Postal ||
    '';

  const rawScore = Number(leadData.lead_score ?? leadData.leadScore ?? leadData.Score);
  const validatedScore = Number.isFinite(rawScore) ? Math.min(100, Math.max(0, Math.round(rawScore))) : 65;

  const rawYelpInput = resolveYelpUrlAlias(leadData);
  const yelpCheck = validateYelpUrl(rawYelpInput);
  if (!yelpCheck.valid) {
    throw new Error(yelpCheck.error || 'Invalid Yelp URL');
  }
  const normalizedYelpUrl = yelpCheck.normalized ?? null;

  const uniqueLeadId =
    leadData.lead_id ||
    leadData.leadId ||
    `MCA-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const ownerFields = assignment
    ? {
        ownershipType: 'HUMAN',
        assignedTo: `${assignment.displayName} (${ROLE_DISPLAY_TITLES[assignment.role as AppRole] || assignment.role})`,
        assignedUserId: assignment.userId,
      }
    : leadData.assignedUserId
    ? {
        ownershipType: 'HUMAN',
        assignedTo: leadData.owner || 'Assigned Rep',
        assignedUserId: Number(leadData.assignedUserId),
      }
    : getDefaultLeadOwner();

  const googleMapsUrl =
    leadData.google_maps_url ||
    leadData.googleMapsUrl ||
    leadData.gmbMapsUrl ||
    '';
  const googlePlaceId =
    leadData.google_place_id ||
    leadData.googlePlaceId ||
    leadData.place_id ||
    leadData.placeId ||
    null;

  const phoneE164 =
    leadData.phone_e164 ||
    leadData.phoneE164 ||
    (normPhone.e164 ? normPhone.e164 : rawPhone);

  return {
    uniqueLeadId,
    businessName: rawBusinessName,
    contactName: rawContactName,
    phone: rawPhone,
    phoneE164,
    email: rawEmail,
    website: leadData.website || leadData['Website'] || '',
    yelpUrl: normalizedYelpUrl,
    industry: leadData.industry || 'Contractor',
    serviceCategory: leadData.service_category || leadData.serviceCategory || 'Construction',
    niche: rawNiche,
    address: leadData.address || leadData.Address || '',
    city: rawCity,
    county: leadData.county || leadData.County || 'Multnomah',
    stateRegion: rawState,
    country: leadData.country || 'USA',
    postalCode: rawPostal,
    googleMapsUrl,
    googlePlaceId,
    leadSource: leadData.lead_source || leadData.leadSource || 'Manual Intake',
    leadStatus: leadData.pipeline_stage || leadData.lead_status || leadData.leadStatus || 'New Lead',
    leadScore: validatedScore,
    estimatedRetainer: Number(leadData.estimated_retainer || leadData.estimatedRetainer || 0),
    estimatedValue: Number(leadData.estimated_retainer || leadData.estimatedRetainer || 0) * 12,
    ...ownerFields,
    ccbLicenseNumber:
      leadData.ccb_license_number ||
      leadData.ccbLicenseNumber ||
      leadData.licenseNumber ||
      (uniqueLeadId.startsWith('CCB-') ? uniqueLeadId.replace('CCB-', '') : null),
    isHotTarget:
      leadData.is_hot_target !== undefined
        ? Boolean(leadData.is_hot_target)
        : validatedScore >= 80,
    doNotContact: false,
    opportunityAngle:
      leadData.opportunity_angle || leadData.opportunityAngle || 'Immediate Local Growth Optimization',
    recommendedService:
      leadData.recommended_service || leadData.recommendedService || 'SEO & GMB Optimization',
    rawPayload: leadData.original_data || leadData.rawPayload || leadData,
    firstConnectionAttempt: leadData.first_connection_attempt || null,
    gmbStatus: leadData.gmb_status || null,
    gmbRating: leadData.gmb_rating,
    gmbReviewCount: leadData.gmb_review_count,
    websiteStatus: leadData.website_status || 'Active',
    ...computeLeadDedupKeys({
      businessName: rawBusinessName,
      phone: rawPhone,
      phoneE164,
      website: leadData.website || leadData['Website'] || '',
      address: leadData.address || leadData.Address || '',
      city: rawCity,
      state: rawState,
      postalCode: rawPostal,
    }),
  };
}

export async function createDbLead(
  leadData: any,
  assignment?: { userId: number; displayName: string; role: string },
  options?: { allowPossibleDuplicate?: boolean; organizationId?: number }
) {
  const prepared = buildLeadPersistencePayload(leadData, assignment);
  const targetOrgId =
    options?.organizationId != null
      ? Number(options.organizationId)
      : 1;
  const nextMemId =
    inMemoryLeads.reduce((maxId, item) => Math.max(maxId, Number(item?.id) || 0), 100) + 1;

  const inMemoryRecord = {
    id: nextMemId,
    leadId: prepared.uniqueLeadId,
    organizationId: targetOrgId,
    businessName: prepared.businessName,
    contactName: prepared.contactName,
    phone: prepared.phone,
    phoneE164: prepared.phoneE164,
    email: prepared.email,
    website: prepared.website,
    yelpUrl: prepared.yelpUrl,
    industry: prepared.industry,
    serviceCategory: prepared.serviceCategory,
    niche: prepared.niche,
    address: prepared.address,
    city: prepared.city,
    county: prepared.county,
    stateRegion: prepared.stateRegion,
    country: prepared.country,
    postalCode: prepared.postalCode,
    googleMapsUrl: prepared.googleMapsUrl,
    googlePlaceId: prepared.googlePlaceId,
    leadSource: prepared.leadSource,
    leadStatus: prepared.leadStatus,
    leadScore: prepared.leadScore,
    estimatedRetainer: prepared.estimatedRetainer,
    estimatedValue: prepared.estimatedValue,
    ownershipType: prepared.ownershipType,
    assignedTo: prepared.assignedTo,
    assignedUserId: prepared.assignedUserId,
    ccbLicenseNumber: prepared.ccbLicenseNumber,
    isHotTarget: prepared.isHotTarget,
    doNotContact: prepared.doNotContact,
    opportunityAngle: prepared.opportunityAngle,
    recommendedService: prepared.recommendedService,
    rawPayload: prepared.rawPayload,
    normalizedPhone: prepared.normalizedPhone,
    normalizedDomain: prepared.normalizedDomain,
    normalizedNameCity: prepared.normalizedNameCity,
    createdAt: new Date(),
    updatedAt: new Date(),
    firstConnectionAttempt: prepared.firstConnectionAttempt,
    archivedAt: null,
    deletedAt: null,
    audits: [
      {
        id: nextMemId,
        leadId: nextMemId,
        gmbStatus: prepared.gmbStatus,
        googleRating: prepared.gmbRating ? String(prepared.gmbRating) : null,
        reviewCount: prepared.gmbReviewCount || null,
        websiteStatus: prepared.websiteStatus,
        mobileScore: 45,
        desktopScore: 68,
        performanceScore: 55,
        cms: 'WordPress',
        auditSummary: prepared.opportunityAngle || 'Newly registered contractor profile.',
        createdAt: new Date(),
      },
    ],
    scores: [
      {
        id: nextMemId,
        leadId: nextMemId,
        totalScore: prepared.leadScore,
        reasoning: prepared.opportunityAngle || 'Initial intake assessment score.',
        createdAt: new Date(),
      },
    ],
    notes: [],
    calls: [],
    emails: [],
    sms: [],
    tasks: [],
    statusHistory: [
      {
        id: nextMemId * 1000 + 1,
        leadId: nextMemId,
        previousStatus: 'None',
        newStatus: prepared.leadStatus,
        changedBy: 'Sophia (AI Sales Rep)',
        reason: 'Initial intake',
        createdAt: new Date(),
      },
    ],
  };

  if (isDbConfigured && db) {
    try {
      await ensureLeadDeduplicationProtection();

      const txResult = await db.transaction(async (tx: any) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(9042101)`);

        const activeDbLeads = await tx
          .select()
          .from(schema.leads)
          .where(sql`${schema.leads.deletedAt} IS NULL`);

        const sameOrgLeads = activeDbLeads.filter(
          (l: any) => Number(l.organizationId ?? 1) === targetOrgId
        );
        const dupSummary = findDuplicateMatches(prepared, sameOrgLeads);
        if (dupSummary.hasConfirmedDuplicate && dupSummary.confirmedMatch) {
          return {
            _dbSource: 'duplicate' as const,
            _duplicate: true,
            classification: 'confirmed' as const,
            matchReason: dupSummary.confirmedMatch.reason,
            matchedFields: dupSummary.confirmedMatch.matchedFields,
            existingLead: dupSummary.existingLead,
            serialNo: dupSummary.existingLead?.serialNo,
            possibleMatches: dupSummary.possibleMatches,
          };
        }
        if (
          dupSummary.hasPossibleDuplicate &&
          dupSummary.possibleMatches.length > 0 &&
          !options?.allowPossibleDuplicate
        ) {
          return {
            _dbSource: 'duplicate' as const,
            _duplicate: true,
            classification: 'possible' as const,
            matchReason: dupSummary.possibleMatches[0].reason,
            matchedFields: dupSummary.possibleMatches[0].matchedFields,
            existingLead: dupSummary.existingLead,
            serialNo: dupSummary.existingLead?.serialNo,
            possibleMatches: dupSummary.possibleMatches,
          };
        }

        const safeKeys = resolveSafeDedupKeys(
          {
            normalizedPhone: prepared.normalizedPhone,
            normalizedDomain: prepared.normalizedDomain,
            normalizedNameCity: prepared.normalizedNameCity,
          },
          activeDbLeads
        );

        await tx.execute(sql.raw('SAVEPOINT sp_create_lead'));
        try {
          const [newLead] = await tx
            .insert(schema.leads)
            .values({
              organizationId: targetOrgId,
              leadId: prepared.uniqueLeadId,
              businessName: prepared.businessName,
              contactName: prepared.contactName,
              phone: prepared.phone,
              phoneE164: prepared.phoneE164,
              email: prepared.email,
              website: prepared.website,
              yelpUrl: prepared.yelpUrl,
              industry: prepared.industry,
              serviceCategory: prepared.serviceCategory,
              niche: prepared.niche,
              address: prepared.address,
              city: prepared.city,
              county: prepared.county,
              stateRegion: prepared.stateRegion,
              country: prepared.country,
              postalCode: prepared.postalCode,
              googleMapsUrl: prepared.googleMapsUrl,
              googlePlaceId: prepared.googlePlaceId,
              leadSource: prepared.leadSource,
              leadStatus: prepared.leadStatus,
              leadScore: prepared.leadScore,
              estimatedRetainer: prepared.estimatedRetainer,
              estimatedValue: prepared.estimatedValue,
              ownershipType: prepared.ownershipType,
              assignedTo: prepared.assignedTo,
              assignedUserId: prepared.assignedUserId,
              ccbLicenseNumber: prepared.ccbLicenseNumber,
              isHotTarget: prepared.isHotTarget,
              opportunityAngle: prepared.opportunityAngle,
              recommendedService: prepared.recommendedService,
              rawPayload: prepared.rawPayload,
              normalizedPhone: safeKeys.normalizedPhone,
              normalizedDomain: safeKeys.normalizedDomain,
              normalizedNameCity: safeKeys.normalizedNameCity,
            })
            .returning();

          await tx.execute(sql.raw('RELEASE SAVEPOINT sp_create_lead'));
          return { _dbSource: 'neon' as const, newLead };
        } catch (insertErr: any) {
          await tx.execute(sql.raw('ROLLBACK TO SAVEPOINT sp_create_lead'));
          if (
            insertErr?.code === '23505' ||
            insertErr?.message?.includes('unique') ||
            insertErr?.message?.includes('duplicate key')
          ) {
            const matchedFallback =
              sameOrgLeads.find(
                (l: any) =>
                  (safeKeys.normalizedPhone && l.normalizedPhone === safeKeys.normalizedPhone) ||
                  (safeKeys.normalizedDomain && l.normalizedDomain === safeKeys.normalizedDomain)
              ) || sameOrgLeads[0];
            const snap = matchedFallback ? extractLeadDedupSnapshot(matchedFallback) : null;
            return {
              _dbSource: 'duplicate' as const,
              _duplicate: true,
              classification: 'confirmed' as const,
              matchReason: 'Database unique constraint match',
              matchedFields: ['database_unique_index'],
              existingLead: snap,
              serialNo: snap?.serialNo || null,
              possibleMatches: [],
            };
          }
          throw insertErr;
        }
      });

      if ((txResult as any)._duplicate) {
        return txResult;
      }

      const newLead = (txResult as any).newLead;
      const mergedPersistedRecord = { ...inMemoryRecord, ...newLead, id: newLead.id };
      inMemoryLeads.unshift(mergedPersistedRecord);
      inMemoryActivities.unshift({
        id: inMemoryActivities.length + 1,
        organizationId: targetOrgId,
        leadId: newLead.id,
        activityType: 'lead_created',
        title: 'Lead Created',
        description: `New contractor profile registered: ${mergedPersistedRecord.businessName} (${mergedPersistedRecord.leadId})`,
        metadata: { leadId: mergedPersistedRecord.leadId, status: mergedPersistedRecord.leadStatus },
        createdAt: new Date(),
      });

      return { ...newLead, serialNo: String(newLead.id), _dbSource: 'neon' };
    } catch (error: any) {
      console.error('createDbLead DB insert FAILED:', error?.message);
      return { _dbSource: 'failed', _error: error?.message };
    }
  }

  // In-memory mode duplicate check against active dataset within same organization (concurrency-safe)
  return await withInMemoryLeadWriteLock(async () => {
    const activeMemoryLeads = inMemoryLeads.filter(
      (l) => l && !l.deletedAt && Number(l.organizationId ?? 1) === targetOrgId
    );
    const dupSummary = findDuplicateMatches(prepared, activeMemoryLeads);
    if (dupSummary.hasConfirmedDuplicate && dupSummary.confirmedMatch) {
      return {
        _dbSource: 'duplicate' as const,
        _duplicate: true,
        classification: 'confirmed' as const,
        matchReason: dupSummary.confirmedMatch.reason,
        matchedFields: dupSummary.confirmedMatch.matchedFields,
        existingLead: dupSummary.existingLead,
        serialNo: dupSummary.existingLead?.serialNo,
        possibleMatches: dupSummary.possibleMatches,
      };
    }
    if (
      dupSummary.hasPossibleDuplicate &&
      dupSummary.possibleMatches.length > 0 &&
      !options?.allowPossibleDuplicate
    ) {
      return {
        _dbSource: 'duplicate' as const,
        _duplicate: true,
        classification: 'possible' as const,
        matchReason: dupSummary.possibleMatches[0].reason,
        matchedFields: dupSummary.possibleMatches[0].matchedFields,
        existingLead: dupSummary.existingLead,
        serialNo: dupSummary.existingLead?.serialNo,
        possibleMatches: dupSummary.possibleMatches,
      };
    }

    const safeMemKeys = resolveSafeDedupKeys(
      {
        normalizedPhone: prepared.normalizedPhone,
        normalizedDomain: prepared.normalizedDomain,
        normalizedNameCity: prepared.normalizedNameCity,
      },
      inMemoryLeads.filter((l) => l && !l.deletedAt)
    );
    const freshMemId =
      inMemoryLeads.reduce((maxId, item) => Math.max(maxId, Number(item?.id) || 0), 100) + 1;
    const lockedRecord = {
      ...inMemoryRecord,
      id: freshMemId,
      organizationId: targetOrgId,
      normalizedPhone: safeMemKeys.normalizedPhone,
      normalizedDomain: safeMemKeys.normalizedDomain,
      normalizedNameCity: safeMemKeys.normalizedNameCity,
      audits: inMemoryRecord.audits.map((a) => ({ ...a, id: freshMemId, leadId: freshMemId })),
      scores: inMemoryRecord.scores.map((s) => ({ ...s, id: freshMemId, leadId: freshMemId })),
      statusHistory: inMemoryRecord.statusHistory.map((h) => ({ ...h, id: freshMemId * 1000 + 1, leadId: freshMemId })),
    };

    inMemoryLeads.unshift(lockedRecord);
    return { ...lockedRecord, serialNo: String(lockedRecord.id), _dbSource: 'memory_only' };
  });
}

export async function updateDbLead(
  leadId: string | number,
  updates: any,
  options?: { allowPossibleDuplicate?: boolean; skipDuplicateCheck?: boolean }
) {
  let validatedYelpUpdate: { provided: boolean; value: string | null } = { provided: false, value: null };
  if (hasYelpUrlField(updates)) {
    const yelpCheck = validateYelpUrl(resolveYelpUrlAlias(updates));
    if (!yelpCheck.valid) {
      throw new Error(yelpCheck.error || 'Invalid Yelp URL');
    }
    validatedYelpUpdate = { provided: true, value: yelpCheck.normalized ?? null };
  }

  const touchesIdentityFields =
    !options?.skipDuplicateCheck &&
    [
      'business_name',
      'businessName',
      'phone',
      'phone_e164',
      'phoneE164',
      'email',
      'website',
      'googleMapsUrl',
      'google_maps_url',
      'googlePlaceId',
      'google_place_id',
      'ccbLicenseNumber',
      'ccb_license_number',
      'address',
      'city',
      'state',
      'stateRegion',
      'state_region',
      'postalCode',
      'postal_code',
    ].some((k) => updates[k] !== undefined);

  const runMemoryUpdate = async () => {
    const idNum = Number(leadId);
    const target = inMemoryLeads.find(
      (l) => (!isNaN(idNum) && l.id === idNum) || String(l.leadId) === String(leadId)
    );

    if (!target) {
      console.log('[DEBUG] updateDbLead: Target lead not found in memory for ID:', leadId);
      return null;
    }

    if (touchesIdentityFields) {
      const candidate = {
        ...target,
        ...(updates.business_name !== undefined ? { businessName: updates.business_name } : {}),
        ...(updates.businessName !== undefined ? { businessName: updates.businessName } : {}),
        ...(updates.phone !== undefined ? { phone: updates.phone } : {}),
        ...(updates.phone_e164 !== undefined ? { phoneE164: updates.phone_e164 } : {}),
        ...(updates.phoneE164 !== undefined ? { phoneE164: updates.phoneE164 } : {}),
        ...(updates.email !== undefined ? { email: updates.email } : {}),
        ...(updates.website !== undefined ? { website: updates.website } : {}),
        ...(updates.googleMapsUrl !== undefined ? { googleMapsUrl: updates.googleMapsUrl } : {}),
        ...(updates.google_maps_url !== undefined ? { googleMapsUrl: updates.google_maps_url } : {}),
        ...(updates.googlePlaceId !== undefined ? { googlePlaceId: updates.googlePlaceId } : {}),
        ...(updates.google_place_id !== undefined ? { googlePlaceId: updates.google_place_id } : {}),
        ...(updates.ccbLicenseNumber !== undefined ? { ccbLicenseNumber: updates.ccbLicenseNumber } : {}),
        ...(updates.ccb_license_number !== undefined ? { ccbLicenseNumber: updates.ccb_license_number } : {}),
        ...(updates.address !== undefined ? { address: updates.address } : {}),
        ...(updates.city !== undefined ? { city: updates.city } : {}),
        ...(updates.state !== undefined ? { stateRegion: updates.state } : {}),
        ...(updates.stateRegion !== undefined ? { stateRegion: updates.stateRegion } : {}),
        ...(updates.state_region !== undefined ? { stateRegion: updates.state_region } : {}),
        ...(updates.postalCode !== undefined ? { postalCode: updates.postalCode } : {}),
        ...(updates.postal_code !== undefined ? { postalCode: updates.postal_code } : {}),
      };
      // Duplicate guard is org-scoped: another tenant's identical phone
      // must never block (or leak into) this org's lead update (MCA-034).
      const others = inMemoryLeads.filter(
        (l) => l && !l.deletedAt && l.id !== target.id &&
          Number(l.organizationId ?? 1) === Number(target.organizationId ?? 1) &&
          String(l.leadId || '') !== String(target.leadId || '')
      );
      const dupSummary = findDuplicateMatches(candidate, others);
      if (dupSummary.hasConfirmedDuplicate && dupSummary.confirmedMatch) {
        throw new LeadDuplicateConflictError({
          classification: 'confirmed',
          matchReason: dupSummary.confirmedMatch.reason,
          matchedFields: dupSummary.confirmedMatch.matchedFields,
          serialNo: dupSummary.existingLead?.serialNo,
          existingLead: dupSummary.existingLead,
          possibleMatches: dupSummary.possibleMatches,
        });
      }
      if (
        dupSummary.hasPossibleDuplicate &&
        dupSummary.possibleMatches[0] &&
        !options?.allowPossibleDuplicate
      ) {
        throw new LeadDuplicateConflictError({
          classification: 'possible',
          matchReason: dupSummary.possibleMatches[0].reason,
          matchedFields: dupSummary.possibleMatches[0].matchedFields,
          serialNo: dupSummary.existingLead?.serialNo,
          existingLead: dupSummary.existingLead,
          possibleMatches: dupSummary.possibleMatches,
        });
      }
    }

    const prevStatus = target.leadStatus;
    if (updates.business_name !== undefined) target.businessName = updates.business_name;
    if (updates.businessName !== undefined) target.businessName = updates.businessName;
    if (updates.contact_name !== undefined) target.contactName = updates.contact_name;
    if (updates.contactName !== undefined) target.contactName = updates.contactName;
    if (updates.phone !== undefined) target.phone = updates.phone;
    if (updates.phone_e164 !== undefined) target.phoneE164 = updates.phone_e164;
    if (updates.phoneE164 !== undefined) target.phoneE164 = updates.phoneE164;
    if (updates.email !== undefined) target.email = updates.email;
    if (updates.website !== undefined) target.website = updates.website;
    if (validatedYelpUpdate.provided) target.yelpUrl = validatedYelpUpdate.value;
    if (updates.niche !== undefined) target.niche = updates.niche;
    if (updates.city !== undefined) target.city = updates.city;
    if (updates.state !== undefined) target.stateRegion = updates.state;
    if (updates.stateRegion !== undefined) target.stateRegion = updates.stateRegion;
    if (updates.postalCode !== undefined) target.postalCode = updates.postalCode;
    if (updates.postal_code !== undefined) target.postalCode = updates.postal_code;
    if (updates.address !== undefined) target.address = updates.address;
    if (updates.lead_score !== undefined) target.leadScore = Number(updates.lead_score);
    if (updates.leadScore !== undefined) target.leadScore = Number(updates.leadScore);
    if (updates.estimated_retainer !== undefined) target.estimatedRetainer = Number(updates.estimated_retainer);
    if (updates.estimatedRetainer !== undefined) target.estimatedRetainer = Number(updates.estimatedRetainer);
    if (updates.pipeline_stage !== undefined) target.leadStatus = updates.pipeline_stage;
    if (updates.leadStatus !== undefined) target.leadStatus = updates.leadStatus;
    if (target.leadStatus !== prevStatus) {
      if (target.leadStatus === 'Archived') {
        target.archivedAt = target.archivedAt || new Date();
      } else if (prevStatus === 'Archived') {
        target.archivedAt = null;
      }
    }
    if (updates.is_hot_target !== undefined) target.isHotTarget = Boolean(updates.is_hot_target);
    if (updates.isHotTarget !== undefined) target.isHotTarget = Boolean(updates.isHotTarget);
    if (updates.assigned_user !== undefined) {
      const dbUser = updates.assigned_user;
      if (dbUser.firstName === 'Sophia') {
        // Parity with the DB path: Sophia assignment clears the human owner.
        target.assignedTo = 'Sophia (AI Sales Rep)';
        target.assignedUserId = null;
      } else if (dbUser.selfClaim === true || !dbUser.id) {
        console.warn('updateDbLead: assigned_user without ID detected, skipping assignment');
      } else if (dbUser.id && dbUser.firstName) {
        const roleTitle = ROLE_DISPLAY_TITLES[dbUser.role as AppRole] || dbUser.role;
        target.assignedTo = `${dbUser.firstName} (${roleTitle})`;
        target.assignedUserId = dbUser.id;
      }
    } else if (updates.assigned_to !== undefined) {
      console.warn('updateDbLead: Direct assigned_to assignment blocked for security');
    } else if (updates.assignedTo !== undefined) {
      console.warn('updateDbLead: Direct assignedTo assignment blocked for security');
    }
    // MCA-034 survivorship fields (parity with the DB path below).
    if (updates.industry !== undefined) target.industry = updates.industry;
    if (updates.serviceCategory !== undefined) target.serviceCategory = updates.serviceCategory;
    if (updates.service_category !== undefined) target.serviceCategory = updates.service_category;
    if (updates.leadSource !== undefined) target.leadSource = updates.leadSource;
    if (updates.lead_source !== undefined) target.leadSource = updates.lead_source;
    if (updates.county !== undefined) target.county = updates.county;
    if (updates.country !== undefined) target.country = updates.country;
    if (updates.estimatedValue !== undefined) target.estimatedValue = Number(updates.estimatedValue);
    if (updates.estimated_value !== undefined) target.estimatedValue = Number(updates.estimated_value);
    if (updates.googleMapsUrl !== undefined) target.googleMapsUrl = updates.googleMapsUrl;
    if (updates.google_maps_url !== undefined) target.googleMapsUrl = updates.google_maps_url;
    if (updates.googlePlaceId !== undefined) target.googlePlaceId = updates.googlePlaceId;
    if (updates.google_place_id !== undefined) target.googlePlaceId = updates.google_place_id;
    if (updates.ccbLicenseNumber !== undefined) target.ccbLicenseNumber = updates.ccbLicenseNumber;
    if (updates.ccb_license_number !== undefined) target.ccbLicenseNumber = updates.ccb_license_number;
    if (updates.opportunity_angle !== undefined) target.opportunityAngle = updates.opportunity_angle;
    if (updates.opportunityAngle !== undefined) target.opportunityAngle = updates.opportunityAngle;
    if (updates.recommended_service !== undefined) target.recommendedService = updates.recommended_service;
    if (updates.recommendedService !== undefined) target.recommendedService = updates.recommendedService;
    if (updates.first_connection_attempt !== undefined) target.firstConnectionAttempt = updates.first_connection_attempt;

    const updatedKeys = resolveSafeDedupKeys(
      computeLeadDedupKeys(target),
      inMemoryLeads,
      target.id
    );
    target.normalizedPhone = updatedKeys.normalizedPhone;
    target.normalizedDomain = updatedKeys.normalizedDomain;
    target.normalizedNameCity = updatedKeys.normalizedNameCity;
    target.updatedAt = new Date();

    if (target.leadStatus !== prevStatus) {
      target.statusHistory.unshift({
        id: Date.now(),
        leadId: target.id,
        previousStatus: prevStatus,
        newStatus: target.leadStatus,
        changedBy: updates.changed_by || 'Sophia',
        reason: updates.stage_change_reason || 'Pipeline progression',
        createdAt: new Date(),
      });
      inMemoryActivities.unshift({
        id: inMemoryActivities.length + 1,
        leadId: target.id,
        activityType: 'stage_changed',
        title: `Pipeline Stage Updated: ${target.businessName}`,
        description: `Transitioned from ${prevStatus} to ${target.leadStatus}`,
        metadata: { leadId: target.leadId, from: prevStatus, to: target.leadStatus },
        createdAt: new Date(),
      });
    }

    return target;
  };

  if (isDbConfigured) {
    try {
      await ensureLeadDeduplicationProtection();

      const updateFields: any = { updatedAt: new Date() };
      if (updates.business_name !== undefined) updateFields.businessName = updates.business_name;
      if (updates.businessName !== undefined) updateFields.businessName = updates.businessName;
      if (updates.contact_name !== undefined) updateFields.contactName = updates.contact_name;
      if (updates.contactName !== undefined) updateFields.contactName = updates.contactName;
      if (updates.phone !== undefined) updateFields.phone = updates.phone;
      if (updates.phone_e164 !== undefined) updateFields.phoneE164 = updates.phone_e164;
      if (updates.phoneE164 !== undefined) updateFields.phoneE164 = updates.phoneE164;
      if (updates.email !== undefined) updateFields.email = updates.email;
      if (updates.website !== undefined) updateFields.website = updates.website;
      if (validatedYelpUpdate.provided) updateFields.yelpUrl = validatedYelpUpdate.value;
      if (updates.niche !== undefined) updateFields.niche = updates.niche;
      if (updates.city !== undefined) updateFields.city = updates.city;
      if (updates.state !== undefined) updateFields.stateRegion = updates.state;
      if (updates.stateRegion !== undefined) updateFields.stateRegion = updates.stateRegion;
      if (updates.state_region !== undefined) updateFields.stateRegion = updates.state_region;
      if (updates.postalCode !== undefined) updateFields.postalCode = updates.postalCode;
      if (updates.postal_code !== undefined) updateFields.postalCode = updates.postal_code;
      if (updates.address !== undefined) updateFields.address = updates.address;
      if (updates.googleMapsUrl !== undefined) updateFields.googleMapsUrl = updates.googleMapsUrl;
      if (updates.google_maps_url !== undefined) updateFields.googleMapsUrl = updates.google_maps_url;
      if (updates.googlePlaceId !== undefined) updateFields.googlePlaceId = updates.googlePlaceId;
      if (updates.google_place_id !== undefined) updateFields.googlePlaceId = updates.google_place_id;
      if (updates.ccbLicenseNumber !== undefined) updateFields.ccbLicenseNumber = updates.ccbLicenseNumber;
      if (updates.ccb_license_number !== undefined) updateFields.ccbLicenseNumber = updates.ccb_license_number;
      if (updates.lead_score !== undefined) updateFields.leadScore = Number(updates.lead_score);
      if (updates.leadScore !== undefined) updateFields.leadScore = Number(updates.leadScore);
      if (updates.estimated_retainer !== undefined) updateFields.estimatedRetainer = Number(updates.estimated_retainer);
      if (updates.estimatedRetainer !== undefined) updateFields.estimatedRetainer = Number(updates.estimatedRetainer);
      if (updates.pipeline_stage !== undefined) updateFields.leadStatus = updates.pipeline_stage;
      if (updates.leadStatus !== undefined) updateFields.leadStatus = updates.leadStatus;
      if (updates.is_hot_target !== undefined) updateFields.isHotTarget = Boolean(updates.is_hot_target);
      if (updates.isHotTarget !== undefined) updateFields.isHotTarget = Boolean(updates.isHotTarget);
      if (updates.opportunity_angle !== undefined) updateFields.opportunityAngle = updates.opportunity_angle;
      if (updates.opportunityAngle !== undefined) updateFields.opportunityAngle = updates.opportunityAngle;
      if (updates.recommended_service !== undefined) updateFields.recommendedService = updates.recommended_service;
      if (updates.recommendedService !== undefined) updateFields.recommendedService = updates.recommendedService;
      if (updates.country !== undefined) updateFields.country = updates.country;
      // MCA-034 survivorship fields (parity with the memory path above).
      if (updates.industry !== undefined) updateFields.industry = updates.industry;
      if (updates.serviceCategory !== undefined) updateFields.serviceCategory = updates.serviceCategory;
      if (updates.service_category !== undefined) updateFields.serviceCategory = updates.service_category;
      if (updates.leadSource !== undefined) updateFields.leadSource = updates.leadSource;
      if (updates.lead_source !== undefined) updateFields.leadSource = updates.lead_source;
      if (updates.county !== undefined) updateFields.county = updates.county;
      if (updates.estimatedValue !== undefined) updateFields.estimatedValue = Number(updates.estimatedValue);
      if (updates.estimated_value !== undefined) updateFields.estimatedValue = Number(updates.estimated_value);
      if (updates.first_connection_attempt !== undefined) {
        if (!updates.first_connection_attempt) {
          updateFields.firstConnectionAttempt = null;
        } else {
          const parsedAttempt = new Date(updates.first_connection_attempt);
          if (!isNaN(parsedAttempt.getTime())) {
            updateFields.firstConnectionAttempt = parsedAttempt;
          }
        }
      }

      if (updates.assigned_user !== undefined) {
        const dbUser = updates.assigned_user;
        if (dbUser.firstName === 'Sophia') {
          updateFields.assignedTo = 'Sophia (AI Sales Rep)';
          updateFields.assignedUserId = null;
        } else {
          const roleTitle = ROLE_DISPLAY_TITLES[dbUser.role as AppRole] || dbUser.role;
          updateFields.assignedTo = `${dbUser.firstName} (${roleTitle})`;
          updateFields.assignedUserId = dbUser.id;
        }
      }

      const numId = Number(leadId);
      const whereClause = isNaN(numId)
        ? eq(schema.leads.leadId, String(leadId))
        : or(eq(schema.leads.id, numId), eq(schema.leads.leadId, String(leadId)));

      const updated = await db.transaction(async (tx: any) => {
        if (touchesIdentityFields) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(9042101)`);
        }

        const existingRows = await tx.select().from(schema.leads).where(whereClause).limit(1);
        const existingRow = existingRows[0];
        if (!existingRow) return null;

        if (
          updates.ai_enrichment !== undefined ||
          updates.rawPayload !== undefined ||
          updates.score_breakdown !== undefined ||
          updates.gaps !== undefined ||
          updates.estimated_revenue_lift !== undefined
        ) {
          const existingPayload = (existingRow.rawPayload as any) || {};
          updateFields.rawPayload = {
            ...existingPayload,
            ...(updates.rawPayload || {}),
            ...(updates.ai_enrichment ? { ai_enrichment: updates.ai_enrichment } : {}),
            ...(updates.score_breakdown ? { score_breakdown: updates.score_breakdown } : {}),
            ...(updates.gaps ? { gaps: updates.gaps } : {}),
            ...(updates.opportunity_angle ? { opportunity_angle: updates.opportunity_angle } : {}),
            ...(updates.recommended_service ? { recommended_service: updates.recommended_service } : {}),
            ...(updates.estimated_retainer ? { estimated_retainer: updates.estimated_retainer } : {}),
            ...(updates.estimated_revenue_lift ? { estimated_revenue_lift: updates.estimated_revenue_lift } : {}),
          };
        }

        if (touchesIdentityFields) {
          const activeDbLeads = await tx
            .select()
            .from(schema.leads)
            .where(
              and(
                sql`${schema.leads.deletedAt} IS NULL`,
                sql`COALESCE(${schema.leads.organizationId}, 1) = ${Number(existingRow.organizationId ?? 1)}`
              )
            );
          const others = activeDbLeads.filter((l: any) => l.id !== existingRow.id);
          const candidate = { ...existingRow, ...updateFields };
          const dupSummary = findDuplicateMatches(candidate, others);

          if (dupSummary.hasConfirmedDuplicate && dupSummary.confirmedMatch) {
            throw new LeadDuplicateConflictError({
              classification: 'confirmed',
              matchReason: dupSummary.confirmedMatch.reason,
              matchedFields: dupSummary.confirmedMatch.matchedFields,
              serialNo: dupSummary.existingLead?.serialNo,
              existingLead: dupSummary.existingLead,
              possibleMatches: dupSummary.possibleMatches,
            });
          }
          if (
            dupSummary.hasPossibleDuplicate &&
            dupSummary.possibleMatches[0] &&
            !options?.allowPossibleDuplicate
          ) {
            throw new LeadDuplicateConflictError({
              classification: 'possible',
              matchReason: dupSummary.possibleMatches[0].reason,
              matchedFields: dupSummary.possibleMatches[0].matchedFields,
              serialNo: dupSummary.existingLead?.serialNo,
              existingLead: dupSummary.existingLead,
              possibleMatches: dupSummary.possibleMatches,
            });
          }

          const safeKeys = resolveSafeDedupKeys(computeLeadDedupKeys(candidate), others, existingRow.id);
          updateFields.normalizedPhone = safeKeys.normalizedPhone;
          updateFields.normalizedDomain = safeKeys.normalizedDomain;
          updateFields.normalizedNameCity = safeKeys.normalizedNameCity;
        }

        if (updateFields.leadStatus !== undefined && updateFields.leadStatus !== existingRow.leadStatus) {
          if (updateFields.leadStatus === 'Archived') {
            updateFields.archivedAt = existingRow.archivedAt || new Date();
          } else if (existingRow.leadStatus === 'Archived') {
            updateFields.archivedAt = null;
          }
        }

        const [row] = await tx
          .update(schema.leads)
          .set(updateFields)
          .where(eq(schema.leads.id, existingRow.id))
          .returning();
        return row;
      });

      const memTarget = inMemoryLeads.find(
        (l) => (!isNaN(numId) && l.id === numId) || String(l.leadId) === String(leadId)
      );
      if (memTarget && updated) {
        Object.assign(memTarget, updated);
      }

      if (updated) return { ...updated, _dbSource: 'neon' };
    } catch (error: any) {
      if (error instanceof LeadDuplicateConflictError) throw error;
      console.error('updateDbLead DB update failed:', error?.message);
      throw error;
    }
  }

  const target = await withInMemoryLeadWriteLock(runMemoryUpdate);
  return target ? { ...target, _dbSource: 'in_memory' } : { success: true };
}

export async function archiveOrDeleteDbLead(leadId: string | number, softDelete = true) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const idNum = Number(leadId);
  const target = inMemoryLeads.find(
    (l) => (!isNaN(idNum) && l.id === idNum) || String(l.leadId) === String(leadId)
  );

  if (target) {
    if (softDelete) {
      target.deletedAt = new Date();
      target.leadStatus = 'Archived';
    } else {
      repoState.inMemoryLeads = inMemoryLeads.filter((l) => l.id !== target.id);
    }
  }

  if (isDbConfigured) {
    try {
      const numId = Number(leadId);
      const whereClause = isNaN(numId)
        ? eq(schema.leads.leadId, String(leadId))
        : or(eq(schema.leads.id, numId), eq(schema.leads.leadId, String(leadId)));

      if (softDelete) {
        await db
          .update(schema.leads)
          .set({ deletedAt: new Date(), leadStatus: 'Archived' })
          .where(whereClause);
      } else {
        await db.delete(schema.leads).where(whereClause);
      }
    } catch (error: any) {
      console.warn('archiveOrDeleteDbLead DB skipped (memory updated):', error?.message);
    }
  }

  return target || { success: true };
}

export async function bulkArchiveOrDeleteAuthorizedDbLeads(params: {
  leadIds: (string | number)[];
  dbUser: { id: number; role: string; status?: string; organizationId?: number | null } | null;
  pageContext?: Partial<LeadPageQueryContext> | null;
  softDelete?: boolean;
}): Promise<{
  success: boolean;
  partialSuccess: boolean;
  status: number;
  deletedCount: number;
  failedCount: number;
  deletedIds: string[];
  failedIds: string[];
  unauthorizedIds: string[];
  notFoundIds: string[];
  invalidIds: string[];
  error?: string;
}> {
  const { leadIds, dbUser, softDelete = true } = params;

  if (!dbUser || dbUser.status === 'suspended') {
    const rawIds = Array.isArray(leadIds)
      ? leadIds.map((id) => String(id).trim()).filter(Boolean)
      : [];
    return {
      success: false,
      partialSuccess: false,
      status: 403,
      deletedCount: 0,
      failedCount: rawIds.length,
      deletedIds: [],
      failedIds: rawIds,
      unauthorizedIds: rawIds,
      notFoundIds: [],
      invalidIds: rawIds,
      error: 'Forbidden: User account is not authorized to delete leads.',
    };
  }

  const submittedIds = Array.from(
    new Set(
      (Array.isArray(leadIds) ? leadIds : [])
        .map((id) => (typeof id === 'string' || typeof id === 'number' ? String(id).trim() : ''))
        .filter(Boolean)
    )
  );

  if (submittedIds.length === 0) {
    return {
      success: false,
      partialSuccess: false,
      status: 400,
      deletedCount: 0,
      failedCount: 0,
      deletedIds: [],
      failedIds: [],
      unauthorizedIds: [],
      notFoundIds: [],
      invalidIds: [],
      error: 'At least one selected lead ID must be provided for bulk deletion.',
    };
  }

  const numericSubmittedIds = submittedIds
    .filter((id) => /^\d+$/.test(id))
    .map((id) => Number(id))
    .filter((n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647);

  // Resolve matching active leads distinguishing external lead_id vs internal numeric PK id
  const activeRowsByLeadId = new Map<string, any>();
  const activeRowsByNumericId = new Map<number, any>();

  if (isDbConfigured && db) {
    const idPredicates = [inArray(schema.leads.leadId, submittedIds)];
    if (numericSubmittedIds.length > 0) {
      idPredicates.push(inArray(schema.leads.id, numericSubmittedIds));
    }

    const dbRows = await db
      .select({
        id: schema.leads.id,
        leadId: schema.leads.leadId,
        organizationId: schema.leads.organizationId,
        assignedUserId: schema.leads.assignedUserId,
        deletedAt: schema.leads.deletedAt,
      })
      .from(schema.leads)
      .where(and(sql`${schema.leads.deletedAt} IS NULL`, or(...idPredicates)));

    for (const row of dbRows) {
      if (row.leadId) activeRowsByLeadId.set(String(row.leadId), row);
      if (row.id !== undefined && row.id !== null) activeRowsByNumericId.set(Number(row.id), row);
    }
  } else {
    for (const memRow of inMemoryLeads) {
      if (memRow.deletedAt) continue;
      if (memRow.leadId) activeRowsByLeadId.set(String(memRow.leadId), memRow);
      if (memRow.id !== undefined && memRow.id !== null) {
        activeRowsByNumericId.set(Number(memRow.id), memRow);
      }
    }
  }

  const authorizedDbIds: number[] = [];
  const authorizedLeadIdStrings: string[] = [];
  const authorizedCanonicalMap = new Map<string, string>();
  const unauthorizedIds: string[] = [];
  const notFoundIds: string[] = [];
  const failedIds: string[] = [];
  const seenRowKeys = new Set<string>();

  for (const submittedId of submittedIds) {
    const numericCandidate = /^\d+$/.test(submittedId) ? Number(submittedId) : NaN;
    // Prefer external lead_id match first; fall back to internal numeric primary key id
    const matchedRow =
      activeRowsByLeadId.get(submittedId) ??
      (Number.isSafeInteger(numericCandidate) ? activeRowsByNumericId.get(numericCandidate) : undefined);

    if (!matchedRow) {
      notFoundIds.push(submittedId);
      failedIds.push(submittedId);
      continue;
    }

    if (!canUserAccessLead(dbUser, matchedRow)) {
      unauthorizedIds.push(submittedId);
      failedIds.push(submittedId);
      continue;
    }

    const rowKey =
      matchedRow.id !== undefined && matchedRow.id !== null
        ? `pk:${matchedRow.id}`
        : `lid:${matchedRow.leadId}`;
    const canonicalId = matchedRow.leadId ? String(matchedRow.leadId) : String(matchedRow.id);

    if (!seenRowKeys.has(rowKey)) {
      seenRowKeys.add(rowKey);
      if (typeof matchedRow.id === 'number' && Number.isSafeInteger(matchedRow.id)) {
        authorizedDbIds.push(matchedRow.id);
      }
      if (matchedRow.leadId) {
        authorizedLeadIdStrings.push(String(matchedRow.leadId));
      }
      authorizedCanonicalMap.set(rowKey, canonicalId);
    }
  }

  const candidateCount = authorizedCanonicalMap.size;
  if (candidateCount === 0) {
    const status = unauthorizedIds.length > 0 && notFoundIds.length === 0 ? 403 : 404;
    const error =
      unauthorizedIds.length > 0 && notFoundIds.length === 0
        ? 'Forbidden: You do not have permission to delete the selected leads.'
        : unauthorizedIds.length > 0
        ? 'No authorized active leads found among the selected IDs.'
        : 'None of the selected leads were found or they were already deleted.';
    return {
      success: false,
      partialSuccess: false,
      status,
      deletedCount: 0,
      failedCount: failedIds.length,
      deletedIds: [],
      failedIds,
      unauthorizedIds,
      notFoundIds,
      invalidIds: failedIds,
      error,
    };
  }

  const restricted = isRestrictedSalesRole(dbUser.role);
  const authorizedDbIdSet = new Set(authorizedDbIds);
  const authorizedLeadIdSet = new Set(authorizedLeadIdStrings);
  let actualDeletedIds: string[] = [];

  if (isDbConfigured && db) {
    const targetPredicates = [];
    if (authorizedDbIds.length > 0) {
      targetPredicates.push(inArray(schema.leads.id, authorizedDbIds));
    }
    if (authorizedLeadIdStrings.length > 0) {
      targetPredicates.push(inArray(schema.leads.leadId, authorizedLeadIdStrings));
    }

    const whereConditions = [or(...targetPredicates), sql`${schema.leads.deletedAt} IS NULL`];
    if (restricted) {
      whereConditions.push(eq(schema.leads.assignedUserId, dbUser.id));
    }

    if (softDelete) {
      const updatedRows = await db
        .update(schema.leads)
        .set({ deletedAt: new Date(), leadStatus: 'Archived', updatedAt: new Date() })
        .where(and(...whereConditions))
        .returning({ id: schema.leads.id, leadId: schema.leads.leadId });

      actualDeletedIds = updatedRows.map((r) => (r.leadId ? String(r.leadId) : String(r.id)));
      const deletedDbIdSet = new Set(updatedRows.map((r) => Number(r.id)));
      const deletedLeadIdSet = new Set(updatedRows.map((r) => String(r.leadId)));

      for (const memLead of inMemoryLeads) {
        if (
          (memLead.id !== undefined && deletedDbIdSet.has(Number(memLead.id))) ||
          (memLead.leadId && deletedLeadIdSet.has(String(memLead.leadId)))
        ) {
          memLead.deletedAt = new Date();
          memLead.leadStatus = 'Archived';
        }
      }
    } else {
      const deletedRows = await db
        .delete(schema.leads)
        .where(and(...whereConditions))
        .returning({ id: schema.leads.id, leadId: schema.leads.leadId });

      actualDeletedIds = deletedRows.map((r) => (r.leadId ? String(r.leadId) : String(r.id)));
      const deletedDbIdSet = new Set(deletedRows.map((r) => Number(r.id)));
      const deletedLeadIdSet = new Set(deletedRows.map((r) => String(r.leadId)));

      repoState.inMemoryLeads = inMemoryLeads.filter(
        (l) =>
          !(l.id !== undefined && deletedDbIdSet.has(Number(l.id))) &&
          !(l.leadId && deletedLeadIdSet.has(String(l.leadId)))
      );
    }
  } else {
    const matchesAuthorized = (l: any) =>
      !l.deletedAt &&
      (!restricted || Number(l.assignedUserId) === Number(dbUser.id)) &&
      ((l.id !== undefined && l.id !== null && authorizedDbIdSet.has(Number(l.id))) ||
        (l.leadId && authorizedLeadIdSet.has(String(l.leadId))));

    if (softDelete) {
      for (const memLead of inMemoryLeads) {
        if (matchesAuthorized(memLead)) {
          memLead.deletedAt = new Date();
          memLead.leadStatus = 'Archived';
          actualDeletedIds.push(memLead.leadId ? String(memLead.leadId) : String(memLead.id));
        }
      }
    } else {
      const kept: any[] = [];
      for (const memLead of inMemoryLeads) {
        if (matchesAuthorized(memLead)) {
          actualDeletedIds.push(memLead.leadId ? String(memLead.leadId) : String(memLead.id));
        } else {
          kept.push(memLead);
        }
      }
      repoState.inMemoryLeads = kept;
    }
  }

  return {
    success: actualDeletedIds.length > 0,
    partialSuccess: actualDeletedIds.length > 0 && failedIds.length > 0,
    status: actualDeletedIds.length > 0 ? 200 : 404,
    deletedCount: actualDeletedIds.length,
    failedCount: failedIds.length,
    deletedIds: actualDeletedIds,
    failedIds,
    unauthorizedIds,
    notFoundIds,
    invalidIds: failedIds,
  };
}

export function normalizePipelineStageInput(rawStage: unknown): string | null {
  if (typeof rawStage !== 'string') return null;
  const normalized = rawStage
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
  switch (normalized) {
    case 'new':
    case 'new lead':
      return 'New Lead';
    case 'contacted':
      return 'Contacted';
    case 'audit sent':
      return 'Audit Sent';
    case 'proposal sent':
      return 'Proposal Sent';
    case 'won':
      return 'Won';
    case 'retainer':
      return 'Retainer';
    case 'fail sms':
    case 'failed sms':
    case 'sms failed':
    case 'sms fail':
      return 'Fail SMS';
    case 'archive':
    case 'archived':
      return 'Archived';
    default:
      return null;
  }
}

export async function bulkUpdateDbLeadStage(params: {
  leadIds: (string | number)[];
  stage: string;
  dbUser: { id: number; role: string; status?: string; displayName?: string; organizationId?: number | null } | null;
  changedBy?: string;
  changeSource?: string;
  reason?: string;
}): Promise<{
  success: boolean;
  partialSuccess: boolean;
  status: number;
  stage: string;
  updatedCount: number;
  failedCount: number;
  updatedIds: string[];
  failedIds: string[];
  unauthorizedIds: string[];
  notFoundIds: string[];
  invalidIds: string[];
  error?: string;
}> {
  const { leadIds, stage, dbUser } = params;
  const rawIds = Array.from(
    new Set(
      (Array.isArray(leadIds) ? leadIds : [])
        .map((id) => (typeof id === 'string' || typeof id === 'number' ? String(id).trim() : ''))
        .filter(Boolean)
    )
  );

  if (!dbUser || dbUser.status === 'suspended') {
    return {
      success: false,
      partialSuccess: false,
      status: 403,
      stage: String(stage || ''),
      updatedCount: 0,
      failedCount: rawIds.length,
      updatedIds: [],
      failedIds: rawIds,
      unauthorizedIds: rawIds,
      notFoundIds: [],
      invalidIds: rawIds,
      error: 'Forbidden: User account is not authorized to update leads.',
    };
  }

  const normalizedStage = normalizePipelineStageInput(stage);
  if (!normalizedStage) {
    return {
      success: false,
      partialSuccess: false,
      status: 400,
      stage: String(stage || ''),
      updatedCount: 0,
      failedCount: rawIds.length,
      updatedIds: [],
      failedIds: rawIds,
      unauthorizedIds: [],
      notFoundIds: [],
      invalidIds: rawIds,
      error: 'Invalid pipeline stage specified.',
    };
  }

  if (rawIds.length === 0) {
    return {
      success: false,
      partialSuccess: false,
      status: 400,
      stage: normalizedStage,
      updatedCount: 0,
      failedCount: 0,
      updatedIds: [],
      failedIds: [],
      unauthorizedIds: [],
      notFoundIds: [],
      invalidIds: [],
      error: 'At least one selected lead ID must be provided for bulk stage update.',
    };
  }

  const numericSubmittedIds = rawIds
    .filter((id) => /^\d+$/.test(id))
    .map((id) => Number(id))
    .filter((n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647);

  const activeRowsByLeadId = new Map<string, any>();
  const activeRowsByNumericId = new Map<number, any>();

  if (isDbConfigured && db) {
    const idPredicates = [inArray(schema.leads.leadId, rawIds)];
    if (numericSubmittedIds.length > 0) {
      idPredicates.push(inArray(schema.leads.id, numericSubmittedIds));
    }

    const dbRows = await db
      .select({
        id: schema.leads.id,
        leadId: schema.leads.leadId,
        organizationId: schema.leads.organizationId,
        assignedUserId: schema.leads.assignedUserId,
        deletedAt: schema.leads.deletedAt,
        leadStatus: schema.leads.leadStatus,
        businessName: schema.leads.businessName,
      })
      .from(schema.leads)
      .where(and(sql`${schema.leads.deletedAt} IS NULL`, or(...idPredicates)));

    for (const row of dbRows) {
      if (row.leadId) activeRowsByLeadId.set(String(row.leadId), row);
      if (row.id !== undefined && row.id !== null) activeRowsByNumericId.set(Number(row.id), row);
    }
  } else {
    for (const memRow of inMemoryLeads) {
      if (memRow.deletedAt) continue;
      if (memRow.leadId) activeRowsByLeadId.set(String(memRow.leadId), memRow);
      if (memRow.id !== undefined && memRow.id !== null) {
        activeRowsByNumericId.set(Number(memRow.id), memRow);
      }
    }
  }

  const authorizedDbIds: number[] = [];
  const authorizedLeadIdStrings: string[] = [];
  const authorizedRows: any[] = [];
  const unauthorizedIds: string[] = [];
  const notFoundIds: string[] = [];
  const failedIds: string[] = [];
  const seenRowKeys = new Set<string>();

  for (const submittedId of rawIds) {
    const numericCandidate = /^\d+$/.test(submittedId) ? Number(submittedId) : NaN;
    const matchedRow =
      activeRowsByLeadId.get(submittedId) ??
      (Number.isSafeInteger(numericCandidate) ? activeRowsByNumericId.get(numericCandidate) : undefined);

    if (!matchedRow) {
      notFoundIds.push(submittedId);
      failedIds.push(submittedId);
      continue;
    }

    if (!canUserAccessLead(dbUser, matchedRow)) {
      unauthorizedIds.push(submittedId);
      failedIds.push(submittedId);
      continue;
    }

    const rowKey =
      matchedRow.id !== undefined && matchedRow.id !== null
        ? `pk:${matchedRow.id}`
        : `lid:${matchedRow.leadId}`;

    if (!seenRowKeys.has(rowKey)) {
      seenRowKeys.add(rowKey);
      authorizedRows.push(matchedRow);
      if (typeof matchedRow.id === 'number' && Number.isSafeInteger(matchedRow.id)) {
        authorizedDbIds.push(matchedRow.id);
      }
      if (matchedRow.leadId) {
        authorizedLeadIdStrings.push(String(matchedRow.leadId));
      }
    }
  }

  if (authorizedRows.length === 0) {
    const status = unauthorizedIds.length > 0 && notFoundIds.length === 0 ? 403 : 404;
    const error =
      unauthorizedIds.length > 0 && notFoundIds.length === 0
        ? 'Forbidden: You do not have permission to update the selected leads.'
        : unauthorizedIds.length > 0
        ? 'No authorized active leads found among the selected IDs.'
        : 'None of the selected leads were found or they were already deleted.';
    return {
      success: false,
      partialSuccess: false,
      status,
      stage: normalizedStage,
      updatedCount: 0,
      failedCount: failedIds.length,
      updatedIds: [],
      failedIds,
      unauthorizedIds,
      notFoundIds,
      invalidIds: failedIds,
      error,
    };
  }

  const restricted = isRestrictedSalesRole(dbUser.role);
  const changedBy = params.changedBy || dbUser.displayName || 'Agency User';
  const changeSource = params.changeSource || 'User';
  const reason = params.reason || 'Bulk stage update';
  const now = new Date();
  let actualUpdatedIds: string[] = [];

  if (isDbConfigured && db) {
    const targetPredicates = [];
    if (authorizedDbIds.length > 0) {
      targetPredicates.push(inArray(schema.leads.id, authorizedDbIds));
    }
    if (authorizedLeadIdStrings.length > 0) {
      targetPredicates.push(inArray(schema.leads.leadId, authorizedLeadIdStrings));
    }

    const whereConditions = [or(...targetPredicates), sql`${schema.leads.deletedAt} IS NULL`];
    if (restricted) {
      whereConditions.push(eq(schema.leads.assignedUserId, dbUser.id));
    }

    const previousById = new Map<number, { leadStatus: string; businessName: string; leadId: string; organizationId: number }>();
    for (const row of authorizedRows) {
      if (typeof row.id === 'number') {
        previousById.set(row.id, {
          leadStatus: String(row.leadStatus || 'New Lead'),
          businessName: String(row.businessName || row.leadId || 'Prospect'),
          leadId: row.leadId ? String(row.leadId) : String(row.id),
          organizationId: row.organizationId != null ? Number(row.organizationId) : 1,
        });
      }
    }

    const updatedRows = await db.transaction(async (tx: any) => {
      const rows = await tx
        .update(schema.leads)
        .set({
          leadStatus: normalizedStage,
          archivedAt:
            normalizedStage === 'Archived'
              ? sql`COALESCE(${schema.leads.archivedAt}, ${now})`
              : null,
          updatedAt: now,
        })
        .where(and(...whereConditions))
        .returning({
          id: schema.leads.id,
          leadId: schema.leads.leadId,
          businessName: schema.leads.businessName,
          organizationId: schema.leads.organizationId,
        });

      const changedHistoryRows: Array<{
        organizationId: number;
        leadId: number;
        previousStatus: string;
        newStatus: string;
        changedBy: string;
        changeSource: string;
        reason: string;
      }> = [];
      const changedActivityRows: Array<{
        organizationId: number;
        userId: number;
        leadId: number;
        activityType: string;
        title: string;
        description: string;
        metadata: Record<string, any>;
        createdAt: Date;
      }> = [];

      for (const r of rows) {
        const prev = previousById.get(Number(r.id));
        const previousStatus = prev?.leadStatus || 'New Lead';
        if (previousStatus !== normalizedStage) {
          changedHistoryRows.push({
            organizationId: Number(r.organizationId ?? prev?.organizationId ?? dbUser.organizationId ?? 1),
            leadId: Number(r.id),
            previousStatus,
            newStatus: normalizedStage,
            changedBy,
            changeSource,
            reason,
          });
          changedActivityRows.push({
            organizationId: Number(r.organizationId ?? prev?.organizationId ?? dbUser.organizationId ?? 1),
            userId: dbUser.id,
            leadId: Number(r.id),
            activityType: 'stage_changed',
            title: `Pipeline Stage Updated: ${r.businessName || prev?.businessName || 'Prospect'}`,
            description: `Transitioned from ${previousStatus} to ${normalizedStage}`,
            metadata: {
              leadId: r.leadId || prev?.leadId || String(r.id),
              from: previousStatus,
              to: normalizedStage,
              bulk: true,
            },
            createdAt: now,
          });
        }
      }

      if (changedHistoryRows.length > 0) {
        await tx.insert(schema.leadStatusHistory).values(changedHistoryRows);
      }
      if (changedActivityRows.length > 0) {
        await tx.insert(schema.activities).values(changedActivityRows);
      }

      return rows;
    });

    actualUpdatedIds = updatedRows.map((r: any) => (r.leadId ? String(r.leadId) : String(r.id)));
    const updatedDbIdSet = new Set(updatedRows.map((r: any) => Number(r.id)));
    const updatedLeadIdSet = new Set(updatedRows.map((r: any) => String(r.leadId)));

    for (const memLead of inMemoryLeads) {
      if (
        (memLead.id !== undefined && updatedDbIdSet.has(Number(memLead.id))) ||
        (memLead.leadId && updatedLeadIdSet.has(String(memLead.leadId)))
      ) {
        memLead.leadStatus = normalizedStage;
        memLead.archivedAt = normalizedStage === 'Archived' ? (memLead.archivedAt || now) : null;
        memLead.updatedAt = now;
        if (memLead.rawPayload && typeof memLead.rawPayload === 'object') {
          memLead.rawPayload = { ...memLead.rawPayload, pipeline_stage: normalizedStage };
        }
      }
    }
  } else {
    const authorizedDbIdSet = new Set(authorizedDbIds);
    const authorizedLeadIdSet = new Set(authorizedLeadIdStrings);

    await withInMemoryLeadWriteLock(async () => {
      for (const memLead of inMemoryLeads) {
        const matchesAuthorized =
          !memLead.deletedAt &&
          (!restricted || Number(memLead.assignedUserId) === Number(dbUser.id)) &&
          ((memLead.id !== undefined && memLead.id !== null && authorizedDbIdSet.has(Number(memLead.id))) ||
            (memLead.leadId && authorizedLeadIdSet.has(String(memLead.leadId))));

        if (!matchesAuthorized) continue;

        const prevStatus = String(memLead.leadStatus || 'New Lead');
        memLead.leadStatus = normalizedStage;
        memLead.archivedAt = normalizedStage === 'Archived' ? (memLead.archivedAt || now) : null;
        memLead.updatedAt = now;
        if (memLead.rawPayload && typeof memLead.rawPayload === 'object') {
          memLead.rawPayload = { ...memLead.rawPayload, pipeline_stage: normalizedStage };
        }

        if (prevStatus !== normalizedStage) {
          memLead.statusHistory = memLead.statusHistory || [];
          memLead.statusHistory.unshift({
            id: Date.now() + memLead.statusHistory.length,
            organizationId: memLead.organizationId != null ? Number(memLead.organizationId) : 1,
            leadId: memLead.id,
            previousStatus: prevStatus,
            newStatus: normalizedStage,
            changedBy,
            changeSource,
            reason,
            createdAt: now,
          });
          inMemoryActivities.unshift({
            id: inMemoryActivities.length + 1,
            organizationId: memLead.organizationId != null ? Number(memLead.organizationId) : 1,
            userId: dbUser.id,
            leadId: memLead.id,
            activityType: 'stage_changed',
            title: `Pipeline Stage Updated: ${memLead.businessName || 'Prospect'}`,
            description: `Transitioned from ${prevStatus} to ${normalizedStage}`,
            metadata: {
              leadId: memLead.leadId || String(memLead.id),
              from: prevStatus,
              to: normalizedStage,
              bulk: true,
            },
            createdAt: now,
          });
        }

        actualUpdatedIds.push(memLead.leadId ? String(memLead.leadId) : String(memLead.id));
      }
    });
  }

  return {
    success: actualUpdatedIds.length > 0,
    partialSuccess: actualUpdatedIds.length > 0 && failedIds.length > 0,
    status: actualUpdatedIds.length > 0 ? 200 : 404,
    stage: normalizedStage,
    updatedCount: actualUpdatedIds.length,
    failedCount: failedIds.length,
    updatedIds: actualUpdatedIds,
    failedIds,
    unauthorizedIds,
    notFoundIds,
    invalidIds: failedIds,
  };
}

export async function addDbLeadNote(leadId: string | number, noteData: any) {
  const lead = await getDbLeadById(leadId);
  const orgId = Number(noteData.organizationId ?? lead?.organizationId ?? 1);
  const note = {
    id: Math.floor(Math.random() * 900000) + 100000,
    organizationId: orgId,
    leadId: lead ? lead.id : Number(leadId),
    authorUserId: noteData.authorUserId ? Number(noteData.authorUserId) : null,
    authorName: noteData.author || noteData.authorName || 'Sophia',
    content: noteData.content,
    noteType: noteData.note_type || noteData.noteType || 'General',
    visibility: 'Internal',
    createdAt: new Date(),
  };

  if (lead && lead.notes) {
    lead.notes.unshift(note);
  }

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    organizationId: orgId,
    leadId: lead ? lead.id : Number(leadId),
    activityType: 'note_added',
    title: `Note Added for ${lead ? lead.businessName : 'Prospect'}`,
    description: note.content.slice(0, 80),
    metadata: { noteId: note.id },
    createdAt: new Date(),
  });

  if (isDbConfigured) {
    try {
      const [dbNote] = await db
        .insert(schema.crmNotes)
        .values({
          organizationId: orgId,
          leadId: lead ? lead.id : Number(leadId),
          authorUserId: note.authorUserId,
          authorName: note.authorName,
          content: note.content,
          noteType: note.noteType,
          visibility: 'Internal',
        })
        .returning();
      return dbNote;
    } catch (error: any) {
      console.warn('addDbLeadNote DB skipped (memory note created):', error?.message);
    }
  }

  return note;
}

export async function deleteDbLeadNote(
  noteId: number,
  dbUser?: { id: number; role: string; organizationId?: number | null } | null
): Promise<{ success: boolean; status?: number; error?: string }> {
  if (isDbConfigured && db) {
    const existingRows = await db
      .select({
        id: schema.crmNotes.id,
        organizationId: schema.crmNotes.organizationId,
        leadId: schema.crmNotes.leadId,
      })
      .from(schema.crmNotes)
      .where(eq(schema.crmNotes.id, noteId))
      .limit(1);

    const existingNote = existingRows[0];
    if (!existingNote) {
      return { success: false, status: 404, error: 'Note not found' };
    }

    if (dbUser) {
      const lead = await getDbLeadById(existingNote.leadId);
      if (lead && !canUserAccessLead(dbUser, lead)) {
        return { success: false, status: 403, error: 'Forbidden: Cannot delete note for inaccessible lead' };
      }
      if (
        !lead &&
        Number(existingNote.organizationId ?? 1) !== Number(dbUser.organizationId ?? 1)
      ) {
        return { success: false, status: 403, error: 'Forbidden: Cross-organization note delete denied' };
      }
    }

    await db.delete(schema.crmNotes).where(eq(schema.crmNotes.id, noteId));
    for (const l of inMemoryLeads) {
      if (l.notes) {
        l.notes = l.notes.filter((n: any) => n.id !== noteId);
      }
    }
    return { success: true };
  }

  for (const l of inMemoryLeads) {
    if (l.notes && l.notes.some((n: any) => n.id === noteId)) {
      if (dbUser && !canUserAccessLead(dbUser, l)) {
        return { success: false, status: 403, error: 'Forbidden: Cannot delete note for inaccessible lead' };
      }
      l.notes = l.notes.filter((n: any) => n.id !== noteId);
      return { success: true };
    }
  }

  return { success: false, status: 404, error: 'Note not found' };
}

/**
 * Move a lead from "New Lead" to "Contacted" once any outreach (SMS / email / call) is logged.
 * Only ever advances leads that are still "New Lead" — later pipeline stages are never touched.
 * Updates the main database (and the in-memory mirror) and records the stage change in history.
 */
export async function markDbLeadContacted(
  leadIdentifier: string | number,
  opts: {
    channel?: string;
    reason?: string;
    timestamp?: Date | string;
    preserveStageOnly?: boolean;
  } = {}
): Promise<{
  changed: boolean;
  status?: string;
  firstConnectionAttempt?: string;
  firstConnectionLabel?: string;
  lastContactedAt?: string;
  lastActivityAt?: string;
  lastContactMethod?: string;
}> {
  const isNewLeadStatus = isNewLeadStatusValue;
  const channelStr = String(opts.channel || 'Outreach').trim();
  const isSmsChannel = channelStr.toUpperCase().includes('SMS');
  const isReplyChannel = channelStr.toUpperCase().includes('REPLY');
  const reason = opts.reason || `Automatic: ${channelStr} activity logged`;
  const identifierStr = String(leadIdentifier ?? '').trim();
  const idNum = Number(identifierStr);
  const isNumeric = isSafePgInt(identifierStr);
  const eventTs = parseDateSafe(opts.timestamp) || new Date();
  const eventTsIso = eventTs.toISOString();

  let changed = false;
  let currentStatus: string | undefined;
  let firstConnectionAttemptIso: string | undefined;
  let firstConnectionLabel: string | undefined;
  let lastContactedAtIso: string | undefined;
  let lastActivityAtIso: string | undefined;
  let lastContactMethod: string | undefined;

  if (isDbConfigured && db && identifierStr) {
    try {
      let row:
        | {
            id: number;
            organizationId: number;
            leadStatus: string;
            firstConnectionAttempt: Date | null;
            rawPayload: unknown;
          }
        | undefined;

      if (isNumeric) {
        const rowsById = await db
          .select({
            id: schema.leads.id,
            organizationId: schema.leads.organizationId,
            leadStatus: schema.leads.leadStatus,
            firstConnectionAttempt: schema.leads.firstConnectionAttempt,
            rawPayload: schema.leads.rawPayload,
          })
          .from(schema.leads)
          .where(and(eq(schema.leads.id, idNum), sql`${schema.leads.deletedAt} IS NULL`))
          .limit(1);
        row = rowsById[0];
      }

      if (!row) {
        const rowsByLeadId = await db
          .select({
            id: schema.leads.id,
            organizationId: schema.leads.organizationId,
            leadStatus: schema.leads.leadStatus,
            firstConnectionAttempt: schema.leads.firstConnectionAttempt,
            rawPayload: schema.leads.rawPayload,
          })
          .from(schema.leads)
          .where(and(eq(schema.leads.leadId, identifierStr), sql`${schema.leads.deletedAt} IS NULL`))
          .limit(1);
        row = rowsByLeadId[0];
      }

      if (row) {
        currentStatus = row.leadStatus;
        const existingPayload = (row.rawPayload as Record<string, any>) || {};
        firstConnectionAttemptIso = row.firstConnectionAttempt
          ? new Date(row.firstConnectionAttempt).toISOString()
          : undefined;
        firstConnectionLabel = existingPayload.first_connection_label || undefined;

        const updatePayload: Record<string, any> = {};
        let nextPayload: Record<string, any> | null = null;
        const ensureNextPayload = () => {
          if (!nextPayload) nextPayload = { ...existingPayload };
          return nextPayload;
        };

        if (!opts.preserveStageOnly && isNewLeadStatus(row.leadStatus)) {
          updatePayload.leadStatus = 'Contacted';
          changed = true;
          currentStatus = 'Contacted';
          ensureNextPayload().pipeline_stage = 'Contacted';
        } else if (existingPayload.pipeline_stage && isNewLeadStatus(existingPayload.pipeline_stage) && !isNewLeadStatus(row.leadStatus)) {
          ensureNextPayload().pipeline_stage = row.leadStatus;
        }

        const maxIsoTimestamp = (existingIso: unknown, candidateDate: Date): string => {
          const parsedExisting = parseDateSafe(existingIso);
          if (!parsedExisting) return candidateDate.toISOString();
          return parsedExisting.getTime() >= candidateDate.getTime()
            ? parsedExisting.toISOString()
            : candidateDate.toISOString();
        };

        if (isSmsChannel) {
          if (!row.firstConnectionAttempt || eventTs.getTime() < new Date(row.firstConnectionAttempt).getTime()) {
            updatePayload.firstConnectionAttempt = eventTs;
            firstConnectionAttemptIso = eventTsIso;
          }
          if (!existingPayload.first_connection_label || (firstConnectionAttemptIso && (!existingPayload.first_connection_attempt || new Date(firstConnectionAttemptIso).getTime() < new Date(existingPayload.first_connection_attempt).getTime()))) {
            const p = ensureNextPayload();
            p.first_connection_label = existingPayload.first_connection_label || 'SMS-1';
            p.first_connection_attempt = firstConnectionAttemptIso || eventTsIso;
            firstConnectionLabel = p.first_connection_label;
            firstConnectionAttemptIso = p.first_connection_attempt;
          }
          const p = ensureNextPayload();
          lastActivityAtIso = maxIsoTimestamp(existingPayload.last_activity_at, eventTs);
          p.last_activity_at = lastActivityAtIso;
          if (!isReplyChannel) {
            lastContactedAtIso = maxIsoTimestamp(existingPayload.last_contacted_at, eventTs);
            const prevContactedDate = parseDateSafe(existingPayload.last_contacted_at);
            const isEventLatest = !prevContactedDate || eventTs.getTime() >= prevContactedDate.getTime();
            p.last_contact_method = isEventLatest ? 'SMS' : (existingPayload.last_contact_method || 'SMS');
            p.last_contacted_at = lastContactedAtIso;
            lastContactMethod = p.last_contact_method;
          } else {
            lastContactMethod = existingPayload.last_contact_method || 'SMS';
            lastContactedAtIso = existingPayload.last_contacted_at;
          }
        } else {
          const p = ensureNextPayload();
          lastActivityAtIso = maxIsoTimestamp(existingPayload.last_activity_at, eventTs);
          lastContactedAtIso = maxIsoTimestamp(existingPayload.last_contacted_at, eventTs);
          const prevContactedDate = parseDateSafe(existingPayload.last_contacted_at);
          const isEventLatest = !prevContactedDate || eventTs.getTime() >= prevContactedDate.getTime();
          p.last_activity_at = lastActivityAtIso;
          p.last_contact_method = isEventLatest ? channelStr : (existingPayload.last_contact_method || channelStr);
          p.last_contacted_at = lastContactedAtIso;
          lastContactMethod = p.last_contact_method;
        }

        if (nextPayload) {
          updatePayload.rawPayload = nextPayload;
        }

        if (Object.keys(updatePayload).length > 0) {
          updatePayload.updatedAt = new Date();
          await db
            .update(schema.leads)
            .set(updatePayload)
            .where(eq(schema.leads.id, row.id));

          if (changed) {
            try {
              await db.insert(schema.leadStatusHistory).values({
                organizationId: Number(row.organizationId ?? 1),
                leadId: row.id,
                previousStatus: row.leadStatus || 'New Lead',
                newStatus: 'Contacted',
                changedBy: 'CRM Automation',
                changeSource: 'Automation',
                reason,
              });
            } catch (histErr: any) {
              console.warn('markDbLeadContacted history skipped:', histErr?.message);
            }
          }
        }
      }
    } catch (error: any) {
      console.error('markDbLeadContacted DB update failed:', error?.message);
    }
  }

  const mem =
    inMemoryLeads.find((l) => !l.deletedAt && isNumeric && l.id === idNum) ||
    inMemoryLeads.find((l) => !l.deletedAt && String(l.leadId) === identifierStr);
  if (mem) {
    if (!opts.preserveStageOnly && isNewLeadStatus(mem.leadStatus)) {
      const prev = mem.leadStatus || 'New Lead';
      mem.leadStatus = 'Contacted';
      mem.updatedAt = eventTs;
      mem.rawPayload = {
        ...(mem.rawPayload || {}),
        pipeline_stage: 'Contacted',
      };
      mem.statusHistory = mem.statusHistory || [];
      mem.statusHistory.unshift({
        id: Date.now(),
        leadId: mem.id,
        previousStatus: prev,
        newStatus: 'Contacted',
        changedBy: 'CRM Automation',
        reason,
        createdAt: eventTs,
      });
      changed = true;
      currentStatus = 'Contacted';
    } else if (!currentStatus) {
      currentStatus = mem.leadStatus;
    }

    if (isSmsChannel) {
      if (!mem.firstConnectionAttempt) {
        mem.firstConnectionAttempt = eventTs;
        firstConnectionAttemptIso = firstConnectionAttemptIso || eventTsIso;
      } else if (!firstConnectionAttemptIso) {
        firstConnectionAttemptIso = new Date(mem.firstConnectionAttempt).toISOString();
      }
      mem.rawPayload = {
        ...(mem.rawPayload || {}),
        first_connection_label: mem.rawPayload?.first_connection_label || 'SMS-1',
        first_connection_attempt:
          mem.rawPayload?.first_connection_attempt || firstConnectionAttemptIso || eventTsIso,
        last_activity_at: eventTsIso,
        ...(!isReplyChannel
          ? {
              last_contact_method: 'SMS',
              last_contacted_at: eventTsIso,
            }
          : {}),
      };
      mem.updatedAt = eventTs;
      firstConnectionLabel = firstConnectionLabel || mem.rawPayload.first_connection_label;
      lastActivityAtIso = lastActivityAtIso || eventTsIso;
      lastContactMethod = lastContactMethod || mem.rawPayload.last_contact_method;
      lastContactedAtIso = lastContactedAtIso || mem.rawPayload.last_contacted_at;
    } else {
      mem.rawPayload = {
        ...(mem.rawPayload || {}),
        last_activity_at: eventTsIso,
        last_contact_method: channelStr,
        last_contacted_at: eventTsIso,
      };
      mem.updatedAt = eventTs;
      lastActivityAtIso = lastActivityAtIso || eventTsIso;
      lastContactMethod = lastContactMethod || channelStr;
      lastContactedAtIso = lastContactedAtIso || eventTsIso;
    }
  }

  return {
    changed,
    status: currentStatus,
    firstConnectionAttempt: firstConnectionAttemptIso,
    firstConnectionLabel,
    lastContactedAt: lastContactedAtIso,
    lastActivityAt: lastActivityAtIso,
    lastContactMethod,
  };
}

export function isFailSmsTransitionEligible(rawStatus: unknown): boolean {
  const normalized = String(rawStatus || '')
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, ' ');
  return (
    normalized === '' ||
    normalized === 'new' ||
    normalized === 'new lead' ||
    normalized === 'new leads' ||
    normalized === 'contacted'
  );
}

export async function markDbLeadFailSms(
  leadIdentifier: string | number,
  opts: {
    reason?: string;
    timestamp?: Date | string;
    externalMessageId?: string;
    changedBy?: string;
  } = {}
): Promise<{
  changed: boolean;
  status?: string;
  leadId?: string;
  previousStatus?: string;
}> {
  const identifierStr = String(leadIdentifier ?? '').trim();
  if (!identifierStr) return { changed: false };

  const isNumeric = isSafePgInt(identifierStr);
  const idNum = Number(identifierStr);
  const eventTs = parseDateSafe(opts.timestamp) || new Date();
  const eventTsIso = eventTs.toISOString();
  const reason = (opts.reason || 'Automatic: outbound SMS failed to send').slice(0, 240);
  const changedBy = opts.changedBy || 'CRM Automation';

  let changed = false;
  let currentStatus: string | undefined;
  let previousStatus: string | undefined;
  let publicLeadId: string | undefined;

  if (isDbConfigured && db) {
    try {
      let row:
        | {
            id: number;
            leadId: string;
            organizationId: number;
            leadStatus: string;
            rawPayload: unknown;
          }
        | undefined;

      if (isNumeric) {
        const rowsById = await db
          .select({
            id: schema.leads.id,
            leadId: schema.leads.leadId,
            organizationId: schema.leads.organizationId,
            leadStatus: schema.leads.leadStatus,
            rawPayload: schema.leads.rawPayload,
          })
          .from(schema.leads)
          .where(and(eq(schema.leads.id, idNum), sql`${schema.leads.deletedAt} IS NULL`))
          .limit(1);
        row = rowsById[0];
      }

      if (!row) {
        const rowsByLeadId = await db
          .select({
            id: schema.leads.id,
            leadId: schema.leads.leadId,
            organizationId: schema.leads.organizationId,
            leadStatus: schema.leads.leadStatus,
            rawPayload: schema.leads.rawPayload,
          })
          .from(schema.leads)
          .where(and(eq(schema.leads.leadId, identifierStr), sql`${schema.leads.deletedAt} IS NULL`))
          .limit(1);
        row = rowsByLeadId[0];
      }

      if (row) {
        publicLeadId = row.leadId || String(row.id);
        previousStatus = row.leadStatus || 'New Lead';
        currentStatus = row.leadStatus;
        if (isFailSmsTransitionEligible(row.leadStatus)) {
          const existingPayload = (row.rawPayload as Record<string, any>) || {};
          const nextPayload = {
            ...existingPayload,
            pipeline_stage: 'Fail SMS',
            last_sms_failed_at: eventTsIso,
            last_sms_failure_reason: reason,
            ...(opts.externalMessageId ? { last_failed_sms_id: opts.externalMessageId } : {}),
          };

          await db
            .update(schema.leads)
            .set({
              leadStatus: 'Fail SMS',
              archivedAt: null,
              rawPayload: nextPayload,
              updatedAt: eventTs,
            })
            .where(eq(schema.leads.id, row.id));

          try {
            await db.insert(schema.leadStatusHistory).values({
              organizationId: Number(row.organizationId ?? 1),
              leadId: row.id,
              previousStatus,
              newStatus: 'Fail SMS',
              changedBy,
              changeSource: 'Automation',
              reason,
            });
          } catch (histErr: any) {
            console.warn('markDbLeadFailSms history skipped:', histErr?.message);
          }

          changed = true;
          currentStatus = 'Fail SMS';
        }
      }
    } catch (error: any) {
      console.error('markDbLeadFailSms DB update failed:', error?.message);
    }
  }

  const mem =
    inMemoryLeads.find((l) => !l.deletedAt && isNumeric && l.id === idNum) ||
    inMemoryLeads.find((l) => !l.deletedAt && String(l.leadId) === identifierStr);
  if (mem) {
    publicLeadId = publicLeadId || mem.leadId || String(mem.id);
    if (isFailSmsTransitionEligible(mem.leadStatus)) {
      const prev = mem.leadStatus || 'New Lead';
      previousStatus = previousStatus || prev;
      mem.leadStatus = 'Fail SMS';
      mem.archivedAt = null;
      mem.updatedAt = eventTs;
      mem.rawPayload = {
        ...(mem.rawPayload || {}),
        pipeline_stage: 'Fail SMS',
        last_sms_failed_at: eventTsIso,
        last_sms_failure_reason: reason,
        ...(opts.externalMessageId ? { last_failed_sms_id: opts.externalMessageId } : {}),
      };
      mem.statusHistory = mem.statusHistory || [];
      mem.statusHistory.unshift({
        id: Date.now() + mem.statusHistory.length,
        leadId: mem.id,
        previousStatus: prev,
        newStatus: 'Fail SMS',
        changedBy,
        changeSource: 'Automation',
        reason,
        createdAt: eventTs,
      });
      changed = true;
      currentStatus = 'Fail SMS';
    } else if (!currentStatus) {
      currentStatus = mem.leadStatus;
    }
  }

  return {
    changed,
    status: currentStatus,
    leadId: publicLeadId,
    previousStatus,
  };
}

export async function addDbLeadCall(leadId: string | number, callData: any) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const lead = await getDbLeadById(leadId);
  const callOrganizationId = Number(callData.organizationId ?? lead?.organizationId ?? NaN);
  const call = {
    id: Math.floor(Math.random() * 900000) + 100000,
    organizationId: Number.isInteger(callOrganizationId) && callOrganizationId > 0 ? callOrganizationId : 1,
    leadId: lead ? lead.id : Number(leadId),
    phone: callData.phone || (lead ? lead.phone : ''),
    contactPhone: callData.contact_phone || (lead ? lead.phone : ''),
    direction: callData.direction || 'Outbound',
    provider: callData.provider || 'Telnyx',
    externalCallId: callData.external_call_id || `call-${Date.now()}`,
    status: callData.status || 'Completed',
    durationSeconds: callData.duration_seconds || 120,
    recordingUrl: callData.recording_url || null,
    transcript: callData.transcript || null,
    aiSummary: callData.ai_summary || null,
    callOutcome: callData.call_outcome || 'Connected - Positive Interest',
    createdAt: new Date(),
  };

  if (lead) {
    if (!lead.calls) lead.calls = [];
    lead.calls.unshift(call);
  }

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    organizationId: call.organizationId,
    leadId: lead ? lead.id : Number(leadId),
    activityType: 'call_logged',
    title: `Call Logged: ${call.direction} to ${call.phone}`,
    description: `Outcome: ${call.callOutcome} (${call.durationSeconds}s)`,
    metadata: { callId: call.id, outcome: call.callOutcome },
    createdAt: new Date(),
  });

  if ((call.direction || 'Outbound').toLowerCase() === 'outbound') {
    await markDbLeadContacted(leadId, { channel: 'Call' }).catch(() => {});
  }

  if (isDbConfigured) {
    try {
      const [dbCall] = await db
        .insert(schema.calls)
        .values(call)
        .returning();
      return dbCall;
    } catch (error: any) {
      console.warn('addDbLeadCall DB skipped (memory call logged):', error?.message);
    }
  }

  return call;
}

export async function addDbLeadEmail(leadId: string | number, emailData: any) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const lead = await getDbLeadById(leadId);
  const emailOrganizationId = Number(emailData.organizationId ?? lead?.organizationId ?? NaN);
  const emailMsg = {
    id: Math.floor(Math.random() * 900000) + 100000,
    organizationId: Number.isInteger(emailOrganizationId) && emailOrganizationId > 0 ? emailOrganizationId : 1,
    leadId: lead ? lead.id : Number(leadId),
    direction: emailData.direction || 'Outbound',
    subject: emailData.subject || 'Follow-Up Regarding Local Contractor Growth',
    body: emailData.body || '',
    status: emailData.status || 'Sent',
    provider: emailData.provider || 'Gmail API',
    externalMessageId: emailData.external_message_id || `msg-${Date.now()}`,
    sentAt: new Date(),
    createdAt: new Date(),
  };

  if (lead) {
    if (!lead.emails) lead.emails = [];
    lead.emails.unshift(emailMsg);
  }

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    organizationId: emailMsg.organizationId,
    leadId: lead ? lead.id : Number(leadId),
    activityType: 'email_sent',
    title: `Email Sent: "${emailMsg.subject}"`,
    description: `Dispatched to ${lead ? lead.email : 'contractor'}`,
    metadata: { emailId: emailMsg.id, subject: emailMsg.subject },
    createdAt: new Date(),
  });

  if ((emailMsg.direction || 'Outbound').toLowerCase() === 'outbound') {
    await markDbLeadContacted(leadId, { channel: 'Email' }).catch(() => {});
  }

  if (isDbConfigured) {
    try {
      const [dbMsg] = await db
        .insert(schema.emailMessages)
        .values(emailMsg)
        .returning();
      return dbMsg;
    } catch (error: any) {
      console.warn('addDbLeadEmail DB skipped (memory email logged):', error?.message);
    }
  }

  return emailMsg;
}

export function normalizePhoneToE164(phone?: string | null): string | null {
  const raw = String(phone || '').trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  // Pakistan local mobile format 03xxxxxxxxx -> +923xxxxxxxxx.
  // Previously this fell through to +03xxxxxxxxx, an undeliverable
  // number that Telnyx rejects and that never matches inbound +92.
  if (/^03\d{9}$/.test(digits)) return `+92${digits.slice(1)}`;
  if (/^0092\d{10}$/.test(digits)) return `+${digits.slice(2)}`;
  if (raw.startsWith('+') && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

export async function withSmsRecipientLock<T>(
  phoneE164: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = normalizePhoneToE164(phoneE164) || String(phoneE164 || '').trim() || '__default__';

  const prev = inFlightRecipientLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate, () => gate);
  inFlightRecipientLocks.set(key, chained);

  try {
    await prev;
    if (isDbConfigured && db) {
      // pg_advisory_xact_lock only holds inside a transaction (main's
      // outside-transaction variant released immediately = no lock).
      return await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
        return await fn();
      });
    }
    return await fn();
  } finally {
    release();
    if (inFlightRecipientLocks.get(key) === chained) {
      inFlightRecipientLocks.delete(key);
    }
  }
}

async function ensureSmsSendAttemptsTable(): Promise<void> {
  if (!isDbConfigured || !db) return;
  if (!smsSendAttemptsInitPromise) {
    repoState.smsSendAttemptsInitPromise = (async () => {
      try {
        await db.execute(
          sql.raw(`
            CREATE TABLE IF NOT EXISTS "sms_send_attempts" (
              "id" serial PRIMARY KEY NOT NULL,
              "idempotency_key" text,
              "batch_id" text,
              "lead_id" integer REFERENCES "leads"("id") ON DELETE SET NULL,
              "organization_id" integer DEFAULT 1,
              "phone" text NOT NULL,
              "phone_e164" text,
              "from_number" text,
              "status" text DEFAULT 'FAILED' NOT NULL,
              "http_status" integer,
              "error_code" text,
              "error_message" text,
              "external_message_id" text,
              "created_at" timestamp DEFAULT now() NOT NULL,
              "updated_at" timestamp DEFAULT now() NOT NULL
            );
            ALTER TABLE "sms_send_attempts" ADD COLUMN IF NOT EXISTS "idempotency_key" text;
            ALTER TABLE "sms_send_attempts" ADD COLUMN IF NOT EXISTS "phone_e164" text;
            ALTER TABLE "sms_send_attempts" ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'FAILED' NOT NULL;
            ALTER TABLE "sms_send_attempts" ADD COLUMN IF NOT EXISTS "external_message_id" text;
            ALTER TABLE "sms_send_attempts" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now() NOT NULL;
            ALTER TABLE "sms_send_attempts" ALTER COLUMN "error_message" DROP NOT NULL;
            CREATE INDEX IF NOT EXISTS "sms_send_attempts_batch_id_idx" ON "sms_send_attempts" ("batch_id");
            CREATE INDEX IF NOT EXISTS "sms_send_attempts_phone_idx" ON "sms_send_attempts" ("phone");
            CREATE INDEX IF NOT EXISTS "sms_send_attempts_phone_e164_idx" ON "sms_send_attempts" ("phone_e164");
            CREATE INDEX IF NOT EXISTS "sms_send_attempts_created_at_idx" ON "sms_send_attempts" ("created_at");
            CREATE UNIQUE INDEX IF NOT EXISTS "sms_send_attempts_idempotency_key_uniq" ON "sms_send_attempts" ("idempotency_key") WHERE "idempotency_key" IS NOT NULL;
          `)
        );
      } catch (err: any) {
        console.warn('[SMS Send Attempts] ensure table warning:', err?.message);
        repoState.smsSendAttemptsInitPromise = null;
      }
    })();
  }
  await smsSendAttemptsInitPromise;
}

async function ensureSmsOptOutsTable(): Promise<void> {
  if (!isDbConfigured || !db) return;
  if (!smsOptOutsInitPromise) {
    repoState.smsOptOutsInitPromise = (async () => {
      try {
        await db.execute(
          sql.raw(`
            CREATE TABLE IF NOT EXISTS "sms_opt_outs" (
              "id" serial PRIMARY KEY NOT NULL,
              "organization_id" integer,
              "phone_e164" text NOT NULL,
              "source" text DEFAULT 'inbound_stop' NOT NULL,
              "created_at" timestamp DEFAULT now() NOT NULL
            );
            ALTER TABLE "sms_opt_outs"
              ADD COLUMN IF NOT EXISTS "organization_id" integer;
            DROP INDEX IF EXISTS "sms_opt_outs_phone_e164_uniq";
            CREATE UNIQUE INDEX IF NOT EXISTS "sms_opt_outs_org_phone_uniq"
              ON "sms_opt_outs" ("organization_id", "phone_e164");
          `)
        );
      } catch (err: any) {
        console.warn('[SMS Opt Outs] ensure table warning:', err?.message);
        repoState.smsOptOutsInitPromise = null;
  repoState.contactConsentsInitPromise = null;
      }
    })();
  }
  await smsOptOutsInitPromise;
}

export async function addPhoneToSmsOptOuts(
  phone: string,
  source: string = 'inbound_stop',
  organizationId?: number | null
): Promise<boolean> {
  const orgId =
    organizationId !== undefined && organizationId !== null ? Number(organizationId) : null;
  const phoneE164 = normalizePhoneToE164(phone);
  if (!phoneE164) return false;

  await ensureSmsOptOutsTable();
  const cleanSource = String(source || 'inbound_stop').trim().slice(0, 80) || 'inbound_stop';
  const now = new Date();

  if (
    !inMemorySmsOptOuts.some(
      (row) =>
        row.phoneE164 === phoneE164 &&
        (row.organizationId ?? null) === orgId
    )
  ) {
    inMemorySmsOptOuts.push({
      id: repoState.nextInMemorySmsOptOutId++,
      organizationId: orgId,
      phoneE164,
      source: cleanSource,
      createdAt: now,
    });
  }

  if (isDbConfigured && db) {
    try {
      await db.execute(sql`
        INSERT INTO sms_opt_outs (organization_id, phone_e164, source, created_at)
        VALUES (${orgId}, ${phoneE164}, ${cleanSource}, ${now})
        ON CONFLICT (organization_id, phone_e164) DO NOTHING
      `);
    } catch (err: any) {
      console.warn('[SMS Opt Outs] DB insert warning:', err?.message);
    }
  }

  return true;
}

export async function isPhoneInSmsOptOuts(
  phone: string,
  organizationId?: number | null
): Promise<{ optedOut: boolean; source?: string }> {
  const phoneE164 = normalizePhoneToE164(phone);
  const last10 = getPhoneLast10(phoneE164 || phone);
  if (!phoneE164 && !last10) return { optedOut: false };

  await ensureSmsOptOutsTable();

  const memOptOut = inMemorySmsOptOuts.find(
    (row) =>
      (row.phoneE164 === phoneE164 ||
        (last10 && getPhoneLast10(row.phoneE164) === last10)) &&
      // Legacy/global rows (no org) suppress for everyone; org rows only
      // suppress inside their own organisation.
      (row.organizationId == null ||
        organizationId == null ||
        Number(row.organizationId) === Number(organizationId))
  );
  if (memOptOut) {
    return { optedOut: true, source: memOptOut.source };
  }

  for (const memLead of inMemoryLeads) {
    if (!memLead || memLead.deletedAt) continue;
    if (
      organizationId !== undefined &&
      organizationId !== null &&
      Number(memLead.organizationId ?? 1) !== Number(organizationId)
    ) {
      continue;
    }
    const leadLast10 = getPhoneLast10(memLead.phoneE164 || memLead.phone);
    if (!last10 || leadLast10 !== last10) continue;
    const opted =
      memLead.doNotContact === true ||
      memLead.rawPayload?.sms_opt_out === true ||
      String(memLead.rawPayload?.sms_opt_out || '').toLowerCase() === 'true';
    if (opted) {
      return { optedOut: true, source: 'lead_do_not_contact' };
    }
  }

  if (isDbConfigured && db) {
    try {
      if (phoneE164) {
        const optRows = await db
          .select({ source: schema.smsOptOuts.source })
          .from(schema.smsOptOuts)
          .where(
            and(
              eq(schema.smsOptOuts.phoneE164, phoneE164),
              organizationId != null
                ? sql`(${schema.smsOptOuts.organizationId} IS NULL OR ${schema.smsOptOuts.organizationId} = ${Number(organizationId)})`
                : sql`1=1`
            )
          )
          .limit(1);
        if (optRows[0]) {
          return { optedOut: true, source: optRows[0].source || 'sms_opt_outs' };
        }
      }

      if (last10) {
        const leadRes: any = await db.execute(sql`
          SELECT 1 AS hit
          FROM leads
          WHERE deleted_at IS NULL
            AND (${organizationId ?? null}::integer IS NULL
                 OR COALESCE(organization_id, 1) = ${organizationId ?? null})
            AND (
              do_not_contact = true
              OR LOWER(COALESCE(raw_payload->>'sms_opt_out', '')) = 'true'
            )
            AND (
              right(regexp_replace(coalesce(phone_e164, ''), '[^0-9]', '', 'g'), 10) = ${last10}
              OR right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
            )
          LIMIT 1
        `);
        if (leadRes?.rows?.[0]) {
          if (phoneE164) {
            await addPhoneToSmsOptOuts(phoneE164, 'lead_do_not_contact', organizationId ?? null).catch(() => {});
          }
          return { optedOut: true, source: 'lead_do_not_contact' };
        }
      }
    } catch (err: any) {
      console.warn('[SMS Opt Outs] DB check warning:', err?.message);
    }
  }

  return { optedOut: false };
}


// ---------------------------------------------------------------------------
// Consent registry + compliance gate (Sprint 1 P0 batch 3, MCA-011/MCA-012)
// Outbound marketing SMS / AI calls must reference a granted, unexpired,
// unrevoked consent record for the organisation + phone + channel, or a
// documented exemption (prior inbound conversation from the recipient).
// Unknown consent fails closed. Suppression (opt-out) always wins.
// ---------------------------------------------------------------------------

async function ensureContactConsentsTable(): Promise<void> {
  if (!isDbConfigured || !db) return;
  if (!contactConsentsInitPromise) {
    repoState.contactConsentsInitPromise = (async () => {
      try {
        await db.execute(
          sql.raw(`
            CREATE TABLE IF NOT EXISTS "contact_consents" (
              "id" serial PRIMARY KEY NOT NULL,
              "organization_id" integer,
              "lead_id" integer,
              "phone_e164" text NOT NULL,
              "channel" text DEFAULT 'sms' NOT NULL,
              "status" text DEFAULT 'granted' NOT NULL,
              "source" text DEFAULT 'manual' NOT NULL,
              "method" text,
              "scope" text,
              "proof" text,
              "captured_at" timestamp DEFAULT now() NOT NULL,
              "expires_at" timestamp,
              "revoked_at" timestamp,
              "created_at" timestamp DEFAULT now() NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS "contact_consents_org_phone_channel_uniq"
              ON "contact_consents" ("organization_id", "phone_e164", "channel");
          `)
        );
      } catch (err: any) {
        console.warn('[Contact Consents] ensure table warning:', err?.message);
        repoState.contactConsentsInitPromise = null;
      }
    })();
  }
  await contactConsentsInitPromise;
}

export interface RecordConsentParams {
  phone: string;
  organizationId?: number | null;
  leadId?: number | null;
  channel?: string;
  status?: 'granted' | 'revoked';
  source: string;
  method?: string | null;
  scope?: string | null;
  proof?: string | null;
  capturedAt?: Date;
  expiresAt?: Date | null;
}

export async function recordContactConsent(
  params: RecordConsentParams
): Promise<boolean> {
  const phoneE164 = normalizePhoneToE164(params.phone);
  if (!phoneE164) return false;
  const orgId =
    params.organizationId !== undefined && params.organizationId !== null
      ? Number(params.organizationId)
      : null;
  const channel = String(params.channel || 'sms').trim().toLowerCase().slice(0, 32) || 'sms';
  const status = params.status === 'revoked' ? 'revoked' : 'granted';
  const source = String(params.source || 'manual').trim().slice(0, 120) || 'manual';
  const now = new Date();
  const capturedAt = params.capturedAt || now;
  const revokedAt = status === 'revoked' ? now : null;

  await ensureContactConsentsTable();

  const existingIdx = inMemoryContactConsents.findIndex(
    (row) =>
      row.phoneE164 === phoneE164 &&
      row.channel === channel &&
      (row.organizationId ?? null) === orgId
  );
  const record = {
    id: existingIdx >= 0 ? inMemoryContactConsents[existingIdx].id : repoState.nextInMemoryConsentId++,
    organizationId: orgId,
    leadId: params.leadId ?? null,
    phoneE164,
    channel,
    status,
    source,
    method: params.method ?? null,
    scope: params.scope ?? null,
    proof: params.proof ?? null,
    capturedAt,
    expiresAt: params.expiresAt ?? null,
    revokedAt,
    createdAt: now,
  };
  if (existingIdx >= 0) inMemoryContactConsents[existingIdx] = record;
  else inMemoryContactConsents.push(record);

  if (status === 'revoked') {
    // Revocation is also suppression: honour immediately everywhere.
    await addPhoneToSmsOptOuts(phoneE164, 'consent_revoked', orgId).catch(() => {});
  }

  if (isDbConfigured && db) {
    try {
      await db.execute(sql`
        INSERT INTO contact_consents
          (organization_id, lead_id, phone_e164, channel, status, source, method, scope, proof, captured_at, expires_at, revoked_at, created_at)
        VALUES (${orgId}, ${params.leadId ?? null}, ${phoneE164}, ${channel}, ${status}, ${source},
                ${params.method ?? null}, ${params.scope ?? null}, ${params.proof ?? null},
                ${capturedAt}, ${params.expiresAt ?? null}, ${revokedAt}, ${now})
        ON CONFLICT (organization_id, phone_e164, channel) DO UPDATE SET
          lead_id = EXCLUDED.lead_id,
          status = EXCLUDED.status,
          source = EXCLUDED.source,
          method = EXCLUDED.method,
          scope = EXCLUDED.scope,
          proof = EXCLUDED.proof,
          captured_at = EXCLUDED.captured_at,
          expires_at = EXCLUDED.expires_at,
          revoked_at = EXCLUDED.revoked_at
      `);
    } catch (err: any) {
      console.warn('[Contact Consents] DB upsert warning:', err?.message);
    }
  }
  return true;
}

export interface ConsentStatusResult {
  status: 'granted' | 'revoked' | 'expired' | 'unknown';
  source?: string;
  capturedAt?: Date | null;
}

export async function getContactConsentStatus(
  phone: string,
  organizationId?: number | null,
  channel: string = 'sms'
): Promise<ConsentStatusResult> {
  const phoneE164 = normalizePhoneToE164(phone);
  if (!phoneE164) return { status: 'unknown' };
  const cleanChannel = String(channel || 'sms').trim().toLowerCase() || 'sms';
  await ensureContactConsentsTable();

  const evaluate = (row: {
    status: string;
    source?: string;
    capturedAt?: Date | null;
    expiresAt?: Date | null;
    revokedAt?: Date | null;
  }): ConsentStatusResult => {
    if (row.status === 'revoked' || row.revokedAt) {
      return { status: 'revoked', source: row.source, capturedAt: row.capturedAt ?? null };
    }
    if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) {
      return { status: 'expired', source: row.source, capturedAt: row.capturedAt ?? null };
    }
    return { status: 'granted', source: row.source, capturedAt: row.capturedAt ?? null };
  };

  const mem = inMemoryContactConsents.find(
    (row) =>
      row.phoneE164 === phoneE164 &&
      row.channel === cleanChannel &&
      (organizationId == null ||
        Number(row.organizationId ?? 1) === Number(organizationId))
  );
  if (mem) return evaluate(mem);

  if (isDbConfigured && db) {
    try {
      const rows: any = await db.execute(sql`
        SELECT status, source, captured_at, expires_at, revoked_at
        FROM contact_consents
        WHERE phone_e164 = ${phoneE164}
          AND channel = ${cleanChannel}
          AND (${organizationId ?? null}::integer IS NULL
               OR COALESCE(organization_id, 1) = ${organizationId ?? null})
        ORDER BY (organization_id IS NOT NULL) DESC, captured_at DESC
        LIMIT 1
      `);
      const row = rows?.rows?.[0];
      if (row) {
        return evaluate({
          status: row.status,
          source: row.source,
          capturedAt: row.captured_at ? new Date(row.captured_at) : null,
          expiresAt: row.expires_at ? new Date(row.expires_at) : null,
          revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
        });
      }
    } catch (err: any) {
      console.warn('[Contact Consents] DB check warning:', err?.message);
    }
  }
  return { status: 'unknown' };
}

/**
 * Consent evidence carried on the lead record itself (import fields).
 * Accepts explicit granted values only; anything else is unknown.
 */
export function leadRecordConsentEvidence(lead: any): ConsentStatusResult | null {
  const raw = lead?.rawPayload || {};
  const candidates = [
    raw.consent_status,
    raw.sms_consent,
    raw.consent,
    lead?.consent_status,
    lead?.sms_consent,
  ];
  for (const value of candidates) {
    if (value === true) return { status: 'granted', source: 'lead_record' };
    const text = String(value || '').trim().toLowerCase();
    if (['granted', 'consent_granted', 'yes', 'true', 'opted_in', 'opt-in'].includes(text)) {
      return {
        status: 'granted',
        source: String(raw.consent_source || raw.sms_consent_source || 'lead_record'),
        capturedAt: raw.consent_date ? new Date(raw.consent_date) : null,
      };
    }
    if (['revoked', 'opted_out', 'opt-out', 'no', 'false'].includes(text)) {
      return { status: 'revoked', source: 'lead_record' };
    }
  }
  return null;
}


export async function hasPriorInboundSms(
  phone: string,
  organizationId?: number | null
): Promise<boolean> {
  const phoneE164 = normalizePhoneToE164(phone);
  const last10 = getPhoneLast10(phoneE164 || phone);
  if (!last10) return false;
  const matches = (m: any) =>
    String(m?.direction || '').toLowerCase() === 'inbound' &&
    getPhoneLast10(m?.phone) === last10;
  for (const memLead of inMemoryLeads) {
    if (!memLead || memLead.deletedAt) continue;
    if (
      organizationId != null &&
      Number(memLead.organizationId ?? 1) !== Number(organizationId)
    ) {
      continue;
    }
    if ((memLead.sms || []).some(matches)) return true;
  }
  if ((organizationId == null || Number(organizationId) === 1) && inMemoryOrphanSms.some(matches)) return true;
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        SELECT 1 AS hit FROM sms_messages
        WHERE LOWER(direction) = 'inbound'
          AND (${organizationId ?? null}::integer IS NULL
               OR COALESCE(organization_id, 1) = ${organizationId ?? null})
          AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
        LIMIT 1
      `);
      if (res?.rows?.[0]) return true;
    } catch (err: any) {
      console.warn('[Consent Gate] prior inbound check warning:', err?.message);
    }
  }
  return false;
}

export interface OutboundGateResult {
  allowed: boolean;
  code?: string;
  reason?: string;
  consentStatus: ConsentStatusResult['status'] | 'exempt_prior_inbound';
  consentSource?: string;
}

/**
 * Server compliance gate for outbound marketing SMS / AI calls.
 * Suppression wins first, then consent registry / lead-record evidence,
 * then prior-inbound-conversation exemption. Unknown consent fails closed.
 */
export async function checkOutboundConsentGate(params: {
  phone: string;
  organizationId?: number | null;
  channel?: string;
  lead?: any;
  hasPriorInbound?: boolean;
}): Promise<OutboundGateResult> {
  const channel = params.channel || 'sms';
  const optOut = await isPhoneInSmsOptOuts(params.phone, params.organizationId);
  if (optOut.optedOut || params.lead?.doNotContact) {
    return {
      allowed: false,
      code: 'OPTED_OUT',
      reason: 'Recipient has opted out.',
      consentStatus: 'revoked',
      consentSource: optOut.source,
    };
  }

  const registry = await getContactConsentStatus(params.phone, params.organizationId, channel);
  if (registry.status === 'granted') {
    return { allowed: true, consentStatus: 'granted', consentSource: registry.source };
  }
  if (registry.status === 'revoked' || registry.status === 'expired') {
    return {
      allowed: false,
      code: registry.status === 'revoked' ? 'CONSENT_REVOKED' : 'CONSENT_EXPIRED',
      reason: `Consent ${registry.status} for this recipient.`,
      consentStatus: registry.status,
      consentSource: registry.source,
    };
  }

  const leadEvidence = leadRecordConsentEvidence(params.lead);
  if (leadEvidence?.status === 'granted') {
    return { allowed: true, consentStatus: 'granted', consentSource: leadEvidence.source };
  }
  if (leadEvidence?.status === 'revoked') {
    return {
      allowed: false,
      code: 'CONSENT_REVOKED',
      reason: 'Consent revoked on lead record.',
      consentStatus: 'revoked',
      consentSource: leadEvidence.source,
    };
  }

  const priorInbound =
    params.hasPriorInbound ?? (await hasPriorInboundSms(params.phone, params.organizationId));
  if (priorInbound) {
    return {
      allowed: true,
      consentStatus: 'exempt_prior_inbound',
      consentSource: 'prior_inbound_conversation',
    };
  }

  return {
    allowed: false,
    code: 'CONSENT_REQUIRED',
    reason:
      'No consent record for this recipient. Record consent source/date before marketing outreach.',
    consentStatus: 'unknown',
  };
}

export interface ReserveSmsSendAttemptResult {
  duplicate: boolean;
  attempt: {
    id: number;
    idempotencyKey: string | null;
    batchId: string | null;
    leadId: number | null;
    organizationId: number | null;
    phone: string;
    phoneE164: string | null;
    fromNumber: string | null;
    status: 'RESERVED' | 'SENT' | 'FAILED' | 'UNKNOWN';
    httpStatus: number | null;
    errorCode: string | null;
    errorMessage: string | null;
    externalMessageId: string | null;
    createdAt: Date;
    updatedAt: Date;
  };
}

export async function reserveDbSmsSendAttempt(params: {
  idempotencyKey: string;
  batchId?: string | null;
  leadId?: number | null;
  organizationId?: number | null;
  phone: string;
  phoneE164: string;
  fromNumber: string;
}): Promise<ReserveSmsSendAttemptResult> {
  await ensureSmsSendAttemptsTable();

  const cleanKey = String(params.idempotencyKey).trim().slice(0, 200);
  const cleanBatchId = params.batchId ? String(params.batchId).trim().slice(0, 120) : null;
  const orgId = params.organizationId != null ? Number(params.organizationId) : NaN;
  if (!Number.isInteger(orgId) || orgId <= 0) {
    throw new Error('organizationId is required to reserve an SMS send attempt');
  }
  const resolvedLeadDbId =
    params.leadId !== undefined && params.leadId !== null && Number.isFinite(Number(params.leadId))
      ? Number(params.leadId)
      : null;
  const now = new Date();

  if (isDbConfigured && db) {
    const insertedRes: any = await db.execute(sql`
      INSERT INTO sms_send_attempts (
        idempotency_key,
        batch_id,
        lead_id,
        organization_id,
        phone,
        phone_e164,
        from_number,
        status,
        created_at,
        updated_at
      )
      VALUES (
        ${cleanKey},
        ${cleanBatchId},
        ${resolvedLeadDbId},
        ${orgId},
        ${params.phone},
        ${params.phoneE164},
        ${params.fromNumber},
        'RESERVED',
        ${now},
        ${now}
      )
      ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
      RETURNING *
    `);

    const row = insertedRes?.rows?.[0];
    if (row) {
      const normalized = {
        id: Number(row.id),
        idempotencyKey: row.idempotency_key ?? cleanKey,
        batchId: row.batch_id ?? cleanBatchId,
        leadId: row.lead_id ?? resolvedLeadDbId,
        organizationId: row.organization_id ?? orgId,
        phone: row.phone ?? params.phone,
        phoneE164: row.phone_e164 ?? params.phoneE164,
        fromNumber: row.from_number ?? params.fromNumber,
        status: (String(row.status || 'RESERVED').toUpperCase() as any),
        httpStatus: row.http_status ?? null,
        errorCode: row.error_code ?? null,
        errorMessage: row.error_message ?? null,
        externalMessageId: row.external_message_id ?? null,
        createdAt: row.created_at ? new Date(row.created_at) : now,
        updatedAt: row.updated_at ? new Date(row.updated_at) : now,
      };
      inMemorySmsSendAttempts.unshift(normalized);
      return { duplicate: false, attempt: normalized };
    }

    const existingRows = await db
      .select()
      .from(schema.smsSendAttempts)
      .where(eq(schema.smsSendAttempts.idempotencyKey, cleanKey))
      .limit(1);
    if (existingRows[0]) {
      const existing = existingRows[0];
      return {
        duplicate: true,
        attempt: {
          id: existing.id,
          idempotencyKey: existing.idempotencyKey ?? cleanKey,
          batchId: existing.batchId ?? null,
          leadId: existing.leadId ?? null,
          organizationId: existing.organizationId ?? orgId,
          phone: existing.phone,
          phoneE164: existing.phoneE164 ?? null,
          fromNumber: existing.fromNumber ?? null,
          status: (String(existing.status || 'FAILED').toUpperCase() as any),
          httpStatus: existing.httpStatus ?? null,
          errorCode: existing.errorCode ?? null,
          errorMessage: existing.errorMessage ?? null,
          externalMessageId: existing.externalMessageId ?? null,
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
        },
      };
    }
  }

  const existingMem = inMemorySmsSendAttempts.find((a) => a.idempotencyKey === cleanKey);
  if (existingMem) {
    return { duplicate: true, attempt: existingMem };
  }

  const memAttempt = {
    id: repoState.nextInMemorySmsAttemptId++,
    idempotencyKey: cleanKey,
    batchId: cleanBatchId,
    leadId: resolvedLeadDbId,
    organizationId: orgId,
    phone: params.phone,
    phoneE164: params.phoneE164,
    fromNumber: params.fromNumber,
    status: 'RESERVED' as const,
    httpStatus: null,
    errorCode: null,
    errorMessage: null,
    externalMessageId: null,
    createdAt: now,
    updatedAt: now,
  };
  inMemorySmsSendAttempts.unshift(memAttempt);
  return { duplicate: false, attempt: memAttempt };
}

export async function finalizeDbSmsSendAttempt(
  attemptId: number,
  update: {
    status: 'SENT' | 'FAILED' | 'UNKNOWN';
    httpStatus?: number | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    externalMessageId?: string | null;
    leadId?: number | null;
  }
) {
  await ensureSmsSendAttemptsTable();
  const now = new Date();
  const cleanHttpStatus =
    update.httpStatus !== undefined && update.httpStatus !== null && Number.isFinite(Number(update.httpStatus))
      ? Number(update.httpStatus)
      : null;
  const cleanErrorCode =
    update.errorCode !== undefined && update.errorCode !== null && String(update.errorCode).trim() !== ''
      ? String(update.errorCode).trim().slice(0, 64)
      : null;
  const cleanErrorMsg =
    update.errorMessage !== undefined && update.errorMessage !== null && String(update.errorMessage).trim() !== ''
      ? String(update.errorMessage).trim().slice(0, 1000)
      : null;
  const cleanExtId =
    update.externalMessageId !== undefined && update.externalMessageId !== null && String(update.externalMessageId).trim() !== ''
      ? String(update.externalMessageId).trim().slice(0, 200)
      : null;

  const mem = inMemorySmsSendAttempts.find((a) => a.id === attemptId);
  if (mem) {
    mem.status = update.status;
    mem.httpStatus = cleanHttpStatus;
    mem.errorCode = cleanErrorCode;
    mem.errorMessage = cleanErrorMsg;
    mem.externalMessageId = cleanExtId;
    mem.updatedAt = now;
    if (update.leadId !== undefined && update.leadId !== null) {
      mem.leadId = update.leadId;
    }
  }

  if (isDbConfigured && db) {
    try {
      await db
        .update(schema.smsSendAttempts)
        .set({
          status: update.status,
          httpStatus: cleanHttpStatus,
          errorCode: cleanErrorCode,
          errorMessage: cleanErrorMsg,
          externalMessageId: cleanExtId,
          updatedAt: now,
          ...(update.leadId !== undefined ? { leadId: update.leadId } : {}),
        })
        .where(eq(schema.smsSendAttempts.id, attemptId));
    } catch (err: any) {
      console.warn('[SMS Send Attempts] DB finalize warning:', formatSmsPersistErrorForLog(err));
    }
  }

  return mem || null;
}

export async function getDbSmsSendAttemptById(attemptId: number) {
  await ensureSmsSendAttemptsTable();
  if (isDbConfigured && db) {
    try {
      const rows = await db
        .select()
        .from(schema.smsSendAttempts)
        .where(eq(schema.smsSendAttempts.id, attemptId))
        .limit(1);
      if (rows[0]) {
        return rows[0];
      }
    } catch {}
  }
  return inMemorySmsSendAttempts.find((a) => a.id === attemptId) || null;
}

export async function checkOutboundRecipientGuard(params: {
  phoneE164: string;
  smsType?: string | null;
  allowResend?: boolean;
  excludeAttemptId?: number;
}): Promise<{ allowed: boolean; httpStatus?: 409; code?: string; reason?: string }> {
  await ensureSmsSendAttemptsTable();
  const phoneE164 = normalizePhoneToE164(params.phoneE164);
  const last10 = getPhoneLast10(phoneE164 || params.phoneE164);
  const isConfirmContact =
    String(params.smsType || '').trim().toLowerCase() === 'confirm contact';
  const allowResend = Boolean(params.allowResend);
  const tenMinutesAgoMs = Date.now() - 10 * 60 * 1000;
  const activeReserveCutoffMs = Date.now() - 30 * 1000;

  // Check if another active reservation is currently in-flight for the same E.164 recipient
  const memInFlight = inMemorySmsSendAttempts.find(
    (a) =>
      a.id !== params.excludeAttemptId &&
      a.status === 'RESERVED' &&
      (a.phoneE164 === phoneE164 || (last10 && getPhoneLast10(a.phone) === last10)) &&
      a.createdAt.getTime() >= activeReserveCutoffMs
  );
  if (memInFlight) {
    return {
      allowed: false,
      httpStatus: 409,
      code: isConfirmContact ? 'ALREADY_CONTACTED' : 'RECENT_SEND_BLOCKED',
      reason: 'An outbound SMS to this recipient is already in progress.',
    };
  }

  // MCA-019: a recent UNKNOWN outcome blocks any resend (even with a new
  // idempotency key / allowResend) until provider reconciliation resolves it.
  const unknownCutoffMs = Date.now() - 24 * 60 * 60 * 1000;
  const memUnknown = inMemorySmsSendAttempts.find(
    (a) =>
      a.id !== params.excludeAttemptId &&
      a.status === 'UNKNOWN' &&
      (a.phoneE164 === phoneE164 || (last10 && getPhoneLast10(a.phone) === last10)) &&
      a.createdAt.getTime() >= unknownCutoffMs
  );
  if (memUnknown) {
    return {
      allowed: false,
      httpStatus: 409,
      code: 'UNKNOWN_OUTCOME_PENDING',
      reason: 'A previous SMS to this recipient has an unconfirmed outcome; reconcile before resending.',
    };
  }

  if (isDbConfigured && db && (phoneE164 || last10)) {
    try {
      const activeReserveRes: any = await db.execute(sql`
        SELECT id
        FROM sms_send_attempts
        WHERE status = 'RESERVED'
          AND id <> ${params.excludeAttemptId ?? -1}
          AND created_at >= ${new Date(activeReserveCutoffMs)}
          AND (
            (${phoneE164}::text IS NOT NULL AND phone_e164 = ${phoneE164})
            OR (
              ${last10 || ''} <> ''
              AND length(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')) >= 10
              AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
            )
          )
        LIMIT 1
      `);
      if (activeReserveRes?.rows?.[0]) {
        return {
          allowed: false,
          httpStatus: 409,
          code: isConfirmContact ? 'ALREADY_CONTACTED' : 'RECENT_SEND_BLOCKED',
          reason: 'An outbound SMS to this recipient is already in progress.',
        };
      }

      const unknownRes: any = await db.execute(sql`
        SELECT id FROM sms_send_attempts
        WHERE status = 'UNKNOWN'
          AND id <> ${params.excludeAttemptId ?? -1}
          AND created_at >= ${new Date(Date.now() - 24 * 60 * 60 * 1000)}
          AND (
            (${phoneE164}::text IS NOT NULL AND phone_e164 = ${phoneE164})
            OR (${last10 || ''} <> ''
              AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10})
          )
        LIMIT 1`);
      if (unknownRes?.rows?.[0]) {
        return {
          allowed: false,
          httpStatus: 409,
          code: 'UNKNOWN_OUTCOME_PENDING',
          reason: 'A previous SMS to this recipient has an unconfirmed outcome; reconcile before resending.',
        };
      }

      const dbRes: any = await db.execute(sql`
        SELECT id, COALESCE(sent_at, created_at) AS msg_ts
        FROM sms_messages
        WHERE LOWER(COALESCE(direction, 'outbound')) IN ('outbound', '')
          AND UPPER(COALESCE(status, 'SENT')) NOT IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
          AND (
            (${phoneE164}::text IS NOT NULL AND phone = ${phoneE164})
            OR (
              ${last10 || ''} <> ''
              AND length(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')) >= 10
              AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
            )
          )
          ${isConfirmContact ? sql`` : sql`AND COALESCE(sent_at, created_at) >= ${new Date(tenMinutesAgoMs)}`}
        LIMIT 1
      `);

      if (dbRes?.rows?.[0]) {
        if (isConfirmContact) {
          return {
            allowed: false,
            httpStatus: 409,
            code: 'ALREADY_CONTACTED',
            reason: 'Recipient already has a non-failed Confirm Contact / outbound SMS on record.',
          };
        }
        if (!allowResend) {
          return {
            allowed: false,
            httpStatus: 409,
            code: 'RECENT_SEND_BLOCKED',
            reason: 'Recipient was already texted within the last 10 minutes. Enable allowResend to override.',
          };
        }
      }
    } catch (err: any) {
      console.warn('[Recipient Guard] DB check warning:', err?.message);
    }
  }

  // In-memory parity
  const checkMemMsg = (m: any): boolean => {
    if (!m) return false;
    const dir = String(m.direction || 'outbound').trim().toLowerCase();
    if (dir === 'inbound') return false;
    if (isFailedSmsStatus(m.status)) return false;
    const mE164 = normalizePhoneToE164(m.phone);
    const mLast10 = getPhoneLast10(m.phone);
    const phoneMatch = (phoneE164 && mE164 === phoneE164) || (last10 && mLast10 === last10);
    if (!phoneMatch) return false;
    if (isConfirmContact) return true;
    const ts = parseDateSafe(m.sentAt || m.createdAt)?.getTime() || 0;
    return ts >= tenMinutesAgoMs;
  };

  for (const memLead of inMemoryLeads) {
    if (!memLead || memLead.deletedAt) continue;
    if ((memLead.sms || []).some(checkMemMsg)) {
      if (isConfirmContact) {
        return {
          allowed: false,
          httpStatus: 409,
          code: 'ALREADY_CONTACTED',
          reason: 'Recipient already has a non-failed Confirm Contact / outbound SMS on record.',
        };
      }
      if (!allowResend) {
        return {
          allowed: false,
          httpStatus: 409,
          code: 'RECENT_SEND_BLOCKED',
          reason: 'Recipient was already texted within the last 10 minutes. Enable allowResend to override.',
        };
      }
    }
  }

  if (inMemoryOrphanSms.some(checkMemMsg)) {
    if (isConfirmContact) {
      return {
        allowed: false,
        httpStatus: 409,
        code: 'ALREADY_CONTACTED',
        reason: 'Recipient already has a non-failed Confirm Contact / outbound SMS on record.',
      };
    }
    if (!allowResend) {
      return {
        allowed: false,
        httpStatus: 409,
        code: 'RECENT_SEND_BLOCKED',
        reason: 'Recipient was already texted within the last 10 minutes. Enable allowResend to override.',
      };
    }
  }

  return { allowed: true };
}

export async function recordDbSmsSendAttempt(params: {
  idempotencyKey?: string | null;
  batchId?: string | null;
  leadId?: string | number | null;
  organizationId?: number | null;
  phone: string;
  fromNumber?: string | null;
  status?: 'RESERVED' | 'SENT' | 'FAILED' | 'UNKNOWN';
  httpStatus?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  externalMessageId?: string | null;
  createdAt?: Date | string;
  markFailSms?: boolean;
}) {
  await ensureSmsSendAttemptsTable();

  let lead =
    params.leadId !== undefined && params.leadId !== null && String(params.leadId).trim() !== ''
      ? await getDbLeadById(params.leadId)
      : null;
  if (lead && lead.deletedAt) lead = null;
  if (!lead && params.phone) {
    lead = await findLeadByPhone(String(params.phone), params.organizationId ?? undefined);
  }

  const resolvedLeadDbId = lead ? lead.id : isSafePgInt(params.leadId) ? Number(params.leadId) : null;
  const now = parseDateSafe(params.createdAt) || new Date();
  const cleanIdempotencyKey = params.idempotencyKey ? String(params.idempotencyKey).trim().slice(0, 200) : null;
  const cleanBatchId = params.batchId ? String(params.batchId).trim().slice(0, 120) : null;
  const cleanPhone = String(params.phone || (lead ? lead.phone : '') || '').trim();
  const cleanPhoneE164 = normalizePhoneToE164(cleanPhone);
  const cleanFrom = params.fromNumber ? String(params.fromNumber).trim().slice(0, 40) : null;
  const cleanStatus: 'RESERVED' | 'SENT' | 'FAILED' | 'UNKNOWN' = params.status || 'FAILED';
  const cleanHttpStatus =
    params.httpStatus !== undefined && params.httpStatus !== null && Number.isFinite(Number(params.httpStatus))
      ? Number(params.httpStatus)
      : null;
  const cleanErrorCode =
    params.errorCode !== undefined && params.errorCode !== null && String(params.errorCode).trim() !== ''
      ? String(params.errorCode).trim().slice(0, 64)
      : null;
  const cleanErrorMsg = params.errorMessage
    ? String(params.errorMessage).trim().slice(0, 1000)
    : cleanStatus === 'FAILED'
    ? 'SMS send failed'
    : null;
  const cleanExternalMessageId = params.externalMessageId
    ? String(params.externalMessageId).trim().slice(0, 200)
    : null;
  const orgId = Number(params.organizationId ?? lead?.organizationId ?? 1);

  const attemptRecord: any = {
    id: repoState.nextInMemorySmsAttemptId++,
    idempotencyKey: cleanIdempotencyKey,
    batchId: cleanBatchId,
    leadId: resolvedLeadDbId,
    organizationId: orgId,
    phone: cleanPhone,
    phoneE164: cleanPhoneE164,
    fromNumber: cleanFrom,
    status: cleanStatus,
    httpStatus: cleanHttpStatus,
    errorCode: cleanErrorCode,
    errorMessage: cleanErrorMsg,
    externalMessageId: cleanExternalMessageId,
    createdAt: now,
    updatedAt: now,
    isSendAttempt: true,
  };

  if (isDbConfigured && db) {
    try {
      const [inserted] = await db
        .insert(schema.smsSendAttempts)
        .values({
          idempotencyKey: cleanIdempotencyKey,
          batchId: cleanBatchId,
          leadId: resolvedLeadDbId,
          organizationId: orgId,
          phone: cleanPhone,
          phoneE164: cleanPhoneE164,
          fromNumber: cleanFrom,
          status: cleanStatus,
          httpStatus: cleanHttpStatus,
          errorCode: cleanErrorCode,
          errorMessage: cleanErrorMsg,
          externalMessageId: cleanExternalMessageId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (inserted) {
        Object.assign(attemptRecord, inserted, { status: cleanStatus, isSendAttempt: true });
      }
    } catch (err: any) {
      console.warn('[SMS Send Attempts] DB insert warning:', formatSmsPersistErrorForLog(err));
    }
  }

  inMemorySmsSendAttempts.unshift(attemptRecord);

  if (cleanStatus === 'FAILED' || cleanStatus === 'UNKNOWN') {
    const activityTitle =
      cleanStatus === 'UNKNOWN'
        ? `SMS Send Indeterminate (${cleanPhone || 'Unknown'})`
        : `SMS Failed to ${cleanPhone || 'Unknown'}`;
    const activityDesc = (cleanErrorMsg || 'SMS send did not complete').slice(0, 160);
    const activityMeta = {
      attemptId: attemptRecord.id,
      batchId: cleanBatchId,
      publicLeadId: lead?.leadId,
      phone: cleanPhone,
      status: cleanStatus,
      httpStatus: cleanHttpStatus,
      errorCode: cleanErrorCode,
      direction: 'OUTBOUND',
      method: 'SMS',
    };

    inMemoryActivities.unshift({
      id: inMemoryActivities.length + 1,
      organizationId: orgId,
      leadId: resolvedLeadDbId,
      activityType: 'sms_failed',
      title: activityTitle,
      description: activityDesc,
      metadata: activityMeta,
      createdAt: now,
    });

    if (isDbConfigured && db) {
      try {
        await db.execute(sql`
          INSERT INTO activities (organization_id, lead_id, activity_type, title, description, metadata, created_at)
          VALUES (
            ${orgId},
            ${resolvedLeadDbId},
            'sms_failed',
            ${activityTitle},
            ${activityDesc},
            ${JSON.stringify(activityMeta)}::jsonb,
            ${now}
          )
        `);
      } catch (actErr: any) {
        console.warn('[SMS Send Attempts] activity insert warning:', actErr?.message);
      }
    }

    if (params.markFailSms !== false && cleanStatus === 'FAILED' && resolvedLeadDbId !== null) {
      await markDbLeadFailSms(resolvedLeadDbId, {
        reason: cleanErrorMsg || 'Automatic: outbound SMS failed to send',
        externalMessageId: cleanExternalMessageId || undefined,
        timestamp: now,
      }).catch((err: any) => {
        console.warn('[SMS Send Attempts] markDbLeadFailSms warning:', err?.message);
      });
    }
  }

  return attemptRecord;
}

export async function getDbSmsSendAttempts(options?: {
  user?: { id: number; role: string; organizationId?: number | null };
  batchId?: string;
  leadIdentifier?: string | number;
  phone?: string;
  limit?: number;
}) {
  await ensureSmsSendAttemptsTable();
  const limit = Math.min(Math.max(Number(options?.limit || 200), 1), 1000);
  const user = options?.user;
  const userOrgId = user?.organizationId != null ? Number(user.organizationId) : undefined;
  const phoneLast10 = getPhoneLast10(options?.phone);

  let targetLead: any = null;
  if (options?.leadIdentifier !== undefined && options.leadIdentifier !== '' && !isUnlinkedLeadRef(options.leadIdentifier)) {
    targetLead = await getDbLeadById(options.leadIdentifier);
    if (!targetLead || targetLead.deletedAt) return [];
    if (user && !canUserAccessLead(user, targetLead)) return [];
  }

  const effectiveLast10 = phoneLast10 || (targetLead ? getPhoneLast10(targetLead.phoneE164 || targetLead.phone) : '');

  if (isDbConfigured && db) {
    try {
      const conditions: any[] = [
        sql`UPPER(COALESCE(${schema.smsSendAttempts.status}, 'FAILED')) IN ('FAILED', 'UNKNOWN')`,
      ];
      if (options?.batchId) {
        conditions.push(eq(schema.smsSendAttempts.batchId, options.batchId));
      }
      if (targetLead && effectiveLast10) {
        conditions.push(
          or(
            eq(schema.smsSendAttempts.leadId, targetLead.id),
            sql`(length(regexp_replace(coalesce(${schema.smsSendAttempts.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsSendAttempts.phone}, ''), '[^0-9]', '', 'g'), 10) = ${effectiveLast10})`
          )
        );
      } else if (targetLead) {
        conditions.push(eq(schema.smsSendAttempts.leadId, targetLead.id));
      } else if (effectiveLast10) {
        conditions.push(
          sql`(length(regexp_replace(coalesce(${schema.smsSendAttempts.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsSendAttempts.phone}, ''), '[^0-9]', '', 'g'), 10) = ${effectiveLast10})`
        );
      }
      if (userOrgId !== undefined) {
        conditions.push(sql`COALESCE(${schema.smsSendAttempts.organizationId}, 1) = ${userOrgId}`);
      }

      const rows = await db
        .select({
          id: schema.smsSendAttempts.id,
          idempotencyKey: schema.smsSendAttempts.idempotencyKey,
          batchId: schema.smsSendAttempts.batchId,
          leadId: schema.smsSendAttempts.leadId,
          phone: schema.smsSendAttempts.phone,
          phoneE164: schema.smsSendAttempts.phoneE164,
          fromNumber: schema.smsSendAttempts.fromNumber,
          status: schema.smsSendAttempts.status,
          httpStatus: schema.smsSendAttempts.httpStatus,
          errorCode: schema.smsSendAttempts.errorCode,
          errorMessage: schema.smsSendAttempts.errorMessage,
          externalMessageId: schema.smsSendAttempts.externalMessageId,
          createdAt: schema.smsSendAttempts.createdAt,
        })
        .from(schema.smsSendAttempts)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(schema.smsSendAttempts.createdAt), desc(schema.smsSendAttempts.id))
        .limit(limit);
      return rows;
    } catch (err: any) {
      console.warn('[SMS Send Attempts] DB query warning:', err?.message);
    }
  }

  return inMemorySmsSendAttempts
    .filter((a) => {
      if (a.status !== 'FAILED' && a.status !== 'UNKNOWN') return false;
      if (options?.batchId && a.batchId !== options.batchId) return false;
      if (targetLead) {
        const matchLead = a.leadId === targetLead.id;
        const matchPhone = effectiveLast10 && getPhoneLast10(a.phone) === effectiveLast10;
        if (!matchLead && !matchPhone) return false;
      } else if (effectiveLast10 && getPhoneLast10(a.phone) !== effectiveLast10) {
        return false;
      }
      if (userOrgId !== undefined && Number(a.organizationId ?? 1) !== userOrgId) return false;
      return true;
    })
    .slice(0, limit);
}

export async function addDbLeadSms(leadId: string | number | null | undefined, smsData: any) {
  const normalizedStatus = String(smsData?.status || 'SENT').trim().toUpperCase();
  const isFailed = isFailedSmsStatus(normalizedStatus);

  // Failures are not messages: record failed send attempts in sms_send_attempts instead of sms_messages
  if (isFailed) {
    return await recordDbSmsSendAttempt({
      idempotencyKey: smsData?.idempotencyKey || null,
      batchId: smsData?.batchId || null,
      leadId,
      organizationId: smsData?.organizationId ?? smsData?.user?.organizationId ?? null,
      phone: String(smsData?.phone || ''),
      fromNumber: smsData?.fromNumber || null,
      status: normalizedStatus === 'TIMEOUT' ? 'UNKNOWN' : 'FAILED',
      httpStatus: smsData?.httpStatus ?? null,
      errorCode: smsData?.errorCode ?? null,
      errorMessage:
        smsData?.failureReason ||
        smsData?.error ||
        smsData?.message ||
        'Automatic: outbound SMS failed to send',
      externalMessageId:
        smsData?.external_message_id || smsData?.externalMessageId || undefined,
      createdAt: smsData?.sentAt || smsData?.sent_at || smsData?.createdAt,
      markFailSms: normalizedStatus !== 'TIMEOUT',
    });
  }

  const explicitExternalMsgId = String(
    smsData?.external_message_id || smsData?.externalMessageId || ''
  ).trim();
  if (explicitExternalMsgId) {
    const existingPromise = inFlightSmsByExternalId.get(explicitExternalMsgId);
    if (existingPromise) {
      return await existingPromise;
    }
  }

  const run = async () => {
    await ensureSmsReadStatesInitialized();

    let lead = leadId !== undefined && leadId !== null && String(leadId).trim() !== ''
      ? await getDbLeadById(leadId)
      : null;
    if (lead && lead.deletedAt) lead = null;
    if (!lead && smsData?.phone) {
      lead = await findLeadByPhone(String(smsData.phone), smsData?.organizationId);
    }

    const externalMsgId =
      explicitExternalMsgId ||
      `sms-${Date.now()}-${nextInMemorySmsId}`;

    const resolvedLeadDbId = lead ? lead.id : (isSafePgInt(leadId) ? Number(leadId) : null);
    const now = parseDateSafe(smsData?.sentAt || smsData?.sent_at || smsData?.createdAt) || new Date();
    const direction = smsData.direction || 'Outbound';
    const normalizedDirection = String(direction).toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
    const trimmedMessage = String(smsData.message || '').trim();
    const normalizedMedia = normalizeSmsMediaList(
      smsData.mediaUrls ?? smsData.media_urls ?? smsData.media
    );
    const mediaUrlsValue = normalizedMedia.length > 0 ? normalizedMedia : null;

    if (isDbConfigured && db) {
      try {
        if (explicitExternalMsgId) {
          const existing = await db
            .select()
            .from(schema.smsMessages)
            .where(eq(schema.smsMessages.externalMessageId, explicitExternalMsgId))
            .limit(1);
          if (existing[0]) {
            if (
              resolvedLeadDbId !== null &&
              existing[0].direction?.toLowerCase() !== 'inbound'
            ) {
              if (isFailedSmsStatus(existing[0].status)) {
                await markDbLeadFailSms(resolvedLeadDbId, {
                  reason: smsData.failureReason || smsData.error || 'Automatic: outbound SMS failed to send',
                  externalMessageId: existing[0].externalMessageId || externalMsgId,
                  timestamp: existing[0].sentAt || existing[0].createdAt || now,
                }).catch(() => {});
              } else {
                await markDbLeadContacted(resolvedLeadDbId, {
                  channel: 'SMS',
                  timestamp: existing[0].sentAt || existing[0].createdAt || now,
                }).catch(() => {});
              }
            }
            return existing[0];
          }
        }

        const dedupLast10 = getPhoneLast10(smsData?.phone || (lead ? lead.phone : ''));
        if (trimmedMessage && (resolvedLeadDbId !== null || dedupLast10)) {
          const windowStart = new Date(now.getTime() - 120_000);
          const windowEnd = new Date(now.getTime() + 120_000);
          const scopeCond =
            resolvedLeadDbId !== null
              ? eq(schema.smsMessages.leadId, resolvedLeadDbId)
              : and(
                  sql`${schema.smsMessages.leadId} IS NULL`,
                  sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${dedupLast10})`
                );
          const dupCandidates = await db
            .select()
            .from(schema.smsMessages)
            .where(
              and(
                scopeCond,
                sql`LOWER(COALESCE(${schema.smsMessages.direction}, 'outbound')) = ${normalizedDirection}`,
                sql`COALESCE(${schema.smsMessages.sentAt}, ${schema.smsMessages.createdAt}) BETWEEN ${windowStart} AND ${windowEnd}`
              )
            )
            .limit(20);
          const dupMatch = dupCandidates.find(
            (c: any) =>
              normalizeSmsTextForDedupe(c.message) ===
              normalizeSmsTextForDedupe(trimmedMessage)
          );
          if (dupMatch) {
            dupCandidates[0] = dupMatch;
            if (normalizedDirection === 'outbound' && resolvedLeadDbId !== null) {
              if (isFailedSmsStatus(dupCandidates[0].status)) {
                await markDbLeadFailSms(resolvedLeadDbId, {
                  reason: smsData.failureReason || smsData.error || 'Automatic: outbound SMS failed to send',
                  externalMessageId: dupCandidates[0].externalMessageId || externalMsgId,
                  timestamp: dupCandidates[0].sentAt || dupCandidates[0].createdAt || now,
                }).catch(() => {});
              } else {
                await markDbLeadContacted(resolvedLeadDbId, {
                  channel: 'SMS',
                  timestamp: dupCandidates[0].sentAt || dupCandidates[0].createdAt || now,
                }).catch(() => {});
              }
            }
            return dupCandidates[0];
          }
        }
      } catch (err: any) {
        console.warn('addDbLeadSms idempotency check warning:', formatSmsPersistErrorForLog(err));
      }
    }

    // In-memory idempotency check as well
    const memPool = lead?.sms || inMemoryOrphanSms;
    const memDup = memPool.find((m: any) => {
      if (externalMsgId && m.externalMessageId === externalMsgId) return true;
      const mDir = String(m.direction || 'outbound').toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
      const mTs = parseDateSafe(m.sentAt || m.createdAt)?.getTime() || 0;
      if (mDir !== normalizedDirection || Math.abs(mTs - now.getTime()) > 120_000) return false;
      if (trimmedMessage !== '') {
        return normalizeSmsTextForDedupe(m.message) === normalizeSmsTextForDedupe(trimmedMessage);
      }
      return (
        normalizedMedia.length > 0 &&
        JSON.stringify(normalizeSmsMediaList(m.mediaUrls)) === JSON.stringify(normalizedMedia)
      );
    });
    if (memDup) {
      return memDup;
    }

    const memId = repoState.nextInMemorySmsId++;
    const cleanErrorCode =
      smsData?.errorCode !== undefined && smsData?.errorCode !== null && String(smsData.errorCode).trim() !== ''
        ? String(smsData.errorCode).trim().slice(0, 64)
        : null;
    const smsMsg = {
      id: memId,
      organizationId:
        smsData?.organizationId != null
          ? Number(smsData.organizationId)
          : lead?.organizationId != null
            ? Number(lead.organizationId)
            : null,
      leadId: resolvedLeadDbId,
      phone: smsData.phone || (lead ? lead.phone : ''),
      message: smsData.message || '',
      mediaUrls: mediaUrlsValue,
      direction,
      status: normalizedStatus,
      errorCode: cleanErrorCode,
      provider: smsData.provider || 'Telnyx',
      externalMessageId: externalMsgId,
      sentAt: now,
      deliveredAt: normalizedStatus === 'DELIVERED' ? now : null,
      createdAt: now,
    };

    let persistedSms: any = smsMsg;
    let wasConflictExisting = false;

    if (isDbConfigured && db) {
      const dbLeadId =
        resolvedLeadDbId !== null && Number.isFinite(resolvedLeadDbId) ? resolvedLeadDbId : null;
      const runInsertTx = (withConflictClause: boolean) =>
        db.transaction(async (tx: any) => {
          const mediaJson = mediaUrlsValue ? JSON.stringify(mediaUrlsValue) : null;
          const conflictClause = withConflictClause
            ? sql`ON CONFLICT (external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING`
            : sql``;
          const insertRes: any = await tx.execute(sql`
          INSERT INTO sms_messages (
            organization_id, lead_id, phone, message, media_urls, direction, status, error_code, provider, external_message_id, sent_at, delivered_at, created_at
          )
          VALUES (
            ${smsMsg.organizationId},
            ${dbLeadId},
            ${smsMsg.phone},
            ${smsMsg.message},
            ${mediaJson}::jsonb,
            ${smsMsg.direction},
            ${smsMsg.status},
            ${smsMsg.errorCode},
            ${smsMsg.provider},
            ${smsMsg.externalMessageId},
            ${smsMsg.sentAt},
            ${smsMsg.deliveredAt},
            ${smsMsg.createdAt}
          )
          ${conflictClause}
          RETURNING *
        `);
          const insertedRow = insertRes?.rows?.[0];
          if (insertedRow) {
            return { inserted: true, row: insertedRow };
          }
          if (smsMsg.externalMessageId) {
            const existingRows = await tx
              .select()
              .from(schema.smsMessages)
              .where(eq(schema.smsMessages.externalMessageId, smsMsg.externalMessageId))
              .limit(1);
            if (existingRows[0]) {
              return { inserted: false, row: existingRows[0] };
            }
          }
          throw new Error('Failed to persist SMS to database');
        });
      // Shared conflict fallback (same as inbound): Drizzle wraps the
      // pg error, so 42P10 lives on err.cause.code — the previous
      // flat err.code check never fired live and a delivered manual
      // SMS 502'd on persistence (21 Dec 2026). Plain-insert retry,
      // duplicate external id fetches the existing row as persisted.
      const txResult: { inserted: boolean; row: any } =
        await insertSmsRowWithConflictFallback(runInsertTx, {
          fetchExisting: async () => {
            if (!smsMsg.externalMessageId) return null;
            const existingRows = await db
              .select()
              .from(schema.smsMessages)
              .where(eq(schema.smsMessages.externalMessageId, smsMsg.externalMessageId))
              .limit(1);
            return existingRows[0]
              ? { inserted: false, row: existingRows[0] }
              : null;
          },
          onConflictFallback: (details) =>
            console.warn(
              'addDbLeadSms: ON CONFLICT inference failed, retrying plain insert:',
              formatSmsPersistErrorForLog(details)
            ),
        });

      if (!txResult.inserted) {
        wasConflictExisting = true;
      }
      persistedSms = {
        ...txResult.row,
        leadId: txResult.row.leadId ?? txResult.row.lead_id ?? dbLeadId,
        externalMessageId:
          txResult.row.externalMessageId ?? txResult.row.external_message_id ?? smsMsg.externalMessageId,
        sentAt: txResult.row.sentAt ?? txResult.row.sent_at ?? now,
        deliveredAt: txResult.row.deliveredAt ?? txResult.row.delivered_at ?? smsMsg.deliveredAt,
        createdAt: txResult.row.createdAt ?? txResult.row.created_at ?? now,
        mediaUrls: txResult.row.mediaUrls ?? txResult.row.media_urls ?? mediaUrlsValue,
      };
    }

    if (wasConflictExisting) {
      return persistedSms;
    }

    if (lead) {
      if (!lead.sms) lead.sms = [];
      lead.sms.unshift(persistedSms);
    } else {
      inMemoryOrphanSms.unshift(persistedSms);
    }

    const hasMedia = normalizedMedia.length > 0;
    const activityType = isFailed
      ? 'sms_failed'
      : normalizedDirection === 'inbound'
      ? normalizedStatus.toUpperCase() === 'OPTED_OUT'
        ? 'contact_opted_out'
        : 'sms_received'
      : 'sms_sent';
    const activityTitle = isFailed
      ? `${hasMedia ? 'MMS' : 'SMS'} Failed to ${smsMsg.phone}`
      : normalizedDirection === 'inbound'
      ? normalizedStatus.toUpperCase() === 'OPTED_OUT'
        ? `Contact Opted Out via SMS (${smsMsg.phone})`
        : `Inbound ${hasMedia ? 'MMS' : 'SMS'} Received from ${smsMsg.phone}`
      : `${hasMedia ? 'MMS' : 'SMS'} Sent to ${smsMsg.phone}`;
    const activityDescription = formatMmsPreviewText(smsMsg.message, normalizedMedia).slice(0, 120);
    const activityMeta = {
      smsId: persistedSms.id,
      externalMessageId: persistedSms.externalMessageId,
      publicLeadId: lead?.leadId,
      phone: smsMsg.phone,
      status: smsMsg.status,
      direction: String(smsMsg.direction).toUpperCase(),
      method: hasMedia ? 'MMS' : 'SMS',
      ...(hasMedia ? { mediaCount: normalizedMedia.length, mediaUrls: normalizedMedia } : {}),
    };

    inMemoryActivities.unshift({
      id: inMemoryActivities.length + 1,
      organizationId: Number(lead?.organizationId ?? 1),
      leadId: resolvedLeadDbId,
      activityType,
      title: activityTitle,
      description: activityDescription,
      metadata: activityMeta,
      createdAt: now,
    });

    if (isDbConfigured && db) {
      try {
        const dbActivityLeadId =
          resolvedLeadDbId !== null && Number.isFinite(resolvedLeadDbId) ? resolvedLeadDbId : null;
        await db.execute(sql`
          INSERT INTO activities (organization_id, lead_id, activity_type, title, description, metadata, created_at)
          SELECT
            ${lead?.organizationId || null},
            ${dbActivityLeadId},
            ${activityType},
            ${activityTitle},
            ${activityDescription},
            ${JSON.stringify(activityMeta)}::jsonb,
            ${now}
          WHERE NOT EXISTS (
            SELECT 1 FROM activities a
            WHERE a.lead_id IS NOT DISTINCT FROM ${dbActivityLeadId}
              AND a.activity_type = ${activityType}
              AND (
                (a.metadata->>'smsId') = ${String(persistedSms.id)}
                OR (${String(persistedSms.externalMessageId || '')} <> '' AND (a.metadata->>'externalMessageId') = ${String(persistedSms.externalMessageId || '')})
              )
          )
        `);
      } catch (actErr: any) {
        console.warn('addDbLeadSms activity DB insert warning:', formatSmsPersistErrorForLog(actErr));
      }
    }

    const isOutboundNonFailed =
      String(smsMsg.direction).toLowerCase() === 'outbound' && !isFailed;
    const isOutboundFailed =
      String(smsMsg.direction).toLowerCase() === 'outbound' && isFailed;
    const targetLeadRef = lead ? lead.id : (!isUnlinkedLeadRef(leadId) ? leadId : null);

    if (isOutboundNonFailed && targetLeadRef !== undefined && targetLeadRef !== null && String(targetLeadRef).trim() !== '') {
      await markDbLeadContacted(targetLeadRef, {
        channel: 'SMS',
        timestamp: now,
      }).catch((err: any) => {
        console.warn('addDbLeadSms markDbLeadContacted warning:', formatSmsPersistErrorForLog(err));
      });
    } else if (isOutboundFailed && targetLeadRef !== undefined && targetLeadRef !== null && String(targetLeadRef).trim() !== '') {
      await markDbLeadFailSms(targetLeadRef, {
        reason: smsData.failureReason || smsData.error || 'Automatic: outbound SMS failed to send',
        externalMessageId: externalMsgId,
        timestamp: now,
      }).catch((err: any) => {
        console.warn('addDbLeadSms markDbLeadFailSms warning:', err?.message);
      });
    }

    if (smsData?.user && isOutboundNonFailed && (lead || smsMsg.phone)) {
      await markDbSmsMessagesAsRead({
        user: smsData.user,
        leadIdentifier: lead ? lead.id : resolveSmsSyntheticLeadId(null, smsMsg.phone),
        phone: smsMsg.phone,
      }).catch((err: any) => {
        console.warn('Failed to auto-clear unread SMS on outbound reply:', err?.message);
      });
    }

    await markSmsConversationNeedsAnalysis({
      leadId: resolvedLeadDbId,
      publicLeadId: lead?.leadId || null,
      phone: smsMsg.phone,
      businessName: lead?.businessName || null,
      contactName: lead?.contactName || null,
      messageId: typeof persistedSms?.id === 'number' ? persistedSms.id : null,
      direction: normalizedDirection === 'inbound' ? 'INBOUND' : 'OUTBOUND',
      content: smsMsg.message || formatMmsPreviewText('', normalizedMedia),
      status: smsMsg.status,
      messageAt: persistedSms?.sentAt || persistedSms?.createdAt || now,
      isOptOut: normalizedStatus.toUpperCase() === 'OPTED_OUT',
      organizationId: lead?.organizationId ?? smsData?.user?.organizationId ?? null,
    }).catch((err: any) => {
      console.warn('addDbLeadSms markSmsConversationNeedsAnalysis warning:', formatSmsPersistErrorForLog(err));
    });

    return persistedSms;
  };

  if (!explicitExternalMsgId) {
    return await run();
  }
  const promise = run();
  inFlightSmsByExternalId.set(explicitExternalMsgId, promise);
  try {
    return await promise;
  } finally {
    inFlightSmsByExternalId.delete(explicitExternalMsgId);
  }
}

export async function addDbLeadTask(leadId: string | number, taskData: any) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const lead = await getDbLeadById(leadId);
  const task = {
    id: Math.floor(Math.random() * 900000) + 100000,
    leadId: lead ? lead.id : Number(leadId),
    title: taskData.title || 'Follow up with contractor',
    taskType: taskData.task_type || taskData.taskType || 'Follow-Up',
    status: taskData.status || 'Pending',
    priority: taskData.priority || 'Medium',
    dueDate: taskData.due_date ? new Date(taskData.due_date) : new Date(Date.now() + 86400000 * 2),
    assignedTo: taskData.assigned_to || taskData.assignedTo || 'Sophia',
    createdAt: new Date(),
  };

  if (lead) {
    if (!lead.tasks) lead.tasks = [];
    lead.tasks.unshift(task);
  }

  if (isDbConfigured) {
    try {
      const [dbTask] = await db
        .insert(schema.tasks)
        .values({
          organizationId: Number(taskData.organizationId ?? lead?.organizationId ?? 1),
          leadId: task.leadId,
          title: task.title,
          taskType: task.taskType,
          status: task.status,
          priority: task.priority,
          dueDate: task.dueDate.toISOString(),
          assignedTo: task.assignedTo,
        })
        .returning();
      return dbTask;
    } catch (error: any) {
      console.warn('addDbLeadTask DB skipped (memory task created):', error?.message);
    }
  }

  return task;
}

export async function convertDbLeadToClient(leadId: string | number, clientData: {
  clientName?: string;
  contactPerson?: string;
  email?: string;
  phone?: string;
  website?: string;
  contractStartDate?: Date;
  contractEndDate?: Date;
  actualMrr?: number;
  billingFrequency?: string;
  accountManager?: string;
  services?: Array<{ serviceName: string; category?: string; monthlyFee: number }>;
  notes?: string;
  organizationId?: number;
}) {
  const lead = await getDbLeadById(leadId);
  const orgId = Number(clientData.organizationId ?? lead?.organizationId ?? 1);
  const clientId = inMemoryClients.length + 1;

  const client = {
    id: clientId,
    organizationId: orgId,
    leadId: lead ? lead.id : Number(leadId),
    clientName: clientData.clientName || (lead ? lead.businessName : 'New Contractor Client'),
    contactPerson: clientData.contactPerson || (lead ? lead.contactName : ''),
    email: clientData.email || (lead ? lead.email : ''),
    phone: clientData.phone || (lead ? lead.phone : ''),
    website: clientData.website || (lead ? lead.website : ''),
    clientStatus: 'Active',
    contractStartDate: clientData.contractStartDate || new Date(),
    contractEndDate: clientData.contractEndDate || null,
    actualMrr: Number(clientData.actualMrr ?? 0) || 0,
    billingFrequency: clientData.billingFrequency || 'Monthly',
    accountManager: clientData.accountManager || 'Sophia',
    healthScore: 95,
    churnRisk: 'Low',
    notes: clientData.notes || 'Successfully closed via Sophia AI Outreach & Pitch Pack.',
    services: (clientData.services || [
      { serviceName: 'SEO & Content Growth', category: 'SEO', monthlyFee: Number(clientData.actualMrr ?? 0) || 0 }
    ]).map((s: any, idx: number) => ({
      id: idx + 1,
      serviceName: s.serviceName,
      category: s.category || 'Retainer',
      monthlyFee: Number(s.monthlyFee ?? 0) || 0,
      active: true,
    })),
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  inMemoryClients.unshift(client);

  if (lead) {
    lead.leadStatus = 'Won / Retainer Signed';
    lead.statusHistory.unshift({
      id: Date.now(),
      leadId: lead.id,
      previousStatus: lead.leadStatus,
      newStatus: 'Won / Retainer Signed',
      changedBy: 'Sophia',
      reason: 'Contract signed & client onboarding completed',
      createdAt: new Date(),
    });
  }

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    organizationId: orgId,
    leadId: lead ? lead.id : Number(leadId),
    activityType: 'client_converted',
    title: `🎉 Client Won & Retainer Signed: ${client.clientName}`,
    description: `Confirmed MRR: $${client.actualMrr}/mo. Client onboarded into active management.`,
    metadata: { clientId: client.id, mrr: client.actualMrr },
    createdAt: new Date(),
  });

  if (isDbConfigured) {
    try {
      const [dbClient] = await db
        .insert(schema.clients)
        .values({
          clientId: `CLI-${Date.now().toString().slice(-4)}`,
          organizationId: orgId,
          leadId: lead ? lead.id : Number(leadId),
          businessName: client.clientName,
          email: client.email,
          phone: client.phone,
          website: client.website,
          clientStatus: 'Active',
          startDate: client.contractStartDate ? client.contractStartDate.toISOString() : new Date().toISOString(),
          monthlyRetainer: client.actualMrr,
          actualMrr: client.actualMrr,
          accountManager: client.accountManager,
          healthScore: client.healthScore,
        })
        .returning();

      return { client: dbClient, lead };
    } catch (error: any) {
      console.warn('convertDbLeadToClient DB skipped (memory client created):', error?.message);
    }
  }

  return { client, lead };
}
// ==========================================
// 7. AGENCY SETTINGS
// ==========================================

// ==========================================
// 9. BATCH IMPORT REPOSITORY
// ==========================================
export async function batchImportDbLeads(
  rows: any[],
  importMeta: {
    fileName: string;
    importedBy?: string;
    allowPossibleRowIndices?: number[];
    allowPossible?: boolean;
    organizationId?: number;
  }
) {
  const targetOrgId = importMeta?.organizationId != null ? Number(importMeta.organizationId) : NaN;
  if (!Number.isInteger(targetOrgId) || targetOrgId <= 0) {
    throw new Error('organizationId is required for lead import');
  }
  let validCount = 0;
  let duplicatesCount = 0;
  let skippedCount = 0;
  let mergedCount = 0;
  let skippedConfirmedCount = 0;
  let possibleDuplicatesCount = 0;
  const insertedIds: (number | string)[] = [];
  const insertedLeads: any[] = [];
  const mergedLeads: any[] = [];
  const skippedDuplicates: any[] = [];
  const possibleDuplicates: any[] = [];
  const failedInserts: any[] = [];

  const allowAllPossible = importMeta?.allowPossible === true && !Array.isArray(importMeta?.allowPossibleRowIndices);
  const allowPossibleSet = new Set<number>(
    Array.isArray(importMeta?.allowPossibleRowIndices)
      ? importMeta.allowPossibleRowIndices.map((n) => Number(n))
      : []
  );

  const buildRowPayload = (row: any, bizName: string) => {
    const ownerData = getDefaultLeadOwner();
    const rawYelp = resolveYelpUrlAlias(row);
    const yelpValidation = validateYelpUrl(rawYelp);
    const yelpUrl = yelpValidation.valid ? yelpValidation.normalized ?? null : null;
    const leadId =
      row.lead_id ||
      row.leadId ||
      `MCA-LEAD-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    return {
      ...row,
      lead_id: leadId,
      business_name: bizName,
      contact_name: row.contact_name || row['Contact Name'] || row.contactName || bizName,
      phone: row.phone || row.Phone || '',
      phone_e164: row.phone_e164 || row.phoneE164 || row.phone || row.Phone || '',
      email: row.email || row.Email || '',
      website: row.website || row.Website || '',
      yelp_url: yelpUrl,
      address: row.address || row.Address || '',
      city: row.city || row.City || null,
      state: row.state || row.State || row.stateRegion || null,
      postal_code: row.postal_code || row.postalCode || row.zip || row.Zip || '',
      google_maps_url: row.google_maps_url || row.googleMapsUrl || row.gmbMapsUrl || '',
      google_place_id: row.google_place_id || row.googlePlaceId || row.place_id || row.placeId || null,
      ccb_license_number: row.ccb_license_number || row.ccbLicenseNumber || row.licenseNumber || null,
      niche: row.niche || row.Trade || row.Industry || 'General Contractor',
      gmb_status:
        row.gmb_status === 'GMB Found - Website Available'
          ? 'Established'
          : row.gmb_status || row.gmbStatus || null,
      gmb_rating:
        row.gmb_rating !== undefined && row.gmb_rating !== null && row.gmb_rating !== ''
          ? Number(row.gmb_rating)
          : null,
      gmb_review_count:
        row.gmb_review_count !== undefined &&
        row.gmb_review_count !== null &&
        row.gmb_review_count !== ''
          ? Number(row.gmb_review_count)
          : null,
      website_status: row.website_status || row.websiteStatus || 'Active',
      lead_score: Number(row.lead_score || row.leadScore || row.Score || 65),
      is_hot_target:
        row.is_hot_target !== undefined
          ? Boolean(row.is_hot_target)
          : Number(row.lead_score || row.Score || 65) >= 80,
      opportunity_angle:
        row.opportunity_angle || row.opportunityAngle || 'Immediate Local Growth Optimization',
      recommended_service:
        row.recommended_service || row.recommendedService || 'SEO & GMB Optimization',
      estimated_retainer: Number(row.estimated_retainer || row.estimatedRetainer || 0),
      pipeline_stage: row.pipeline_stage || row.leadStatus || 'New Lead',
      owner: ownerData.assignedTo,
      assignedTo: ownerData.assignedTo,
      ownershipType: ownerData.ownershipType,
      lead_source: row.lead_source || row.leadSource || `Import: ${importMeta.fileName}`,
      original_data: row.original_data || row.rawPayload || row,
    };
  };

  const resolveBizName = (row: any) =>
    row?.business_name ||
    row?.Business_Name ||
    row?.['Business Name'] ||
    row?.businessName ||
    row?.company_name ||
    row?.companyName ||
    row?.['Company Name'] ||
    row?.name;

  if (isDbConfigured && db) {
    await ensureLeadDeduplicationProtection();

    await db.transaction(async (tx: any) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(9042101)`);

      const sessionActiveLeads: any[] = await tx
        .select(LEAD_LIST_COLUMNS)
        .from(schema.leads)
        .where(
          and(
            sql`${schema.leads.deletedAt} IS NULL`,
            sql`COALESCE(${schema.leads.organizationId}, 1) = ${targetOrgId}`
          )
        );
      // Same indexed matcher preview simulates (complete hash keys), so
      // preview and import classify every row identically.
      const sessionIndex = buildDedupIndex(sessionActiveLeads);
      // Global lead_id uniqueness incl. soft-deleted/other-org rows (one
      // slim query per chunk, never per row).
      const allLeadIdRows: any[] = await tx.select({ leadId: schema.leads.leadId }).from(schema.leads);
      const takenLeadIds = new Set<string>(allLeadIdRows.map((r) => String(r.leadId || '').toLowerCase()).filter(Boolean));

      for (let idx = 0; idx < rows.length; idx++) {
        const row = rows[idx];
        const bizName = resolveBizName(row);
        if (!bizName) {
          failedInserts.push({ rowIndex: idx, business_name: '', error: 'Missing business name' });
          continue;
        }

        const payload = buildRowPayload(row, bizName);
        const dupSummary = findDuplicateMatchesIndexed(payload, sessionIndex);

        if (dupSummary.hasConfirmedDuplicate && dupSummary.confirmedMatch) {
          const matchedMeta = dupSummary.confirmedMatch.existingLead;
          const existingRow = sessionActiveLeads.find(
            (l) =>
              (matchedMeta?.id !== undefined && String(l.id) === String(matchedMeta.id)) ||
              (matchedMeta?.leadId && String(l.leadId) === String(matchedMeta.leadId))
          );

          const rawEnrichment = existingRow ? computeNonDestructiveEnrichment(existingRow, payload) : {};
          if (existingRow && Object.keys(rawEnrichment).length > 0) {
            const candidateMerged = { ...existingRow, ...rawEnrichment };
            const safeMergedKeys = resolveSafeDedupKeys(
              computeLeadDedupKeys(candidateMerged),
              sessionActiveLeads,
              existingRow.id
            );
            const [updatedExisting] = await tx
              .update(schema.leads)
              .set({
                ...rawEnrichment,
                normalizedPhone: safeMergedKeys.normalizedPhone,
                normalizedDomain: safeMergedKeys.normalizedDomain,
                normalizedNameCity: safeMergedKeys.normalizedNameCity,
                updatedAt: new Date(),
              })
              .where(eq(schema.leads.id, existingRow.id))
              .returning();

            if (updatedExisting) {
              Object.assign(existingRow, updatedExisting);
              addToDedupIndex(sessionIndex, existingRow);
              const memMatch = inMemoryLeads.find((l) => String(l.id) === String(existingRow.id));
              if (memMatch) Object.assign(memMatch, updatedExisting);
            }

            duplicatesCount++;
            mergedCount++;
            mergedLeads.push({
              rowIndex: idx,
              businessName: bizName,
              existingLeadId: existingRow.leadId,
              serialNo: String(existingRow.id ?? existingRow.leadId),
              existingBusinessName: existingRow.businessName,
              mergedFields: Object.keys(rawEnrichment),
              reason: dupSummary.confirmedMatch.reason,
              existingLead: dupSummary.existingLead,
            });
          } else {
            duplicatesCount++;
            skippedCount++;
            skippedConfirmedCount++;
            skippedDuplicates.push({
              rowIndex: idx,
              businessName: bizName,
              classification: 'confirmed',
              reason: dupSummary.confirmedMatch.reason,
              matchedFields: dupSummary.confirmedMatch.matchedFields,
              existingLead: dupSummary.existingLead,
              serialNo: dupSummary.existingLead?.serialNo,
            });
          }
          continue;
        }

        if (
          dupSummary.hasPossibleDuplicate &&
          dupSummary.possibleMatches.length > 0 &&
          !allowAllPossible &&
          !allowPossibleSet.has(idx)
        ) {
          duplicatesCount++;
          skippedCount++;
          possibleDuplicatesCount++;
          possibleDuplicates.push({
            rowIndex: idx,
            businessName: bizName,
            classification: 'possible',
            reason: dupSummary.possibleMatches[0].reason,
            matchedFields: dupSummary.possibleMatches[0].matchedFields,
            existingLead: dupSummary.existingLead,
            serialNo: dupSummary.existingLead?.serialNo,
          });
          continue;
        }

        const spName = `sp_lead_row_${idx}`;
        await tx.execute(sql.raw(`SAVEPOINT ${spName}`));
        try {
          const prepared = buildLeadPersistencePayload(payload);
          prepared.uniqueLeadId = resolveUniqueLeadIdForImport(prepared.uniqueLeadId, takenLeadIds);
          const safeKeys = resolveSafeDedupKeys(
            {
              normalizedPhone: prepared.normalizedPhone,
              normalizedDomain: prepared.normalizedDomain,
              normalizedNameCity: prepared.normalizedNameCity,
            },
            sessionActiveLeads
          );

          const [newLead] = await tx
            .insert(schema.leads)
            .values({
              organizationId: targetOrgId,
              leadId: prepared.uniqueLeadId,
              businessName: prepared.businessName,
              contactName: prepared.contactName,
              phone: prepared.phone,
              phoneE164: prepared.phoneE164,
              email: prepared.email,
              website: prepared.website,
              yelpUrl: prepared.yelpUrl,
              industry: prepared.industry,
              serviceCategory: prepared.serviceCategory,
              niche: prepared.niche,
              address: prepared.address,
              city: prepared.city,
              county: prepared.county,
              stateRegion: prepared.stateRegion,
              country: prepared.country,
              postalCode: prepared.postalCode,
              googleMapsUrl: prepared.googleMapsUrl,
              googlePlaceId: prepared.googlePlaceId,
              leadSource: prepared.leadSource,
              leadStatus: prepared.leadStatus,
              leadScore: prepared.leadScore,
              estimatedRetainer: prepared.estimatedRetainer,
              estimatedValue: prepared.estimatedValue,
              ownershipType: prepared.ownershipType,
              assignedTo: prepared.assignedTo,
              assignedUserId: prepared.assignedUserId,
              ccbLicenseNumber: prepared.ccbLicenseNumber,
              isHotTarget: prepared.isHotTarget,
              opportunityAngle: prepared.opportunityAngle,
              recommendedService: prepared.recommendedService,
              rawPayload: prepared.rawPayload,
              normalizedPhone: safeKeys.normalizedPhone,
              normalizedDomain: safeKeys.normalizedDomain,
              normalizedNameCity: safeKeys.normalizedNameCity,
            })
            .returning();

          await tx.execute(sql.raw(`RELEASE SAVEPOINT ${spName}`));
          sessionActiveLeads.push(newLead);
          addToDedupIndex(sessionIndex, newLead);
          inMemoryLeads.unshift({ ...newLead, notes: [], calls: [], emails: [], sms: [], tasks: [], statusHistory: [] });
          validCount++;
          insertedIds.push(newLead.id);
          insertedLeads.push({ ...newLead, serialNo: String(newLead.id) });
        } catch (err: any) {
          await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${spName}`));
          if (
            err?.message?.includes('unique') ||
            err?.message?.includes('duplicate key') ||
            err?.code === '23505'
          ) {
            duplicatesCount++;
            skippedCount++;
            skippedConfirmedCount++;
            skippedDuplicates.push({
              rowIndex: idx,
              businessName: bizName,
              classification: 'confirmed',
              reason: 'Database unique constraint match',
              matchedFields: ['database_unique_index'],
            });
          } else {
            failedInserts.push({
              lead_id: payload.lead_id,
              business_name: bizName,
              error: err?.message || 'Insert failed',
            });
          }
        }
      }
    });
  } else {
    await withInMemoryLeadWriteLock(async () => {
      const activeMemoryLeads = inMemoryLeads.filter(
        (l) => l && !l.deletedAt && Number(l.organizationId ?? 1) === targetOrgId
      );
      const sessionIndex = buildDedupIndex(activeMemoryLeads);
      const takenLeadIds = new Set<string>(
        inMemoryLeads.map((l: any) => String(l?.leadId || '').toLowerCase()).filter(Boolean)
      );
      for (let idx = 0; idx < rows.length; idx++) {
        const row = rows[idx];
        const bizName = resolveBizName(row);
        if (!bizName) {
          failedInserts.push({ rowIndex: idx, business_name: '', error: 'Missing business name' });
          continue;
        }

        const payload = buildRowPayload(row, bizName);
        const dupSummary = findDuplicateMatchesIndexed(payload, sessionIndex);

        if (dupSummary.hasConfirmedDuplicate && dupSummary.confirmedMatch) {
          const matchedMeta = dupSummary.confirmedMatch.existingLead;
          const existingRow = activeMemoryLeads.find(
            (l) =>
              (matchedMeta?.id !== undefined && String(l.id) === String(matchedMeta.id)) ||
              (matchedMeta?.leadId && String(l.leadId) === String(matchedMeta.leadId))
          );
          const rawEnrichment = existingRow ? computeNonDestructiveEnrichment(existingRow, payload) : {};

          if (existingRow && Object.keys(rawEnrichment).length > 0) {
            Object.assign(existingRow, rawEnrichment, { updatedAt: new Date() });
            const safeKeys = resolveSafeDedupKeys(
              computeLeadDedupKeys(existingRow),
              activeMemoryLeads,
              existingRow.id
            );
            existingRow.normalizedPhone = safeKeys.normalizedPhone;
            existingRow.normalizedDomain = safeKeys.normalizedDomain;
            existingRow.normalizedNameCity = safeKeys.normalizedNameCity;
            addToDedupIndex(sessionIndex, existingRow);

            duplicatesCount++;
            mergedCount++;
            mergedLeads.push({
              rowIndex: idx,
              businessName: bizName,
              existingLeadId: existingRow.leadId,
              serialNo: String(existingRow.id ?? existingRow.leadId),
              existingBusinessName: existingRow.businessName,
              mergedFields: Object.keys(rawEnrichment),
              reason: dupSummary.confirmedMatch.reason,
              existingLead: dupSummary.existingLead,
            });
          } else {
            duplicatesCount++;
            skippedCount++;
            skippedConfirmedCount++;
            skippedDuplicates.push({
              rowIndex: idx,
              businessName: bizName,
              classification: 'confirmed',
              reason: dupSummary.confirmedMatch.reason,
              matchedFields: dupSummary.confirmedMatch.matchedFields,
              existingLead: dupSummary.existingLead,
              serialNo: dupSummary.existingLead?.serialNo,
            });
          }
          continue;
        }

        if (
          dupSummary.hasPossibleDuplicate &&
          dupSummary.possibleMatches.length > 0 &&
          !allowAllPossible &&
          !allowPossibleSet.has(idx)
        ) {
          duplicatesCount++;
          skippedCount++;
          possibleDuplicatesCount++;
          possibleDuplicates.push({
            rowIndex: idx,
            businessName: bizName,
            classification: 'possible',
            reason: dupSummary.possibleMatches[0].reason,
            matchedFields: dupSummary.possibleMatches[0].matchedFields,
            existingLead: dupSummary.existingLead,
            serialNo: dupSummary.existingLead?.serialNo,
          });
          continue;
        }

        const prepared = buildLeadPersistencePayload(payload);
        prepared.uniqueLeadId = resolveUniqueLeadIdForImport(prepared.uniqueLeadId, takenLeadIds);
        const safeKeys = resolveSafeDedupKeys(
          {
            normalizedPhone: prepared.normalizedPhone,
            normalizedDomain: prepared.normalizedDomain,
            normalizedNameCity: prepared.normalizedNameCity,
          },
          activeMemoryLeads
        );
        const nextMemId =
          inMemoryLeads.reduce((maxId, item) => Math.max(maxId, Number(item?.id) || 0), 100) + 1;
        const newLeadRecord = {
          id: nextMemId,
          leadId: prepared.uniqueLeadId,
          organizationId: targetOrgId,
          businessName: prepared.businessName,
          contactName: prepared.contactName,
          phone: prepared.phone,
          phoneE164: prepared.phoneE164,
          email: prepared.email,
          website: prepared.website,
          yelpUrl: prepared.yelpUrl,
          industry: prepared.industry,
          serviceCategory: prepared.serviceCategory,
          niche: prepared.niche,
          address: prepared.address,
          city: prepared.city,
          county: prepared.county,
          stateRegion: prepared.stateRegion,
          country: prepared.country,
          postalCode: prepared.postalCode,
          googleMapsUrl: prepared.googleMapsUrl,
          googlePlaceId: prepared.googlePlaceId,
          leadSource: prepared.leadSource,
          leadStatus: prepared.leadStatus,
          leadScore: prepared.leadScore,
          estimatedRetainer: prepared.estimatedRetainer,
          estimatedValue: prepared.estimatedValue,
          ownershipType: prepared.ownershipType,
          assignedTo: prepared.assignedTo,
          assignedUserId: prepared.assignedUserId,
          ccbLicenseNumber: prepared.ccbLicenseNumber,
          isHotTarget: prepared.isHotTarget,
          doNotContact: prepared.doNotContact,
          opportunityAngle: prepared.opportunityAngle,
          recommendedService: prepared.recommendedService,
          rawPayload: prepared.rawPayload,
          normalizedPhone: safeKeys.normalizedPhone,
          normalizedDomain: safeKeys.normalizedDomain,
          normalizedNameCity: safeKeys.normalizedNameCity,
          createdAt: new Date(),
          updatedAt: new Date(),
          firstConnectionAttempt: prepared.firstConnectionAttempt,
          archivedAt: null,
          deletedAt: null,
          audits: [],
          scores: [],
          notes: [],
          calls: [],
          emails: [],
          sms: [],
          tasks: [],
          statusHistory: [],
        };
        activeMemoryLeads.push(newLeadRecord);
        addToDedupIndex(sessionIndex, newLeadRecord);
        inMemoryLeads.unshift(newLeadRecord);
        validCount++;
        insertedIds.push(newLeadRecord.id);
        insertedLeads.push({ ...newLeadRecord, serialNo: String(newLeadRecord.id), _dbSource: 'memory_only' });
      }
    });
  }

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    organizationId: targetOrgId,
    activityType: 'lead_imported',
    title: `Batch Import Completed: ${importMeta.fileName}`,
    description: `Imported ${validCount} new contractor leads (${skippedCount} duplicates skipped, ${mergedCount} merged, ${failedInserts.length} failures).`,
    metadata: {
      validCount,
      insertedCount: insertedIds.length,
      skippedCount,
      mergedCount,
      duplicatesCount,
      skippedConfirmedCount,
      possibleDuplicatesCount,
      failedCount: failedInserts.length,
      fileName: importMeta.fileName,
    },
    createdAt: new Date(),
  });

  return {
    success: failedInserts.length === 0,
    validCount,
    insertedCount: insertedIds.length,
    skippedCount,
    mergedCount,
    duplicatesCount,
    skippedConfirmedCount,
    possibleDuplicatesCount,
    failedCount: failedInserts.length,
    // Every submitted row lands in exactly one bucket, so processed is
    // their sum and total is the submitted row count — never a chunk
    // offset (the 3,108-of-3,108 display bug, 22 Dec 2026).
    processedRows: insertedIds.length + skippedCount + mergedCount + failedInserts.length,
    totalRows: rows.length,
    leads: insertedLeads,
    mergedLeads,
    skippedDuplicates,
    possibleDuplicates,
    failures: failedInserts,
  };
}

export async function bulkSaveNewDbLeads(rows: any[], organizationId?: number) {
  return batchImportDbLeads(rows, { fileName: 'bulk-api-sync', organizationId });
}

// ==========================================
// 10. REAL INTEGRATIONS & SYSTEM ACTIVATION
// ==========================================
export async function saveDbAiContent(params: {
  organizationId?: number;
  leadId?: number | string;
  contentType: string;
  title: string;
  content: string;
  model?: string;
  status?: string;
}) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  let resolvedLeadId: number | null = null;
  let resolvedOrganizationId: number | null =
    params.organizationId != null && Number(params.organizationId) > 0
      ? Number(params.organizationId)
      : null;
  let businessName = 'Prospect';

  if (params.leadId) {
    const existing = await getDbLeadById(params.leadId);
    if (existing) {
      resolvedLeadId = existing.id;
      if (resolvedOrganizationId === null && existing.organizationId != null) {
        resolvedOrganizationId = Number(existing.organizationId);
      }
      businessName = existing.businessName;
    }
  }

  const saved = {
    id: inMemoryAiContent.length + 1,
    organizationId: resolvedOrganizationId,
    leadId: resolvedLeadId,
    contentType: params.contentType,
    title: params.title,
    content: params.content,
    model: params.model || 'gemini-3.8-flash',
    status: params.status || 'Generated',
    createdAt: new Date(),
  };

  inMemoryAiContent.unshift(saved);

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    organizationId: resolvedOrganizationId,
    leadId: resolvedLeadId,
    activityType: 'ai_generated',
    title: `Sophia AI Generated: ${params.title}`,
    description: `New ${params.contentType} generated with ${params.model || 'Gemini'} for ${businessName}.`,
    metadata: { aiContentId: saved.id, contentType: params.contentType, model: params.model },
    createdAt: new Date(),
  });

  if (isDbConfigured) {
    try {
      const [dbSaved] = await db
        .insert(schema.aiContent)
        .values({
          organizationId: resolvedOrganizationId ?? 1,
          leadId: resolvedLeadId,
          contentType: params.contentType,
          title: params.title,
          content: params.content,
          model: params.model || 'gemini-3.8-flash',
          status: params.status || 'Generated',
        })
        .returning();
      return dbSaved;
    } catch (error: any) {
      console.warn('saveDbAiContent DB skipped:', error?.message);
    }
  }

  return saved;
}

export async function getDbAiContentForLead(leadId: number | string, organizationId?: number) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const existing = await getDbLeadById(leadId);
  if (!existing) return [];
  if (
    organizationId != null &&
    Number(existing.organizationId ?? 1) !== Number(organizationId)
  ) {
    return [];
  }
  const orgId = organizationId != null ? Number(organizationId) : Number(existing.organizationId ?? 1);

  const memContents = inMemoryAiContent.filter(
    (c) => c.leadId === existing.id && Number(c.organizationId ?? orgId) === orgId
  );

  if (isDbConfigured) {
    try {
      const dbRows = await db
        .select()
        .from(schema.aiContent)
        .where(
          and(eq(schema.aiContent.leadId, existing.id), eq(schema.aiContent.organizationId, orgId))
        )
        .orderBy(desc(schema.aiContent.createdAt));
      if (dbRows && dbRows.length > 0) return dbRows;
    } catch (error: any) {
      console.warn('getDbAiContentForLead DB skipped:', error?.message);
    }
  }

  return memContents;
}

export async function recordDbWebhookEvent(params: {
  organizationId?: number | null;
  provider: string;
  eventType: string;
  externalEventId?: string;
  payloadReference?: any;
  processingStatus?: string;
}) {
  const explicitExternalEventId = params.externalEventId ? String(params.externalEventId).trim() : '';
  if (explicitExternalEventId) {
    const existingPromise = inFlightWebhookEventsByExternalId.get(explicitExternalEventId);
    if (existingPromise) {
      return await existingPromise;
    }
  }

  const run = async () => {
    if (explicitExternalEventId) {
      const memExisting = inMemoryWebhookEvents.find(
        (e) => e.externalEventId && e.externalEventId === explicitExternalEventId
      );
      if (memExisting) {
        return { ...memExisting, duplicate: true };
      }
    }

    const event = {
      id: Math.floor(Math.random() * 900000) + 100000,
      organizationId: params.organizationId != null ? Number(params.organizationId) : null,
      provider: params.provider,
      eventType: params.eventType,
      externalEventId:
        explicitExternalEventId ||
        `wh_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      payloadReference: params.payloadReference || {},
      processingStatus: params.processingStatus || 'PROCESSED',
      processedAt: new Date(),
      createdAt: new Date(),
    };

    if (isDbConfigured && db) {
      try {
        const insertedRows = await db
          .insert(schema.webhookEvents)
          .values({
            organizationId: event.organizationId,
            provider: event.provider,
            eventType: event.eventType,
            externalEventId: event.externalEventId,
            payloadReference: event.payloadReference,
            processingStatus: event.processingStatus,
            processedAt: event.processedAt,
            createdAt: event.createdAt,
          })
          .onConflictDoNothing({ target: schema.webhookEvents.externalEventId })
          .returning();

        if (insertedRows[0]) {
          inMemoryWebhookEvents.unshift(insertedRows[0]);
          if (inMemoryWebhookEvents.length > 1000) inMemoryWebhookEvents.pop();
          return insertedRows[0];
        }

        if (explicitExternalEventId) {
          const existingRows = await db
            .select()
            .from(schema.webhookEvents)
            .where(eq(schema.webhookEvents.externalEventId, explicitExternalEventId))
            .limit(1);
          if (existingRows[0]) {
            return { ...existingRows[0], duplicate: true };
          }
        }
      } catch (error: any) {
        // MCA-020: durable persist must not silently degrade to memory in
        // DB mode — caller returns 500 so the provider retries.
        console.error('[Webhook Event] DB insert failed:', error?.message);
        throw error;
      }
    }

    inMemoryWebhookEvents.unshift(event);
    if (inMemoryWebhookEvents.length > 1000) inMemoryWebhookEvents.pop();
    return event;
  };

  if (!explicitExternalEventId) {
    return await run();
  }
  const promise = run();
  inFlightWebhookEventsByExternalId.set(explicitExternalEventId, promise);
  try {
    return await promise;
  } finally {
    inFlightWebhookEventsByExternalId.delete(explicitExternalEventId);
  }
}

/**
 * MCA-020 durable webhook processing: transition a persisted webhook row.
 * FAILED increments attempts; at maxAttempts the row dead-letters
 * (DEAD_LETTER) for operator replay instead of being lost.
 */
export async function updateDbWebhookEventStatus(params: {
  externalEventId?: string;
  id?: number;
  processingStatus: string;
  lastError?: string | null;
  maxAttempts?: number;
}) {
  const maxAttempts = params.maxAttempts ?? 5;
  const mem = inMemoryWebhookEvents.find(
    (e) =>
      (params.id != null && Number(e.id) === Number(params.id)) ||
      (params.externalEventId && e.externalEventId === params.externalEventId)
  );
  let nextStatus = params.processingStatus;
  if (mem) {
    if (nextStatus === 'FAILED') {
      mem.attempts = Number(mem.attempts || 0) + 1;
      if (mem.attempts >= maxAttempts) nextStatus = 'DEAD_LETTER';
      mem.nextRetryAt = new Date(Date.now() + Math.min(3600_000, 30_000 * Math.pow(4, mem.attempts - 1)));
    }
    mem.processingStatus = nextStatus;
    mem.lastError = params.lastError ?? mem.lastError ?? null;
    mem.processedAt = new Date();
  }
  if (isDbConfigured && db) {
    try {
      const { sql: sqlTag } = await import('drizzle-orm');
      await db.execute(sqlTag`
        UPDATE webhook_events SET
          attempts = CASE WHEN ${params.processingStatus} = 'FAILED'
            THEN COALESCE(attempts, 0) + 1 ELSE COALESCE(attempts, 0) END,
          processing_status = CASE
            WHEN ${params.processingStatus} = 'FAILED'
              AND COALESCE(attempts, 0) + 1 >= ${maxAttempts}
            THEN 'DEAD_LETTER' ELSE ${params.processingStatus} END,
          last_error = COALESCE(${params.lastError ?? null}, last_error),
          processed_at = now()
        WHERE (${params.id ?? null}::int IS NOT NULL AND id = ${params.id ?? null})
           OR (${params.externalEventId ?? null}::text IS NOT NULL
               AND external_event_id = ${params.externalEventId ?? null})`);
    } catch (error: any) {
      console.warn('[Webhook Event] status update warning:', error?.message);
    }
  }
  return mem ? { ...mem } : null;
}

export async function getDbWebhookEvents(
  limitOrOptions?:
    | number
    | {
        limit?: number;
        status?: string;
        provider?: string;
        search?: string;
        organizationId?: number;
      }
) {
  const opts =
    typeof limitOrOptions === 'number'
      ? { limit: limitOrOptions }
      : limitOrOptions || {};
  const parsedLimit = Number(opts.limit);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.min(Math.floor(parsedLimit), 1000)
    : 250;
  const statusFilter =
    opts.status && String(opts.status).trim().toUpperCase() !== 'ALL'
      ? String(opts.status).trim().toUpperCase()
      : '';
  const providerFilter =
    opts.provider && String(opts.provider).trim().toUpperCase() !== 'ALL'
      ? String(opts.provider).trim()
      : '';
  const searchFilter = opts.search ? String(opts.search).trim() : '';

  if (isDbConfigured) {
    try {
      const conditions: any[] = [];
      if (opts.organizationId != null) {
        conditions.push(eq(schema.webhookEvents.organizationId, Number(opts.organizationId)));
      }
      if (statusFilter) {
        conditions.push(
          eq(sql`UPPER(COALESCE(${schema.webhookEvents.processingStatus}, ''))`, statusFilter)
        );
      }
      if (providerFilter) {
        conditions.push(ilike(schema.webhookEvents.provider, `%${providerFilter}%`));
      }
      if (searchFilter) {
        const pattern = `%${searchFilter}%`;
        conditions.push(
          or(
            ilike(schema.webhookEvents.provider, pattern),
            ilike(schema.webhookEvents.eventType, pattern),
            ilike(schema.webhookEvents.externalEventId, pattern),
            ilike(schema.webhookEvents.processingStatus, pattern),
            ilike(sql`COALESCE(${schema.webhookEvents.payloadReference}::text, '')`, pattern)
          )
        );
      }

      const rows = await db
        .select()
        .from(schema.webhookEvents)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(schema.webhookEvents.createdAt), desc(schema.webhookEvents.id))
        .limit(limit);
      if (Array.isArray(rows)) return rows;
    } catch (error: any) {
      // safe fallback
    }
  }

  const qLower = searchFilter.toLowerCase();
  const digitsQ = searchFilter.replace(/\D/g, '');
  const sorted = [...inMemoryWebhookEvents].sort((a, b) => {
    const aMs = new Date(a.createdAt || a.processedAt || 0).getTime();
    const bMs = new Date(b.createdAt || b.processedAt || 0).getTime();
    if (bMs !== aMs) return bMs - aMs;
    return Number(b.id || 0) - Number(a.id || 0);
  });

  return sorted
    .filter((evt) => {
      if (opts.organizationId != null && Number(evt.organizationId ?? -1) !== Number(opts.organizationId)) {
        return false;
      }
      if (
        statusFilter &&
        String(evt.processingStatus || '').trim().toUpperCase() !== statusFilter
      ) {
        return false;
      }
      if (
        providerFilter &&
        !String(evt.provider || '').toLowerCase().includes(providerFilter.toLowerCase())
      ) {
        return false;
      }
      if (qLower) {
        const payloadText = evt.payloadReference ? JSON.stringify(evt.payloadReference) : '';
        const haystack = [
          evt.provider,
          evt.eventType,
          evt.externalEventId,
          evt.processingStatus,
          payloadText,
        ]
          .map((v) => String(v || ''))
          .join(' ')
          .toLowerCase();
        const matchesText = haystack.includes(qLower);
        const matchesDigits =
          digitsQ.length >= 3 && haystack.replace(/\D/g, '').includes(digitsQ);
        if (!matchesText && !matchesDigits) return false;
      }
      return true;
    })
    .slice(0, limit);
}

export async function recordDbAutomationRun(params: {
  organizationId?: number | null;
  workflowName: string;
  workflowProvider?: string;
  relatedEntityType?: string;
  relatedEntityId?: string;
  status?: string;
  externalRunId?: string;
  errorSummary?: string;
}) {
  const run = {
    id: Math.floor(Math.random() * 900000) + 100000,
    organizationId: params.organizationId != null ? Number(params.organizationId) : null,
    workflowName: params.workflowName,
    workflowProvider: params.workflowProvider || 'n8n',
    relatedEntityType: params.relatedEntityType || 'lead',
    relatedEntityId: params.relatedEntityId ? String(params.relatedEntityId) : null,
    status: params.status || 'STARTED',
    externalRunId: params.externalRunId || `n8n_run_${Date.now()}`,
    startedAt: new Date(),
    completedAt: new Date(),
    errorSummary: params.errorSummary || null,
    createdAt: new Date(),
  };

  inMemoryAutomationRuns.unshift(run);
  if (inMemoryAutomationRuns.length > 100) inMemoryAutomationRuns.pop();

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    activityType: 'automation_triggered',
    title: `Workflow Dispatched: ${params.workflowName}`,
    description: `Engineered via ${params.workflowProvider || 'n8n'} (Execution ID: ${run.externalRunId})`,
    metadata: { runId: run.id, workflow: params.workflowName, target: params.relatedEntityId },
    createdAt: new Date(),
  });

  if (isDbConfigured) {
    try {
      const [dbRun] = await db
        .insert(schema.automationRuns)
        .values(run)
        .returning();
      return dbRun;
    } catch (error: any) {
      // safe fallback
    }
  }

  return run;
}

export async function updateDbAutomationRun(
  runId: number | string,
  updates: {
    status: string;
    completedAt?: Date;
    errorSummary?: string;
  }
) {
  const found = inMemoryAutomationRuns.find((r) => r.id === Number(runId) || r.externalRunId === String(runId));
  if (found) {
    found.status = updates.status;
    found.completedAt = updates.completedAt || new Date();
    found.errorSummary = updates.errorSummary || null;
  }

  if (isDbConfigured) {
    try {
      const [updated] = await db
        .update(schema.automationRuns)
        .set({
          status: updates.status,
          completedAt: updates.completedAt || new Date(),
          errorSummary: updates.errorSummary || null,
        })
        .where(eq(schema.automationRuns.id, Number(runId)))
        .returning();
      return updated;
    } catch (error: any) {
      // safe fallback
    }
  }

  return found || null;
}

export async function getDbAutomationRuns(limit = 50, organizationId?: number) {
  if (isDbConfigured) {
    try {
      const rows = await db
        .select()
        .from(schema.automationRuns)
        .where(
          organizationId != null
            ? eq(schema.automationRuns.organizationId, Number(organizationId))
            : undefined
        )
        .orderBy(desc(schema.automationRuns.createdAt))
        .limit(limit);
      if (rows && rows.length > 0) return rows;
    } catch (error: any) {
      // safe fallback
    }
  }

  const scoped =
    organizationId != null
      ? inMemoryAutomationRuns.filter((r: any) => Number(r.organizationId ?? -1) === Number(organizationId))
      : inMemoryAutomationRuns;
  return scoped.slice(0, limit);
}

function doesPhoneStringMatchLast10(raw: unknown, last10: string): boolean {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 10) return false;
  if (digits.slice(-10) === last10) return true;
  if (digits.slice(0, 10) === last10) return true;
  if (digits.startsWith('1') && digits.slice(1, 11) === last10) return true;
  return false;
}

export async function findLeadByPhone(phone: string, organizationId?: number) {
  if (!phone) return null;
  const digitsOnly = String(phone).replace(/\D/g, '');
  if (digitsOnly.length < 10) return null;

  const orgFilter = organizationId != null ? Number(organizationId) : null;
  const last10 =
    digitsOnly.length === 11 && digitsOnly.startsWith('1')
      ? digitsOnly.slice(1)
      : digitsOnly.slice(-10);
  const us11 = `1${last10}`;
  const e164Candidate =
    digitsOnly.length === 10
      ? `+1${digitsOnly}`
      : digitsOnly.length === 11 && digitsOnly.startsWith('1')
      ? `+${digitsOnly}`
      : `+${digitsOnly}`;

  if (isDbConfigured && db) {
    try {
      await ensureLeadsYelpUrlColumn();
      const leadConds: any[] = [
        sql`${schema.leads.deletedAt} IS NULL`,
        or(
          eq(schema.leads.normalizedPhone, last10),
          eq(schema.leads.phoneE164, e164Candidate),
          sql`(length(regexp_replace(coalesce(${schema.leads.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND (right(regexp_replace(coalesce(${schema.leads.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10} OR left(regexp_replace(coalesce(${schema.leads.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10} OR left(regexp_replace(coalesce(${schema.leads.phone}, ''), '[^0-9]', '', 'g'), 11) = ${us11}))`,
          sql`(length(regexp_replace(coalesce(${schema.leads.phoneE164}, ''), '[^0-9]', '', 'g')) >= 10 AND (right(regexp_replace(coalesce(${schema.leads.phoneE164}, ''), '[^0-9]', '', 'g'), 10) = ${last10} OR left(regexp_replace(coalesce(${schema.leads.phoneE164}, ''), '[^0-9]', '', 'g'), 10) = ${last10} OR left(regexp_replace(coalesce(${schema.leads.phoneE164}, ''), '[^0-9]', '', 'g'), 11) = ${us11}))`
        ),
      ];
      if (orgFilter !== null) {
        leadConds.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${orgFilter}`);
      }

      const candidates = await db
        .select()
        .from(schema.leads)
        .where(and(...leadConds))
        .orderBy(desc(schema.leads.updatedAt))
        .limit(1);
      if (candidates[0]) return candidates[0];

      const smsConds: any[] = [
        sql`${schema.leads.deletedAt} IS NULL`,
        sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND (right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10} OR left(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10} OR left(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 11) = ${us11}))`,
      ];
      if (orgFilter !== null) {
        smsConds.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${orgFilter}`);
      }

      const smsMatched = await db
        .select({ lead: schema.leads })
        .from(schema.smsMessages)
        .innerJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
        .where(and(...smsConds))
        .orderBy(desc(schema.smsMessages.createdAt), desc(schema.smsMessages.id))
        .limit(1);
      if (smsMatched[0]?.lead) return smsMatched[0].lead;

      return null;
    } catch (error: any) {
      console.warn('[findLeadByPhone] DB lookup error:', formatSmsPersistErrorForLog(error));
    }
  }

  const foundMem = inMemoryLeads.find((l) => {
    if (!l || l.deletedAt) return false;
    if (orgFilter !== null && Number(l.organizationId ?? 1) !== orgFilter) return false;
    return (
      doesPhoneStringMatchLast10(l.normalizedPhone, last10) ||
      doesPhoneStringMatchLast10(l.phone, last10) ||
      doesPhoneStringMatchLast10(l.phoneE164, last10)
    );
  });
  if (foundMem) return foundMem;

  const foundViaMemSms = inMemoryLeads.find((l) => {
    if (!l || l.deletedAt || !Array.isArray(l.sms)) return false;
    if (orgFilter !== null && Number(l.organizationId ?? 1) !== orgFilter) return false;
    return l.sms.some((m: any) => doesPhoneStringMatchLast10(m?.phone, last10));
  });
  return foundViaMemSms || null;
}

export async function findLeadByEmail(email: string) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  if (!email) return null;
  const trimmed = email.trim().toLowerCase();

  const found = inMemoryLeads.find((l) => !l.deletedAt && l.email && l.email.trim().toLowerCase() === trimmed);
  if (found) return found;

  if (isDbConfigured) {
    try {
      await ensureLeadsYelpUrlColumn();
      const candidates = await db
        .select()
        .from(schema.leads)
        .where(ilike(schema.leads.email, trimmed))
        .limit(1);
      return candidates[0] || null;
    } catch (error: any) {
      // safe fallback
    }
  }

  return null;
}

function isInboundOptOutText(text: string): boolean {
  const trimmed = String(text || '').trim().toUpperCase();
  if (!trimmed) return false;
  if (trimmed.includes('STOP TEXTING')) return true;
  const keywords = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'QUIT', 'END', 'REMOVE ME', 'DO NOT TEXT'];
  return keywords.some(
    (kw) =>
      trimmed === kw ||
      trimmed.startsWith(kw + ' ') ||
      trimmed.startsWith(kw + '.') ||
      trimmed.startsWith(kw + '!') ||
      trimmed.endsWith(' ' + kw) ||
      trimmed.includes(` ${kw} `)
  );
}

export async function recordDbInboundSmsFast(params: {
  phone: string;
  /** Number the SMS was sent TO (our Telnyx number); resolves owning org. */
  destinationPhone?: string;
  message: string;
  mediaUrls?: SmsMediaAttachment[];
  externalMessageId?: string;
  aiClassification?: any;
  leadId?: string | number;
  receivedAt?: string | Date;
}): Promise<{
  persistedSms: any;
  runFollowUp: () => Promise<void>;
}> {
  const explicitExternalId = params.externalMessageId ? String(params.externalMessageId).trim() : '';

  const insertOnly = async () => {
    await ensureSmsReadStatesInitialized();

    const normalizedMedia = normalizeSmsMediaList(params.mediaUrls);
    const mediaUrlsValue = normalizedMedia.length > 0 ? normalizedMedia : null;

    if (isDbConfigured && db && explicitExternalId) {
      try {
        const existing = await db
          .select()
          .from(schema.smsMessages)
          .where(eq(schema.smsMessages.externalMessageId, explicitExternalId))
          .limit(1);
        if (existing[0]) {
          return { persistedSms: existing[0], runFollowUp: async () => {} };
        }
      } catch (err: any) {
        console.warn('[Inbound SMS] Idempotency check warning:', err?.message);
      }
    }

    if (explicitExternalId) {
      for (const memLead of inMemoryLeads) {
        const dup = (memLead.sms || []).find(
          (m: any) => m.externalMessageId && m.externalMessageId === explicitExternalId
        );
        if (dup) return { persistedSms: dup, runFollowUp: async () => {} };
      }
      const orphanDup = inMemoryOrphanSms.find(
        (m: any) => m.externalMessageId && m.externalMessageId === explicitExternalId
      );
      if (orphanDup) return { persistedSms: orphanDup, runFollowUp: async () => {} };
    }

    let lead = params.leadId ? await getDbLeadById(params.leadId) : null;
    if (lead && lead.deletedAt) lead = null;
    if (!lead) {
      lead = await findLeadByPhone(params.phone);
    }
    const leadId = lead ? lead.id : null;
    // Org resolution for unmatched senders: the destination number is
    // ours, so its registered sender identity names the owning org.
    // Previously destinationPhone was extracted by the webhook and
    // discarded, leaving unknown-number inbound with organization_id
    // NULL (visible only via the org-1 orphan fallback, invisible to
    // every other org and to org-scoped inbox queries).
    let destinationOrgId: number | null = null;
    const destinationE164 = params.destinationPhone
      ? normalizePhoneToE164(params.destinationPhone)
      : null;
    if (!lead && destinationE164) {
      if (isDbConfigured && db) {
        try {
          const senderRows = await db
            .select()
            .from(schema.senderIdentities)
            .where(eq(schema.senderIdentities.phoneE164, destinationE164))
            .limit(1);
          if (senderRows[0]?.organizationId != null) {
            destinationOrgId = Number(senderRows[0].organizationId);
          }
        } catch (err: any) {
          console.warn('[Inbound SMS] sender org lookup warning:', err?.message);
        }
      }
      if (
        destinationOrgId === null &&
        normalizePhoneToE164(process.env.TELNYX_FROM_NUMBER || '') === destinationE164
      ) {
        // Env bootstrap sender belongs to org 1 (senderRegistry rule).
        destinationOrgId = 1;
      }
    }
    const isOptOut = isInboundOptOutText(params.message);
    const memId = repoState.nextInMemorySmsId++;
    const parsedReceived = params.receivedAt ? new Date(params.receivedAt) : null;
    const now = parsedReceived && !isNaN(parsedReceived.getTime()) ? parsedReceived : new Date();

    const smsMsg = {
      id: memId,
      organizationId: lead?.organizationId != null ? Number(lead.organizationId) : destinationOrgId,
      leadId,
      phone: params.phone,
      message: params.message || '',
      mediaUrls: mediaUrlsValue,
      direction: 'Inbound',
      status: isOptOut ? 'OPTED_OUT' : 'RECEIVED',
      provider: 'Telnyx Messaging v2',
      externalMessageId: explicitExternalId || `sms_in_${Date.now()}_${memId}`,
      sentAt: now,
      createdAt: now,
    };

    let persistedSms: any = smsMsg;
    let wasConflictExisting = false;

    if (isDbConfigured && db) {
      // Never swallow: a failed insert must throw so the webhook
      // returns 500 and Telnyx retries. Previously the error was
      // logged, the in-memory smsMsg (id 100001+) was returned as
      // success, and the inbound message never reached the inbox.
      const runInsertTx = (withConflictClause: boolean) =>
        db.transaction(async (tx: any) => {
          const mediaJson = mediaUrlsValue ? JSON.stringify(mediaUrlsValue) : null;
          const conflictClause = withConflictClause
            ? sql`ON CONFLICT (external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING`
            : sql``;
          const insertRes: any = await tx.execute(sql`
            INSERT INTO sms_messages (
              organization_id, lead_id, phone, message, media_urls, direction, status, provider, external_message_id, sent_at, created_at
            )
            VALUES (
              ${smsMsg.organizationId},
              ${leadId ?? null},
              ${params.phone},
              ${params.message || ''},
              ${mediaJson}::jsonb,
              'Inbound',
              ${smsMsg.status},
              'Telnyx Messaging v2',
              ${smsMsg.externalMessageId},
              ${now},
              ${now}
            )
            ${conflictClause}
            RETURNING *
          `);
          const insertedRow = insertRes?.rows?.[0];
          if (insertedRow) {
            return { inserted: true, row: insertedRow };
          }
          if (smsMsg.externalMessageId) {
            const existingRows = await tx
              .select()
              .from(schema.smsMessages)
              .where(eq(schema.smsMessages.externalMessageId, smsMsg.externalMessageId))
              .limit(1);
            if (existingRows[0]) {
              return { inserted: false, row: existingRows[0] };
            }
          }
          return null;
        });
      const txResult = await insertSmsRowWithConflictFallback(runInsertTx, {
        fetchExisting: async () => {
          if (!smsMsg.externalMessageId) return null;
          const existingRows = await db
            .select()
            .from(schema.smsMessages)
            .where(eq(schema.smsMessages.externalMessageId, smsMsg.externalMessageId))
            .limit(1);
          return existingRows[0]
            ? { inserted: false, row: existingRows[0] }
            : null;
        },
        onConflictFallback: (details) =>
          console.warn(
            '[Inbound SMS] ON CONFLICT inference failed, retrying plain insert:',
            formatSmsPersistErrorForLog(details)
          ),
      });
      if (!txResult.inserted && txResult.row) {
        wasConflictExisting = true;
      }
      persistedSms = {
        ...txResult.row,
        leadId: txResult.row.leadId ?? txResult.row.lead_id ?? leadId,
        externalMessageId:
          txResult.row.externalMessageId ?? txResult.row.external_message_id ?? smsMsg.externalMessageId,
        sentAt: txResult.row.sentAt ?? txResult.row.sent_at ?? now,
        createdAt: txResult.row.createdAt ?? txResult.row.created_at ?? now,
        mediaUrls: txResult.row.mediaUrls ?? txResult.row.media_urls ?? mediaUrlsValue,
      };
    }

    if (wasConflictExisting) {
      return { persistedSms, runFollowUp: async () => {} };
    }

    if (isOptOut) {
      await addPhoneToSmsOptOuts(params.phone, 'inbound_stop', lead?.organizationId ?? destinationOrgId).catch(() => {});
    }

    if (lead) {
      if (!lead.sms) lead.sms = [];
      lead.sms.unshift(persistedSms);
      lead.rawPayload = {
        ...(lead.rawPayload || {}),
        last_activity_at: now.toISOString(),
      };
      lead.updatedAt = now;
      if (isOptOut) {
        lead.doNotContact = true;
        lead.rawPayload = {
          ...lead.rawPayload,
          sms_opt_out: true,
          sms_opt_out_timestamp: now.toISOString(),
          sms_opt_out_reason: 'Contact opted out via inbound SMS',
        };
      }
    } else {
      inMemoryOrphanSms.unshift(persistedSms);
    }

    const hasMedia = normalizedMedia.length > 0;
    const previewText = formatMmsPreviewText(params.message, normalizedMedia);
    const activityType = isOptOut ? 'contact_opted_out' : 'sms_received';
    const activityTitle = isOptOut
      ? `Contact Opted Out via SMS: ${lead ? lead.businessName : params.phone}`
      : `Inbound ${hasMedia ? 'MMS' : 'SMS'} Received: ${lead ? lead.businessName : params.phone}`;
    const activityDesc = `"${previewText.slice(0, 100)}"${params.aiClassification?.intent ? ` - Intent: ${params.aiClassification.intent}` : ''}`;
    const activityMeta = {
      smsId: persistedSms.id,
      externalMessageId: persistedSms.externalMessageId,
      intent: params.aiClassification?.intent,
      phone: params.phone,
      optOut: isOptOut,
      direction: 'INBOUND',
      method: hasMedia ? 'MMS' : 'SMS',
      unlinked: !leadId,
      ...(hasMedia ? { mediaCount: normalizedMedia.length, mediaUrls: normalizedMedia } : {}),
    };

    // Record synchronous in-memory activity immediately for idempotent concurrent webhook consistency
    inMemoryActivities.unshift({
      id: inMemoryActivities.length + 1,
      organizationId: Number(lead?.organizationId ?? destinationOrgId ?? 1),
      leadId,
      activityType,
      title: activityTitle,
      description: activityDesc,
      metadata: activityMeta,
      createdAt: now,
    });

    const runFollowUp = async () => {
      if (isDbConfigured && db && persistedSms?.id && typeof persistedSms.id === 'number') {
        if (!leadId) {
          console.log(`[Inbound SMS] Stored unlinked message id=${persistedSms.id} from ${params.phone}`);
        }
        try {
          await db.execute(sql`
            INSERT INTO sms_read_states (organization_id, sms_message_id, lead_id, user_id, is_read, read_at, created_at)
            SELECT COALESCE(u.organization_id, ${lead?.organizationId ?? destinationOrgId}, 1), ${persistedSms.id}, ${leadId ?? null}, u.id, FALSE, NULL, NOW()
            FROM users u
            WHERE COALESCE(LOWER(u.status), 'active') != 'suspended'
            ON CONFLICT (sms_message_id, user_id) DO NOTHING
          `);
        } catch (readStateErr: any) {
          console.warn('[Inbound SMS] Explicit unread row seed warning:', readStateErr?.message);
        }
      }

      if (isDbConfigured && db) {
        try {
          await db.execute(sql`
            INSERT INTO activities (organization_id, lead_id, activity_type, title, description, metadata, created_at)
            SELECT
              ${lead?.organizationId || destinationOrgId},
              ${leadId ?? null},
              ${activityType},
              ${activityTitle},
              ${activityDesc},
              ${JSON.stringify(activityMeta)}::jsonb,
              ${now}
            WHERE NOT EXISTS (
              SELECT 1 FROM activities a
              WHERE a.lead_id IS NOT DISTINCT FROM ${leadId ?? null}
                AND a.activity_type = ${activityType}
                AND (
                  (a.metadata->>'smsId') = ${String(persistedSms.id)}
                  OR (${String(persistedSms.externalMessageId || '')} <> '' AND (a.metadata->>'externalMessageId') = ${String(persistedSms.externalMessageId || '')})
                )
            )
          `);
        } catch (actErr: any) {
          console.warn('[Inbound SMS] Activity DB insert warning:', actErr?.message);
        }
      }

      if (leadId) {
        if (isOptOut && isDbConfigured && db) {
          try {
            const existingPayload = (lead?.rawPayload as Record<string, any>) || {};
            await db
              .update(schema.leads)
              .set({
                doNotContact: true,
                rawPayload: {
                  ...existingPayload,
                  sms_opt_out: true,
                  sms_opt_out_timestamp: now.toISOString(),
                  sms_opt_out_reason: 'Contact opted out via inbound SMS',
                  last_activity_at: now.toISOString(),
                },
                updatedAt: now,
              })
              .where(eq(schema.leads.id, leadId));
          } catch (optErr: any) {
            console.warn('[Inbound SMS] Opt-out persistence warning:', optErr?.message);
          }
        } else if (!isOptOut) {
          await markDbLeadContacted(leadId, {
            channel: hasMedia ? 'MMS reply' : 'SMS reply',
            reason: `Automatic: lead replied by ${hasMedia ? 'MMS' : 'SMS'}`,
            timestamp: now,
          }).catch(() => {});
        }
      }

      await markSmsConversationNeedsAnalysis({
        leadId,
        publicLeadId: lead?.leadId || null,
        phone: params.phone,
        businessName: lead?.businessName || null,
        contactName: lead?.contactName || null,
        messageId: typeof persistedSms?.id === 'number' ? persistedSms.id : null,
        direction: 'INBOUND',
        content: params.message || previewText,
        status: smsMsg.status,
        messageAt: persistedSms?.sentAt || persistedSms?.createdAt || now,
        isOptOut,
        organizationId: lead?.organizationId ?? destinationOrgId,
      }).catch((err: any) => {
        console.warn('[Inbound SMS] markSmsConversationNeedsAnalysis warning:', err?.message);
      });
    };

    return { persistedSms, runFollowUp };
  };

  if (!explicitExternalId) {
    return await insertOnly();
  }
  const existingInFlight = inFlightSmsByExternalId.get(explicitExternalId);
  if (existingInFlight) {
    const existingSms = await existingInFlight;
    return { persistedSms: existingSms, runFollowUp: async () => {} };
  }
  let resolveShared!: (val: any) => void;
  let rejectShared!: (err: any) => void;
  const sharedPromise = new Promise<any>((res, rej) => {
    resolveShared = res;
    rejectShared = rej;
  });
  inFlightSmsByExternalId.set(explicitExternalId, sharedPromise);
  try {
    const result = await insertOnly();
    resolveShared(result.persistedSms);
    return result;
  } catch (err) {
    rejectShared(err);
    throw err;
  } finally {
    inFlightSmsByExternalId.delete(explicitExternalId);
  }
}

export async function recordDbInboundSms(params: {
  phone: string;
  message: string;
  mediaUrls?: SmsMediaAttachment[];
  externalMessageId?: string;
  aiClassification?: any;
  leadId?: string | number;
  receivedAt?: string | Date;
}) {
  const { persistedSms, runFollowUp } = await recordDbInboundSmsFast(params);
  await runFollowUp();
  return persistedSms;
}

export async function updateDbSmsDeliveryStatusFast(params: {
  externalMessageId: string;
  providerStatus: string;
  phone?: string;
  /** Real message text from the webhook payload, when present. */
  message?: string;
  errorCode?: string | null;
  eventType?: string | null;
}): Promise<{ updatedSms: any; runFollowUp: () => Promise<void> }> {
  if (!params.externalMessageId) {
    return { updatedSms: null, runFollowUp: async () => {} };
  }
  await ensureSmsReadStatesInitialized();
  const raw = String(params.providerStatus || '').trim().toLowerCase();
  const eventTypeLower = String(params.eventType || '').trim().toLowerCase();
  const cleanErrorCode =
    params.errorCode !== undefined && params.errorCode !== null && String(params.errorCode).trim() !== ''
      ? String(params.errorCode).trim().slice(0, 64)
      : null;

  const isTimeout =
    raw.includes('timeout') ||
    raw.includes('timed_out') ||
    raw === 'expired' ||
    cleanErrorCode === '40008' ||
    cleanErrorCode?.toUpperCase() === 'TIMEOUT';
  const mappedStatus = isTimeout
    ? 'TIMEOUT'
    : raw === 'delivered' || raw === 'received' || eventTypeLower === 'message.delivered'
    ? 'DELIVERED'
    : raw.includes('fail') ||
      raw === 'undelivered' ||
      raw === 'rejected' ||
      raw === 'error' ||
      eventTypeLower === 'message.failed'
    ? 'FAILED'
    : 'SENT';
  const now = new Date();

  let updatedMem: any = null;
  let matchedMemLeadId: number | null = null;
  for (const memLead of inMemoryLeads) {
    const match = (memLead.sms || []).find(
      (m: any) => m.externalMessageId === params.externalMessageId
    );
    if (match) {
      const existingUpper = String(match.status || '').trim().toUpperCase();
      if (!(existingUpper === 'DELIVERED' && mappedStatus === 'SENT')) {
        match.status = mappedStatus;
      }
      if (cleanErrorCode) {
        match.errorCode = cleanErrorCode;
      }
      if (mappedStatus === 'DELIVERED') {
        match.deliveredAt = match.deliveredAt || now;
      }
      updatedMem = match;
      matchedMemLeadId = memLead.id;
      break;
    }
  }
  if (!updatedMem) {
    const orphanMatch = inMemoryOrphanSms.find(
      (m: any) => m.externalMessageId === params.externalMessageId
    );
    if (orphanMatch) {
      const existingUpper = String(orphanMatch.status || '').trim().toUpperCase();
      if (!(existingUpper === 'DELIVERED' && mappedStatus === 'SENT')) {
        orphanMatch.status = mappedStatus;
      }
      if (cleanErrorCode) {
        orphanMatch.errorCode = cleanErrorCode;
      }
      if (mappedStatus === 'DELIVERED') {
        orphanMatch.deliveredAt = orphanMatch.deliveredAt || now;
      }
      updatedMem = orphanMatch;
    }
  }

  let dbUpdated: any = null;
  if (isDbConfigured && db) {
    try {
      const existingRows = await db
        .select()
        .from(schema.smsMessages)
        .where(eq(schema.smsMessages.externalMessageId, params.externalMessageId))
        .limit(1);
      const existing = existingRows[0];

      if (!existing) {
        // Outbound row missing (persist failure at send time): rebuild
        // it from the webhook text + send attempt org/lead instead of
        // an org/lead-less 'Outbound message' placeholder.
        let attemptOrgId: number | null = null;
        let attemptLeadId: number | null = null;
        let attemptPhone: string | null = null;
        try {
          const attemptRows = await db
            .select()
            .from(schema.smsSendAttempts)
            .where(eq(schema.smsSendAttempts.externalMessageId, params.externalMessageId))
            .limit(1);
          if (attemptRows[0]) {
            attemptOrgId = attemptRows[0].organizationId ?? null;
            attemptLeadId = attemptRows[0].leadId ?? null;
            attemptPhone = attemptRows[0].phoneE164 || attemptRows[0].phone || null;
          }
        } catch (attemptErr: any) {
          console.warn(
            '[SMS Delivery Webhook] attempt lookup warning:',
            formatSmsPersistErrorForLog(attemptErr)
          );
        }
        const [inserted] = await db
          .insert(schema.smsMessages)
          .values({
            organizationId: attemptOrgId,
            leadId: attemptLeadId,
            externalMessageId: params.externalMessageId,
            phone: params.phone || attemptPhone || '+10000000000',
            message: params.message?.trim() ? params.message : 'Outbound message',
            direction: 'Outbound',
            status: mappedStatus,
            provider: 'Telnyx Messaging v2',
            errorCode: cleanErrorCode,
            sentAt: now,
            createdAt: now,
            ...(mappedStatus === 'DELIVERED' ? { deliveredAt: now } : {}),
          })
          .returning();
        dbUpdated = inserted || null;
      } else if (
        existing.message === 'Outbound message' &&
        params.message?.trim()
      ) {
        // Repair a placeholder row created by an earlier delivery
        // webhook once a later event carries the real text.
        const existingUpper = String(existing?.status || '').trim().toUpperCase();
        const effectiveStatus =
          existingUpper === 'DELIVERED' && mappedStatus === 'SENT' ? 'DELIVERED' : mappedStatus;
        const [updated] = await db
          .update(schema.smsMessages)
          .set({
            message: params.message,
            status: effectiveStatus,
            ...(params.phone && existing.phone === '+10000000000'
              ? { phone: params.phone }
              : {}),
            ...(cleanErrorCode ? { errorCode: cleanErrorCode } : {}),
            ...(effectiveStatus === 'DELIVERED'
              ? { deliveredAt: existing?.deliveredAt || now }
              : {}),
          })
          .where(eq(schema.smsMessages.externalMessageId, params.externalMessageId))
          .returning();
        dbUpdated = updated || null;
      } else {
        const existingUpper = String(existing?.status || '').trim().toUpperCase();
        const effectiveStatus =
          existingUpper === 'DELIVERED' && mappedStatus === 'SENT' ? 'DELIVERED' : mappedStatus;

        const [updated] = await db
          .update(schema.smsMessages)
          .set({
            status: effectiveStatus,
            ...(cleanErrorCode ? { errorCode: cleanErrorCode } : {}),
            ...(effectiveStatus === 'DELIVERED' ? { deliveredAt: existing?.deliveredAt || now } : {}),
          })
          .where(eq(schema.smsMessages.externalMessageId, params.externalMessageId))
          .returning();
        dbUpdated = updated || null;
      }
    } catch (err: any) {
      console.warn('[SMS Delivery Webhook] DB update warning:', formatSmsPersistErrorForLog(err));
    }
  }

  const runFollowUp = async () => {
    const isTerminalFailure = mappedStatus === 'FAILED' || mappedStatus === 'TIMEOUT';
    const failureLabel =
      mappedStatus === 'TIMEOUT'
        ? `Automatic: SMS delivery timed out (${params.providerStatus}${cleanErrorCode ? `, code ${cleanErrorCode}` : ''})`
        : `Automatic: SMS delivery failed (${params.providerStatus}${cleanErrorCode ? `, code ${cleanErrorCode}` : ''})`;

    if (isTerminalFailure && matchedMemLeadId !== null) {
      await markDbLeadFailSms(matchedMemLeadId, {
        reason: failureLabel,
        externalMessageId: params.externalMessageId,
        timestamp: now,
      }).catch(() => {});
    }
    if (dbUpdated && dbUpdated.leadId) {
      if (mappedStatus === 'DELIVERED') {
        await markDbLeadContacted(dbUpdated.leadId, {
          channel: 'SMS',
          timestamp: now,
        }).catch(() => {});
      } else if (isTerminalFailure) {
        await markDbLeadFailSms(dbUpdated.leadId, {
          reason: failureLabel,
          externalMessageId: params.externalMessageId,
          timestamp: now,
        }).catch(() => {});
      }
    }
  };

  return { updatedSms: dbUpdated || updatedMem, runFollowUp };
}

export async function updateDbSmsDeliveryStatus(params: {
  externalMessageId: string;
  providerStatus: string;
  phone?: string;
  errorCode?: string | null;
  eventType?: string | null;
}) {
  const { updatedSms, runFollowUp } = await updateDbSmsDeliveryStatusFast(params);
  await runFollowUp();
  return updatedSms;
}

export interface LeadUnreadSmsSummary {
  leadDbId: number | null;
  leadId: string;
  unreadCount: number;
  latestMessage: string;
  latestMessageId: number;
  latestAt: string;
  isUnlinked?: boolean;
}

export async function getDbUnreadSmsSummary(
  user: { id: number; role: string; organizationId?: number | null },
  options?: { includeMessages?: boolean; maxMessages?: number; countsOnly?: boolean }
): Promise<{
  unreadByLead: Record<string, LeadUnreadSmsSummary>;
  totalUnread: number;
  unreadMessages?: any[];
}> {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const restricted = isRestrictedSalesRole(user.role);
  const userOrgId = user.organizationId != null ? Number(user.organizationId) : -1;
  const includeMessages = Boolean(options?.includeMessages);
  const countsOnly = Boolean(options?.countsOnly);
  const maxMessages = Math.min(Math.max(Number(options?.maxMessages || 100), 1), 500);

  if (isDbConfigured && db) {
    try {
      const conditions: any[] = [
        sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
      ];

      if (restricted) {
        conditions.push(sql`${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL`);
        conditions.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}`);
        conditions.push(eq(schema.leads.assignedUserId, user.id));
      } else {
        conditions.push(
          sql`((${userOrgId} = 1 AND ${schema.smsMessages.leadId} IS NULL) OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL AND COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}))`
        );
      }

      if (trackingStartedAt && trackingStartedAt.getTime() > 0) {
        conditions.push(
          sql`((${schema.smsReadStates.id} IS NOT NULL AND ${schema.smsReadStates.isRead} = false) OR (${schema.smsReadStates.id} IS NULL AND ${schema.smsMessages.createdAt} > ${trackingStartedAt}))`
        );
      } else {
        conditions.push(
          sql`(${schema.smsReadStates.id} IS NULL OR ${schema.smsReadStates.isRead} = false)`
        );
      }

      const whereClause = and(...conditions);

      if (!includeMessages && countsOnly) {
        const [countRow] = await db
          .select({ totalUnread: sql<number>`COUNT(*)::int` })
          .from(schema.smsMessages)
          .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
          .leftJoin(
            schema.smsReadStates,
            and(
              eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
              eq(schema.smsReadStates.userId, user.id)
            )
          )
          .where(whereClause);

        return {
          unreadByLead: {},
          totalUnread: Number(countRow?.totalUnread || 0),
        };
      }

      if (!includeMessages) {
        // Single COUNT(*) query grouped per lead/unlinked phone, utilizing sms_messages_unread_inbound_idx
        const groupedRows = await db
          .select({
            leadDbId: schema.leads.id,
            leadId: schema.leads.leadId,
            unlinkedPhone: sql<string | null>`CASE WHEN ${schema.leads.id} IS NULL THEN ${schema.smsMessages.phone} ELSE NULL END`,
            unreadCount: sql<number>`COUNT(*)::int`,
            totalUnread: sql<number>`SUM(COUNT(*)) OVER()::int`,
            latestMessageId: sql<number>`MAX(${schema.smsMessages.id})::int`,
            latestAt: sql<Date | null>`MAX(COALESCE(${schema.smsMessages.createdAt}, ${schema.smsMessages.sentAt}))`,
            latestMessage: sql<string | null>`(ARRAY_AGG(${schema.smsMessages.message} ORDER BY COALESCE(${schema.smsMessages.createdAt}, ${schema.smsMessages.sentAt}) DESC NULLS LAST, ${schema.smsMessages.id} DESC))[1]`,
            latestMediaUrls: sql<any>`(ARRAY_AGG(${schema.smsMessages.mediaUrls} ORDER BY COALESCE(${schema.smsMessages.createdAt}, ${schema.smsMessages.sentAt}) DESC NULLS LAST, ${schema.smsMessages.id} DESC))[1]`,
          })
          .from(schema.smsMessages)
          .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
          .leftJoin(
            schema.smsReadStates,
            and(
              eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
              eq(schema.smsReadStates.userId, user.id)
            )
          )
          .where(whereClause)
          .groupBy(
            schema.leads.id,
            schema.leads.leadId,
            sql`CASE WHEN ${schema.leads.id} IS NULL THEN ${schema.smsMessages.phone} ELSE NULL END`
          )
          .orderBy(sql`MAX(COALESCE(${schema.smsMessages.createdAt}, ${schema.smsMessages.sentAt})) DESC NULLS LAST`);

        const unreadByLead: Record<string, LeadUnreadSmsSummary> = {};
        let totalUnread = 0;

        for (const r of groupedRows) {
          if (totalUnread === 0 && r.totalUnread) {
            totalUnread = Number(r.totalUnread || 0);
          }
          const isUnlinked = !r.leadDbId;
          const syntheticLeadId = resolveSmsSyntheticLeadId(r.leadId, r.unlinkedPhone);
          const mediaUrls = normalizeSmsMediaList(r.latestMediaUrls);
          const displaySnippet = r.latestMessage || formatMmsPreviewText('', mediaUrls);
          const ts = r.latestAt ? new Date(r.latestAt).toISOString() : new Date().toISOString();
          const existing = unreadByLead[syntheticLeadId];
          if (!existing) {
            unreadByLead[syntheticLeadId] = {
              leadDbId: r.leadDbId ?? null,
              leadId: syntheticLeadId,
              unreadCount: Number(r.unreadCount || 0),
              latestMessage: displaySnippet,
              latestMessageId: Number(r.latestMessageId || 0),
              latestAt: ts,
              ...(isUnlinked ? { isUnlinked: true } : {}),
            };
          } else {
            existing.unreadCount += Number(r.unreadCount || 0);
          }
        }

        return { unreadByLead, totalUnread };
      }

      const rows = await db
        .select({
          smsId: schema.smsMessages.id,
          leadDbId: schema.leads.id,
          leadId: schema.leads.leadId,
          businessName: schema.leads.businessName,
          contactName: schema.leads.contactName,
          phone: schema.smsMessages.phone,
          message: schema.smsMessages.message,
          mediaUrls: schema.smsMessages.mediaUrls,
          direction: schema.smsMessages.direction,
          status: schema.smsMessages.status,
          externalMessageId: schema.smsMessages.externalMessageId,
          sentAt: schema.smsMessages.sentAt,
          createdAt: schema.smsMessages.createdAt,
        })
        .from(schema.smsMessages)
        .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
        .leftJoin(
          schema.smsReadStates,
          and(
            eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
            eq(schema.smsReadStates.userId, user.id)
          )
        )
        .where(whereClause)
        .orderBy(
          sql`COALESCE(${schema.smsMessages.createdAt}, ${schema.smsMessages.sentAt}) DESC NULLS LAST`,
          desc(schema.smsMessages.id)
        );

      const unreadByLead: Record<string, LeadUnreadSmsSummary> = {};
      const unreadMessages: any[] = [];
      let totalUnread = 0;

      for (const r of rows) {
        totalUnread += 1;
        const isUnlinked = !r.leadDbId;
        const syntheticLeadId = resolveSmsSyntheticLeadId(r.leadId, r.phone);
        const mediaUrls = normalizeSmsMediaList(r.mediaUrls);
        const displaySnippet = r.message || formatMmsPreviewText('', mediaUrls);
        const existing = unreadByLead[syntheticLeadId];
        const ts = r.createdAt ? new Date(r.createdAt).toISOString() : new Date().toISOString();
        if (!existing) {
          unreadByLead[syntheticLeadId] = {
            leadDbId: r.leadDbId ?? null,
            leadId: syntheticLeadId,
            unreadCount: 1,
            latestMessage: displaySnippet,
            latestMessageId: r.smsId,
            latestAt: ts,
            ...(isUnlinked ? { isUnlinked: true } : {}),
          };
        } else {
          existing.unreadCount += 1;
        }
        if (unreadMessages.length < maxMessages) {
          unreadMessages.push({
            id: r.smsId,
            leadDbId: r.leadDbId ?? null,
            leadId: syntheticLeadId,
            businessName: r.businessName || (isUnlinked ? r.phone || 'Unknown Number' : undefined),
            contactName: r.contactName || undefined,
            isUnlinked,
            phone: r.phone || '',
            message: r.message || '',
            ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
            direction: r.direction || 'Inbound',
            status: r.status || 'RECEIVED',
            externalMessageId: r.externalMessageId || undefined,
            sentAt: r.sentAt ? new Date(r.sentAt).toISOString() : ts,
            createdAt: ts,
            isRead: false,
            readAt: null,
          });
        }
      }

      return { unreadByLead, totalUnread, unreadMessages };
    } catch (error: any) {
      console.error('[Unread SMS] Summary query failed:', error?.message);
      throw error;
    }
  }

  // In-memory parity
  const unreadByLead: Record<string, LeadUnreadSmsSummary> = {};
  const unreadMessages: any[] = [];
  let totalUnread = 0;

  const memLeadByLast10 = new Map<string, (typeof inMemoryLeads)[number]>();
  for (const l of inMemoryLeads) {
    if (!l || l.deletedAt) continue;
    const l10 = getPhoneLast10(l.phoneE164 || l.phone || l.normalizedPhone);
    if (l10 && !memLeadByLast10.has(l10)) memLeadByLast10.set(l10, l);
  }

  const pushMemUnread = (
    m: any,
    syntheticLeadId: string,
    leadDbId: number | null,
    businessName: string | undefined,
    contactName: string | undefined,
    fallbackPhone: string,
    isUnlinked: boolean
  ) => {
    const readRow = inMemorySmsReadStates.find(
      (rs) => rs.smsMessageId === m.id && rs.userId === user.id
    );
    const isRead = readRow ? readRow.isRead : false;
    if (isRead) return;

    totalUnread += 1;
    const mediaUrls = normalizeSmsMediaList(m.mediaUrls);
    const displaySnippet = m.message || formatMmsPreviewText('', mediaUrls);
    const ts = m.createdAt ? new Date(m.createdAt).toISOString() : new Date().toISOString();
    if (!unreadByLead[syntheticLeadId]) {
      unreadByLead[syntheticLeadId] = {
        leadDbId,
        leadId: syntheticLeadId,
        unreadCount: 1,
        latestMessage: displaySnippet,
        latestMessageId: m.id,
        latestAt: ts,
        ...(isUnlinked ? { isUnlinked: true } : {}),
      };
    } else {
      unreadByLead[syntheticLeadId].unreadCount += 1;
    }
    if (includeMessages) {
      unreadMessages.push({
        id: m.id,
        leadDbId,
        leadId: syntheticLeadId,
        businessName: businessName || (isUnlinked ? fallbackPhone || 'Unknown Number' : undefined),
        contactName,
        isUnlinked,
        phone: m.phone || fallbackPhone || '',
        message: m.message || '',
        ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
        direction: m.direction || 'Inbound',
        status: m.status || 'RECEIVED',
        provider: m.provider || 'Telnyx Inbound Webhook',
        externalMessageId: m.externalMessageId || undefined,
        sentAt: m.sentAt ? new Date(m.sentAt).toISOString() : ts,
        createdAt: ts,
        isRead: false,
        readAt: null,
      });
    }
  };

  for (const l of inMemoryLeads) {
    if (!canUserAccessLead(user, l)) continue;
    const inboundMsgs = (l.sms || [])
      .filter((m: any) => String(m.direction).toLowerCase() === 'inbound')
      .sort((a: any, b: any) => {
        const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        return diff !== 0 ? diff : Number(b.id) - Number(a.id);
      });

    for (const m of inboundMsgs) {
      pushMemUnread(m, l.leadId, l.id, l.businessName || undefined, l.contactName || undefined, l.phone || '', false);
    }
  }

  const sortedOrphans = inMemoryOrphanSms
    .filter((m: any) => String(m.direction).toLowerCase() === 'inbound')
    .sort((a: any, b: any) => {
      const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      return diff !== 0 ? diff : Number(b.id) - Number(a.id);
    });

  for (const m of sortedOrphans) {
    const o10 = getPhoneLast10(m.phone);
    const matchedLead = o10 ? memLeadByLast10.get(o10) : undefined;
    if (matchedLead) {
      if (!canUserAccessLead(user, matchedLead)) continue;
      pushMemUnread(
        m,
        matchedLead.leadId,
        matchedLead.id,
        matchedLead.businessName || undefined,
        matchedLead.contactName || undefined,
        matchedLead.phone || '',
        false
      );
    } else if (!restricted) {
      const syntheticId = resolveSmsSyntheticLeadId(null, m.phone);
      pushMemUnread(m, syntheticId, null, undefined, undefined, m.phone || '', true);
    }
  }

  if (includeMessages) {
    unreadMessages.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return { unreadByLead, totalUnread, unreadMessages: unreadMessages.slice(0, maxMessages) };
  }

  return { unreadByLead, totalUnread };
}

export async function getDbLeadUnreadSms(
  user: { id: number; role: string; organizationId?: number | null },
  leadIdentifier: string | number
) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  let lead = !isUnlinkedLeadRef(leadIdentifier) ? await getDbLeadById(leadIdentifier) : null;
  const unlinkedLast10 = extractPhoneLast10FromUnlinkedRef(leadIdentifier);
  if ((!lead || lead.deletedAt) && unlinkedLast10) {
    lead = await findLeadByPhone(unlinkedLast10, user.organizationId);
  }

  if (!lead || lead.deletedAt) {
    if (!isUnlinkedLeadRef(leadIdentifier) || !unlinkedLast10) {
      return { status: 'not_found' as const };
    }
    if (isRestrictedSalesRole(user.role)) {
      return { status: 'forbidden' as const };
    }
    const syntheticId = `unlinked:${unlinkedLast10}`;

    if (isDbConfigured && db) {
      const conditions: any[] = [
        sql`${schema.smsMessages.leadId} IS NULL`,
        sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${unlinkedLast10})`,
        sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
      ];
      if (trackingStartedAt && trackingStartedAt.getTime() > 0) {
        conditions.push(
          sql`((${schema.smsReadStates.id} IS NOT NULL AND ${schema.smsReadStates.isRead} = false) OR (${schema.smsReadStates.id} IS NULL AND ${schema.smsMessages.createdAt} > ${trackingStartedAt}))`
        );
      } else {
        conditions.push(
          sql`(${schema.smsReadStates.id} IS NULL OR ${schema.smsReadStates.isRead} = false)`
        );
      }

      const rows = await db
        .select({
          id: schema.smsMessages.id,
          leadDbId: schema.smsMessages.leadId,
          phone: schema.smsMessages.phone,
          message: schema.smsMessages.message,
          mediaUrls: schema.smsMessages.mediaUrls,
          externalMessageId: schema.smsMessages.externalMessageId,
          createdAt: schema.smsMessages.createdAt,
        })
        .from(schema.smsMessages)
        .leftJoin(
          schema.smsReadStates,
          and(
            eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
            eq(schema.smsReadStates.userId, user.id)
          )
        )
        .where(and(...conditions))
        .orderBy(
          sql`COALESCE(${schema.smsMessages.createdAt}, ${schema.smsMessages.sentAt}) DESC NULLS LAST`,
          desc(schema.smsMessages.id)
        );

      return {
        status: 'ok' as const,
        leadDbId: null,
        leadId: syntheticId,
        unreadCount: rows.length,
        messages: rows.map((r) => {
          const mediaUrls = normalizeSmsMediaList(r.mediaUrls);
          return {
            ...r,
            ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
            leadId: syntheticId,
          };
        }),
      };
    }

    const unread = inMemoryOrphanSms
      .filter((m: any) => {
        if (String(m.direction).toLowerCase() !== 'inbound') return false;
        if (getPhoneLast10(m.phone) !== unlinkedLast10) return false;
        const rs = inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id);
        return !(rs && rs.isRead);
      })
      .map((m: any) => {
        const mediaUrls = normalizeSmsMediaList(m.mediaUrls);
        return {
          id: m.id,
          leadDbId: null,
          leadId: syntheticId,
          phone: m.phone,
          message: m.message,
          ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
          externalMessageId: m.externalMessageId,
          createdAt: m.createdAt,
        };
      });

    return {
      status: 'ok' as const,
      leadDbId: null,
      leadId: syntheticId,
      unreadCount: unread.length,
      messages: unread,
    };
  }

  if (!canUserAccessLead(user, lead)) {
    return { status: 'forbidden' as const };
  }

  if (isDbConfigured && db) {
    const conditions: any[] = [
      eq(schema.smsMessages.leadId, lead.id),
      sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
    ];
    if (trackingStartedAt && trackingStartedAt.getTime() > 0) {
      conditions.push(
        sql`((${schema.smsReadStates.id} IS NOT NULL AND ${schema.smsReadStates.isRead} = false) OR (${schema.smsReadStates.id} IS NULL AND ${schema.smsMessages.createdAt} > ${trackingStartedAt}))`
      );
    } else {
      conditions.push(
        sql`(${schema.smsReadStates.id} IS NULL OR ${schema.smsReadStates.isRead} = false)`
      );
    }

    const rows = await db
      .select({
        id: schema.smsMessages.id,
        leadDbId: schema.smsMessages.leadId,
        phone: schema.smsMessages.phone,
        message: schema.smsMessages.message,
        mediaUrls: schema.smsMessages.mediaUrls,
        externalMessageId: schema.smsMessages.externalMessageId,
        createdAt: schema.smsMessages.createdAt,
      })
      .from(schema.smsMessages)
      .leftJoin(
        schema.smsReadStates,
        and(
          eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
          eq(schema.smsReadStates.userId, user.id)
        )
      )
      .where(and(...conditions))
      .orderBy(
        sql`COALESCE(${schema.smsMessages.createdAt}, ${schema.smsMessages.sentAt}) DESC NULLS LAST`,
        desc(schema.smsMessages.id)
      );

    return {
      status: 'ok' as const,
      leadDbId: lead.id,
      leadId: lead.leadId,
      unreadCount: rows.length,
      messages: rows.map((r) => {
        const mediaUrls = normalizeSmsMediaList(r.mediaUrls);
        return {
          ...r,
          ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
          leadId: lead.leadId,
        };
      }),
    };
  }

  const unread = (lead.sms || [])
    .filter((m: any) => {
      if (String(m.direction).toLowerCase() !== 'inbound') return false;
      const rs = inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id);
      return !(rs && rs.isRead);
    })
    .map((m: any) => {
      const mediaUrls = normalizeSmsMediaList(m.mediaUrls);
      return {
        id: m.id,
        leadDbId: lead.id,
        leadId: lead.leadId,
        phone: m.phone,
        message: m.message,
        ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
        externalMessageId: m.externalMessageId,
        createdAt: m.createdAt,
      };
    });

  return {
    status: 'ok' as const,
    leadDbId: lead.id,
    leadId: lead.leadId,
    unreadCount: unread.length,
    messages: unread,
  };
}

export async function getDbSmsMessageForUser(
  user: { id: number; role: string; organizationId?: number | null },
  smsMessageId: number
) {
  await ensureSmsReadStatesInitialized();
  if (!Number.isInteger(smsMessageId) || smsMessageId <= 0) {
    return { status: 'not_found' as const };
  }

  if (isDbConfigured && db) {
    const rows = await db
      .select({
        id: schema.smsMessages.id,
        leadId: schema.smsMessages.leadId,
        mediaUrls: schema.smsMessages.mediaUrls,
        leadDbId: schema.leads.id,
        leadOrganizationId: schema.leads.organizationId,
        assignedUserId: schema.leads.assignedUserId,
        deletedAt: schema.leads.deletedAt,
      })
      .from(schema.smsMessages)
      .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
      .where(eq(schema.smsMessages.id, smsMessageId))
      .limit(1);

    const row = rows[0];
    if (!row) {
      return { status: 'not_found' as const };
    }
    if (row.leadId !== null) {
      if (!row.leadDbId || row.deletedAt) {
        return { status: 'not_found' as const };
      }
      if (
        !canUserAccessLead(user, {
          assignedUserId: row.assignedUserId,
          organizationId: row.leadOrganizationId,
        })
      ) {
        return { status: 'forbidden' as const };
      }
    } else if (isRestrictedSalesRole(user.role)) {
      return { status: 'forbidden' as const };
    }
    return {
      status: 'ok' as const,
      smsId: row.id,
      leadDbId: row.leadId ?? null,
      mediaUrls: normalizeSmsMediaList(row.mediaUrls),
    };
  }

  for (const l of inMemoryLeads) {
    if (l.deletedAt) continue;
    const match = (l.sms || []).find((m: any) => Number(m.id) === smsMessageId);
    if (match) {
      if (!canUserAccessLead(user, l)) {
        return { status: 'forbidden' as const };
      }
      return {
        status: 'ok' as const,
        smsId: match.id,
        leadDbId: l.id,
        mediaUrls: normalizeSmsMediaList(match.mediaUrls),
      };
    }
  }

  const orphanMatch = inMemoryOrphanSms.find((m: any) => Number(m.id) === smsMessageId);
  if (orphanMatch) {
    if (isRestrictedSalesRole(user.role)) {
      return { status: 'forbidden' as const };
    }
    return {
      status: 'ok' as const,
      smsId: orphanMatch.id,
      leadDbId: null,
      mediaUrls: normalizeSmsMediaList(orphanMatch.mediaUrls),
    };
  }

  return { status: 'not_found' as const };
}

export async function markDbSmsMessagesAsRead(params: {
  user: { id: number; role: string; organizationId?: number | null };
  leadIdentifier?: string | number;
  phone?: string;
  messageIds?: number[];
  isRead?: boolean;
}) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const hasLeadId =
    params.leadIdentifier !== undefined &&
    params.leadIdentifier !== null &&
    String(params.leadIdentifier).trim() !== '';
  const unlinkedRefLast10 = extractPhoneLast10FromUnlinkedRef(params.leadIdentifier);
  let lead =
    hasLeadId && !isUnlinkedLeadRef(params.leadIdentifier)
      ? await getDbLeadById(params.leadIdentifier!)
      : null;
  if ((!lead || lead.deletedAt) && (params.phone || unlinkedRefLast10)) {
    lead = await findLeadByPhone(
      params.phone || unlinkedRefLast10 || '',
      params.user.organizationId
    );
  }

  const targetIsRead = params.isRead !== undefined ? Boolean(params.isRead) : true;
  const messageIdFilter =
    Array.isArray(params.messageIds) && params.messageIds.length > 0
      ? params.messageIds.filter((id) => Number.isInteger(id) && id > 0)
      : undefined;

  const last10 =
    getPhoneLast10(lead?.phoneE164 || lead?.phone || params.phone) || unlinkedRefLast10;
  const restricted = isRestrictedSalesRole(params.user.role);
  const userOrgId = params.user.organizationId != null ? Number(params.user.organizationId) : -1;

  if ((!lead || lead.deletedAt) && !last10 && (!messageIdFilter || messageIdFilter.length === 0)) {
    return { status: 'not_found' as const };
  }
  if (lead && !lead.deletedAt && !canUserAccessLead(params.user, lead)) {
    return { status: 'forbidden' as const };
  }
  if ((!lead || lead.deletedAt) && restricted && (!messageIdFilter || messageIdFilter.length === 0)) {
    return { status: 'forbidden' as const };
  }

  const now = new Date();
  const targetReadAt = targetIsRead ? now : null;

  if (isDbConfigured && db) {
    const result = await db.transaction(async (tx) => {
      const targetOrConditions: any[] = [];
      if (!targetIsRead && messageIdFilter && messageIdFilter.length > 0) {
        targetOrConditions.push(inArray(schema.smsMessages.id, messageIdFilter));
      } else {
        if (lead && !lead.deletedAt) {
          targetOrConditions.push(eq(schema.smsMessages.leadId, lead.id));
        }
        if (last10) {
          targetOrConditions.push(
            sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10})`
          );
        }
        if (messageIdFilter && messageIdFilter.length > 0) {
          targetOrConditions.push(inArray(schema.smsMessages.id, messageIdFilter));
        }
      }

      const targetConditions: any[] = [
        sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
      ];
      if (targetOrConditions.length === 1) {
        targetConditions.push(targetOrConditions[0]);
      } else if (targetOrConditions.length > 1) {
        targetConditions.push(or(...targetOrConditions));
      }
      if (restricted) {
        targetConditions.push(sql`${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL`);
        targetConditions.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}`);
        targetConditions.push(eq(schema.leads.assignedUserId, params.user.id));
      } else {
        targetConditions.push(
          sql`((${userOrgId} = 1 AND ${schema.smsMessages.leadId} IS NULL) OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL AND COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}))`
        );
      }

      const targetMessages = await tx
        .select({
          id: schema.smsMessages.id,
          leadId: schema.smsMessages.leadId,
        })
        .from(schema.smsMessages)
        .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
        .where(and(...targetConditions));

      if (targetMessages.length > 0) {
        await tx
          .insert(schema.smsReadStates)
          .values(
            targetMessages.map((m) => ({
              organizationId: userOrgId > 0 ? userOrgId : 1,
              smsMessageId: m.id,
              leadId: m.leadId ?? null,
              userId: params.user.id,
              isRead: targetIsRead,
              readAt: targetReadAt,
              createdAt: now,
            }))
          )
          .onConflictDoUpdate({
            target: [schema.smsReadStates.smsMessageId, schema.smsReadStates.userId],
            set: {
              isRead: targetIsRead,
              readAt: targetReadAt,
            },
          });
      }

      let remainingCount = 0;
      if ((lead && !lead.deletedAt) || (last10 && !restricted)) {
        const remainingScope =
          lead && !lead.deletedAt
            ? last10
              ? or(
                  eq(schema.smsMessages.leadId, lead.id),
                  sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10})`
                )
              : eq(schema.smsMessages.leadId, lead.id)
            : and(
                sql`${schema.smsMessages.leadId} IS NULL`,
                sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10})`
              );

        const remainingConditions: any[] = [
          remainingScope,
          sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
        ];
        if (trackingStartedAt && trackingStartedAt.getTime() > 0) {
          remainingConditions.push(
            sql`((${schema.smsReadStates.id} IS NOT NULL AND ${schema.smsReadStates.isRead} = false) OR (${schema.smsReadStates.id} IS NULL AND ${schema.smsMessages.createdAt} > ${trackingStartedAt}))`
          );
        } else {
          remainingConditions.push(
            sql`(${schema.smsReadStates.id} IS NULL OR ${schema.smsReadStates.isRead} = false)`
          );
        }

        const remaining = await tx
          .select({ id: schema.smsMessages.id })
          .from(schema.smsMessages)
          .leftJoin(
            schema.smsReadStates,
            and(
              eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
              eq(schema.smsReadStates.userId, params.user.id)
            )
          )
          .where(and(...remainingConditions));
        remainingCount = remaining.length;
      }

      return {
        markedCount: targetMessages.length,
        unreadCount: remainingCount,
      };
    });

    return {
      status: 'ok' as const,
      leadDbId: lead?.id ?? null,
      leadId:
        lead?.leadId ??
        (hasLeadId
          ? String(params.leadIdentifier)
          : last10
          ? `unlinked:${last10}`
          : ''),
      isRead: targetIsRead,
      markedCount: result.markedCount,
      unreadCount: result.unreadCount,
    };
  }

  // In-memory transactional equivalent
  const matchedMessages: Array<{ id: number; leadId: number | null }> = [];
  for (const l of inMemoryLeads) {
    if (l.deletedAt) continue;
    if (!canUserAccessLead(params.user, l)) continue;
    for (const m of l.sms || []) {
      if (String(m.direction).toLowerCase() !== 'inbound') continue;
      const matchesLead = Boolean(lead && l.id === lead.id);
      const matchesPhone = Boolean(last10 && getPhoneLast10(m.phone) === last10);
      const matchesId = Boolean(messageIdFilter && messageIdFilter.includes(Number(m.id)));
      if (matchesLead || matchesPhone || matchesId) {
        matchedMessages.push({ id: Number(m.id), leadId: l.id });
      }
    }
  }
  if (!restricted) {
    for (const m of inMemoryOrphanSms) {
      if (String(m.direction).toLowerCase() !== 'inbound') continue;
      const matchesPhone = Boolean(last10 && getPhoneLast10(m.phone) === last10);
      const matchesId = Boolean(messageIdFilter && messageIdFilter.includes(Number(m.id)));
      if (matchesPhone || matchesId) {
        matchedMessages.push({ id: Number(m.id), leadId: null });
      }
    }
  }

  for (const m of matchedMessages) {
    const existing = inMemorySmsReadStates.find(
      (rs) => rs.smsMessageId === m.id && rs.userId === params.user.id
    );
    if (existing) {
      existing.isRead = targetIsRead;
      existing.readAt = targetReadAt;
    } else {
      inMemorySmsReadStates.push({
        id: repoState.nextInMemorySmsReadStateId++,
        smsMessageId: m.id,
        leadId: m.leadId,
        userId: params.user.id,
        isRead: targetIsRead,
        readAt: targetReadAt,
        createdAt: now,
      });
    }
  }

  let remainingUnread = 0;
  if (lead) {
    remainingUnread = (lead.sms || []).filter((m: any) => {
      if (String(m.direction).toLowerCase() !== 'inbound') return false;
      const rs = inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === params.user.id);
      return !(rs && rs.isRead);
    }).length;
  } else if (last10 && !restricted) {
    remainingUnread = inMemoryOrphanSms.filter((m: any) => {
      if (String(m.direction).toLowerCase() !== 'inbound') return false;
      if (getPhoneLast10(m.phone) !== last10) return false;
      const rs = inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === params.user.id);
      return !(rs && rs.isRead);
    }).length;
  }

  return {
    status: 'ok' as const,
    leadDbId: lead?.id ?? null,
    leadId:
      lead?.leadId ??
      (hasLeadId
        ? String(params.leadIdentifier)
        : last10
        ? `unlinked:${last10}`
        : ''),
    isRead: targetIsRead,
    markedCount: matchedMessages.length,
    unreadCount: remainingUnread,
  };
}

export async function markDbSingleSmsMessageAsRead(
  user: { id: number; role: string; organizationId?: number | null },
  smsMessageId: number
) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  if (!Number.isInteger(smsMessageId) || smsMessageId <= 0) {
    return { status: 'not_found' as const };
  }

  const restricted = isRestrictedSalesRole(user.role);
  const now = new Date();

  if (isDbConfigured && db) {
    const rows = await db
      .select({
        id: schema.smsMessages.id,
        leadId: schema.smsMessages.leadId,
        phone: schema.smsMessages.phone,
        direction: schema.smsMessages.direction,
        leadDbId: schema.leads.id,
        publicLeadId: schema.leads.leadId,
        leadOrganizationId: schema.leads.organizationId,
        assignedUserId: schema.leads.assignedUserId,
        deletedAt: schema.leads.deletedAt,
      })
      .from(schema.smsMessages)
      .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
      .where(eq(schema.smsMessages.id, smsMessageId))
      .limit(1);

    const target = rows[0];
    if (!target) {
      return { status: 'not_found' as const };
    }
    if (target.leadId !== null) {
      if (!target.leadDbId || target.deletedAt) {
        return { status: 'not_found' as const };
      }
      if (
        !canUserAccessLead(user, {
          assignedUserId: target.assignedUserId,
          organizationId: target.leadOrganizationId,
        })
      ) {
        return { status: 'forbidden' as const };
      }
    } else if (restricted) {
      return { status: 'forbidden' as const };
    }

    await db
      .insert(schema.smsReadStates)
      .values({
        organizationId: user.organizationId != null ? Number(user.organizationId) : 1,
        smsMessageId: target.id,
        leadId: target.leadId ?? null,
        userId: user.id,
        isRead: true,
        readAt: now,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: [schema.smsReadStates.smsMessageId, schema.smsReadStates.userId],
        set: {
          isRead: true,
          readAt: now,
        },
      });

    const targetLast10 = getPhoneLast10(target.phone);
    const remainingScope =
      target.leadId !== null
        ? eq(schema.smsMessages.leadId, target.leadId)
        : targetLast10
        ? and(
            sql`${schema.smsMessages.leadId} IS NULL`,
            sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${targetLast10})`
          )
        : eq(schema.smsMessages.id, target.id);

    const remainingConditions: any[] = [
      remainingScope,
      sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
    ];
    if (trackingStartedAt && trackingStartedAt.getTime() > 0) {
      remainingConditions.push(
        sql`((${schema.smsReadStates.id} IS NOT NULL AND ${schema.smsReadStates.isRead} = false) OR (${schema.smsReadStates.id} IS NULL AND ${schema.smsMessages.createdAt} > ${trackingStartedAt}))`
      );
    } else {
      remainingConditions.push(
        sql`(${schema.smsReadStates.id} IS NULL OR ${schema.smsReadStates.isRead} = false)`
      );
    }

    const remaining = await db
      .select({ id: schema.smsMessages.id })
      .from(schema.smsMessages)
      .leftJoin(
        schema.smsReadStates,
        and(
          eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
          eq(schema.smsReadStates.userId, user.id)
        )
      )
      .where(and(...remainingConditions));

    return {
      status: 'ok' as const,
      smsMessageId: target.id,
      leadDbId: target.leadId ?? null,
      leadId: resolveSmsSyntheticLeadId(target.publicLeadId, target.phone),
      unreadCount: remaining.length,
    };
  }

  let matchedLead: (typeof inMemoryLeads)[number] | null = null;
  let matchedMsg: any = null;
  for (const l of inMemoryLeads) {
    if (l.deletedAt) continue;
    const found = (l.sms || []).find((m: any) => Number(m.id) === smsMessageId);
    if (found) {
      matchedLead = l;
      matchedMsg = found;
      break;
    }
  }
  if (!matchedMsg) {
    const orphanFound = inMemoryOrphanSms.find((m: any) => Number(m.id) === smsMessageId);
    if (!orphanFound) {
      return { status: 'not_found' as const };
    }
    if (restricted) {
      return { status: 'forbidden' as const };
    }
    const existing = inMemorySmsReadStates.find(
      (rs) => rs.smsMessageId === smsMessageId && rs.userId === user.id
    );
    if (existing) {
      existing.isRead = true;
      existing.readAt = now;
    } else {
      inMemorySmsReadStates.push({
        id: repoState.nextInMemorySmsReadStateId++,
        smsMessageId,
        leadId: null,
        userId: user.id,
        isRead: true,
        readAt: now,
        createdAt: now,
      });
    }
    const targetLast10 = getPhoneLast10(orphanFound.phone);
    const remainingUnread = inMemoryOrphanSms.filter((m: any) => {
      if (String(m.direction).toLowerCase() !== 'inbound') return false;
      if (targetLast10 && getPhoneLast10(m.phone) !== targetLast10) return false;
      const rs = inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id);
      return !(rs && rs.isRead);
    }).length;
    return {
      status: 'ok' as const,
      smsMessageId,
      leadDbId: null,
      leadId: resolveSmsSyntheticLeadId(null, orphanFound.phone),
      unreadCount: remainingUnread,
    };
  }
  if (!matchedLead) {
    return { status: 'not_found' as const };
  }
  if (!canUserAccessLead(user, matchedLead)) {
    return { status: 'forbidden' as const };
  }

  const existing = inMemorySmsReadStates.find(
    (rs) => rs.smsMessageId === smsMessageId && rs.userId === user.id
  );
  if (existing) {
    existing.isRead = true;
    existing.readAt = now;
  } else {
    inMemorySmsReadStates.push({
      id: repoState.nextInMemorySmsReadStateId++,
      smsMessageId,
      leadId: matchedLead.id,
      userId: user.id,
      isRead: true,
      readAt: now,
      createdAt: now,
    });
  }

  const remainingUnread = (matchedLead.sms || []).filter((m: any) => {
    if (String(m.direction).toLowerCase() !== 'inbound') return false;
    const rs = inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id);
    return !(rs && rs.isRead);
  }).length;

  return {
    status: 'ok' as const,
    smsMessageId,
    leadDbId: matchedLead.id,
    leadId: matchedLead.leadId,
    unreadCount: remainingUnread,
  };
}

export async function markDbAllSmsMessagesAsRead(user: {
  id: number;
  role: string;
  organizationId?: number | null;
}) {
  await ensureSmsReadStatesInitialized();
  const restricted = isRestrictedSalesRole(user.role);
  const userOrgId = user.organizationId != null ? Number(user.organizationId) : -1;
  const now = new Date();

  if (isDbConfigured && db) {
    const conditions: any[] = [
      sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
      sql`(${schema.smsReadStates.id} IS NULL OR ${schema.smsReadStates.isRead} = false)`,
    ];
    if (restricted) {
      conditions.push(sql`${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL`);
      conditions.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}`);
      conditions.push(eq(schema.leads.assignedUserId, user.id));
    } else {
      conditions.push(
        sql`((${userOrgId} = 1 AND ${schema.smsMessages.leadId} IS NULL) OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL AND COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}))`
      );
    }

    const unreadRows = await db
      .select({
        id: schema.smsMessages.id,
        leadId: schema.smsMessages.leadId,
      })
      .from(schema.smsMessages)
      .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
      .leftJoin(
        schema.smsReadStates,
        and(
          eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
          eq(schema.smsReadStates.userId, user.id)
        )
      )
      .where(and(...conditions));

    if (unreadRows.length > 0) {
      await db
        .insert(schema.smsReadStates)
        .values(
          unreadRows.map((m) => ({
            organizationId: userOrgId > 0 ? userOrgId : 1,
            smsMessageId: m.id,
            leadId: m.leadId ?? null,
            userId: user.id,
            isRead: true,
            readAt: now,
            createdAt: now,
          }))
        )
        .onConflictDoUpdate({
          target: [schema.smsReadStates.smsMessageId, schema.smsReadStates.userId],
          set: {
            isRead: true,
            readAt: now,
          },
        });
    }

    return {
      status: 'ok' as const,
      markedCount: unreadRows.length,
      unreadCount: 0,
    };
  }

  let markedCount = 0;
  for (const l of inMemoryLeads) {
    if (l.deletedAt || !canUserAccessLead(user, l)) continue;
    for (const m of l.sms || []) {
      if (String(m.direction).toLowerCase() !== 'inbound') continue;
      const existing = inMemorySmsReadStates.find(
        (rs) => rs.smsMessageId === m.id && rs.userId === user.id
      );
      if (existing) {
        if (!existing.isRead) {
          existing.isRead = true;
          existing.readAt = now;
          markedCount += 1;
        }
      } else {
        inMemorySmsReadStates.push({
          id: repoState.nextInMemorySmsReadStateId++,
          smsMessageId: m.id,
          leadId: l.id,
          userId: user.id,
          isRead: true,
          readAt: now,
          createdAt: now,
        });
        markedCount += 1;
      }
    }
  }

  if (!restricted) {
    for (const m of inMemoryOrphanSms) {
      if (String(m.direction).toLowerCase() !== 'inbound') continue;
      const existing = inMemorySmsReadStates.find(
        (rs) => rs.smsMessageId === m.id && rs.userId === user.id
      );
      if (existing) {
        if (!existing.isRead) {
          existing.isRead = true;
          existing.readAt = now;
          markedCount += 1;
        }
      } else {
        inMemorySmsReadStates.push({
          id: repoState.nextInMemorySmsReadStateId++,
          smsMessageId: m.id,
          leadId: null,
          userId: user.id,
          isRead: true,
          readAt: now,
          createdAt: now,
        });
        markedCount += 1;
      }
    }
  }

  return {
    status: 'ok' as const,
    markedCount,
    unreadCount: 0,
  };
}

export async function getDbInboundSms(
  since?: string,
  options?: { user?: { id: number; role: string; organizationId?: number | null }; leadIdentifier?: string | number }
) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const sinceDate = since ? new Date(since) : null;
  const validSince = sinceDate && !isNaN(sinceDate.getTime()) ? sinceDate : null;
  const user = options?.user;
  const restricted = user ? isRestrictedSalesRole(user.role) : false;
  const userOrgId = user?.organizationId != null ? Number(user.organizationId) : undefined;
  if (user && (userOrgId === undefined || !Number.isInteger(userOrgId) || userOrgId <= 0)) {
    return [];
  }

  let targetLeadDbId: number | null = null;
  let targetUnlinkedLast10: string | null = null;
  if (options?.leadIdentifier !== undefined && options.leadIdentifier !== '') {
    if (isUnlinkedLeadRef(options.leadIdentifier)) {
      if (restricted) return [];
      targetUnlinkedLast10 = extractPhoneLast10FromUnlinkedRef(options.leadIdentifier);
      if (!targetUnlinkedLast10) return [];
    } else {
      const targetLead = await getDbLeadById(options.leadIdentifier);
      if (!targetLead || targetLead.deletedAt) return [];
      if (user && !canUserAccessLead(user, targetLead)) return [];
      targetLeadDbId = targetLead.id;
    }
  }

  if (isDbConfigured && db) {
    try {
      const conditions: any[] = [
        sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
      ];
      if (validSince) {
        conditions.push(sql`${schema.smsMessages.createdAt} > ${validSince}`);
      }
      if (restricted && user) {
        conditions.push(sql`${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL`);
        if (userOrgId !== undefined) {
          conditions.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}`);
        }
        conditions.push(eq(schema.leads.assignedUserId, user.id));
      } else if (userOrgId !== undefined) {
        conditions.push(
sql`(${schema.smsMessages.organizationId} = ${userOrgId} OR (${userOrgId} = 1 AND ${schema.smsMessages.leadId} IS NULL AND ${schema.smsMessages.organizationId} IS NULL) OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL AND COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}))`
        );
      } else {
        conditions.push(
          sql`(${schema.smsMessages.leadId} IS NULL OR ${schema.leads.id} IS NULL OR ${schema.leads.deletedAt} IS NULL)`
        );
      }
      if (targetLeadDbId !== null) {
        conditions.push(eq(schema.smsMessages.leadId, targetLeadDbId));
      } else if (targetUnlinkedLast10) {
        conditions.push(sql`${schema.smsMessages.leadId} IS NULL`);
        conditions.push(
          sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${targetUnlinkedLast10})`
        );
      }

      if (user) {
        const rows = await db
          .select({
            id: schema.smsMessages.id,
            leadDbId: schema.leads.id,
            leadId: schema.leads.leadId,
            businessName: schema.leads.businessName,
            contactName: schema.leads.contactName,
            phone: schema.smsMessages.phone,
            message: schema.smsMessages.message,
            mediaUrls: schema.smsMessages.mediaUrls,
            direction: schema.smsMessages.direction,
            status: schema.smsMessages.status,
            provider: schema.smsMessages.provider,
            externalMessageId: schema.smsMessages.externalMessageId,
            createdAt: schema.smsMessages.createdAt,
            readStateIsRead: schema.smsReadStates.isRead,
            readStateReadAt: schema.smsReadStates.readAt,
          })
          .from(schema.smsMessages)
          .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
          .leftJoin(
            schema.smsReadStates,
            and(
              eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
              eq(schema.smsReadStates.userId, user.id)
            )
          )
          .where(and(...conditions))
          .orderBy(
            sql`COALESCE(${schema.smsMessages.createdAt}, ${schema.smsMessages.sentAt}) DESC NULLS LAST`,
            desc(schema.smsMessages.id)
          )
          .limit(200);

        return rows.map((r) => {
          const isUnlinked = !r.leadDbId;
          const createdTs = r.createdAt ? new Date(r.createdAt).getTime() : 0;
          const isHistoricalBeforeTracking =
            trackingStartedAt && trackingStartedAt.getTime() > 0 && createdTs <= trackingStartedAt.getTime();
          const isRead =
            r.readStateIsRead !== null && r.readStateIsRead !== undefined
              ? Boolean(r.readStateIsRead)
              : Boolean(isHistoricalBeforeTracking);
          const mediaUrls = normalizeSmsMediaList(r.mediaUrls);
          return {
            id: r.id,
            leadDbId: r.leadDbId ?? null,
            leadId: resolveSmsSyntheticLeadId(r.leadId, r.phone),
            businessName: r.businessName || (isUnlinked ? r.phone || 'Unknown Number' : undefined),
            contactName: r.contactName || undefined,
            isUnlinked,
            phone: r.phone,
            message: r.message,
            ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
            direction: r.direction,
            status: r.status,
            provider: r.provider,
            externalMessageId: r.externalMessageId,
            createdAt: r.createdAt,
            isRead,
            readAt: r.readStateReadAt || null,
          };
        });
      }

      const rows = await db
        .select({
          id: schema.smsMessages.id,
          leadDbId: schema.leads.id,
          leadId: schema.leads.leadId,
          businessName: schema.leads.businessName,
          contactName: schema.leads.contactName,
          phone: schema.smsMessages.phone,
          message: schema.smsMessages.message,
          mediaUrls: schema.smsMessages.mediaUrls,
          externalMessageId: schema.smsMessages.externalMessageId,
          createdAt: schema.smsMessages.createdAt,
        })
        .from(schema.smsMessages)
        .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
        .where(and(...conditions))
        .orderBy(
          sql`COALESCE(${schema.smsMessages.createdAt}, ${schema.smsMessages.sentAt}) DESC NULLS LAST`,
          desc(schema.smsMessages.id)
        )
        .limit(200);
      return rows.map((r) => {
        const isUnlinked = !r.leadDbId;
        const mediaUrls = normalizeSmsMediaList(r.mediaUrls);
        return {
          ...r,
          leadDbId: r.leadDbId ?? null,
          leadId: resolveSmsSyntheticLeadId(r.leadId, r.phone),
          businessName: r.businessName || (isUnlinked ? r.phone || 'Unknown Number' : undefined),
          isUnlinked,
          ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
        };
      });
    } catch (error: any) {
      console.error('[Inbound SMS] feed query failed:', error?.message);
    }
  }

  const out: any[] = [];
  if (!targetUnlinkedLast10) {
    for (const l of inMemoryLeads) {
      if (l.deletedAt) continue;
      if (user && !canUserAccessLead(user, l)) continue;
      if (targetLeadDbId !== null && l.id !== targetLeadDbId) continue;
      for (const m of l.sms || []) {
        if (String(m.direction).toLowerCase() !== 'inbound') continue;
        if (validSince && new Date(m.createdAt) <= validSince) continue;
        const rs = user
          ? inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id)
          : undefined;
        const mediaUrls = normalizeSmsMediaList(m.mediaUrls);
        out.push({
          id: m.id,
          leadDbId: l.id,
          leadId: l.leadId,
          businessName: l.businessName,
          contactName: l.contactName,
          isUnlinked: false,
          phone: m.phone,
          message: m.message,
          ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
          direction: m.direction,
          status: m.status,
          provider: m.provider,
          externalMessageId: m.externalMessageId,
          createdAt: m.createdAt,
          isRead: user ? Boolean(rs?.isRead) : undefined,
          readAt: rs?.readAt || null,
        });
      }
    }
  }

  if (!restricted && targetLeadDbId === null && (!user || userOrgId === 1)) {
    for (const m of inMemoryOrphanSms) {
      if (String(m.direction).toLowerCase() !== 'inbound') continue;
      if (targetUnlinkedLast10 && getPhoneLast10(m.phone) !== targetUnlinkedLast10) continue;
      if (validSince && new Date(m.createdAt) <= validSince) continue;
      const rs = user
        ? inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id)
        : undefined;
      const mediaUrls = normalizeSmsMediaList(m.mediaUrls);
      out.push({
        id: m.id,
        leadDbId: null,
        leadId: resolveSmsSyntheticLeadId(null, m.phone),
        businessName: m.phone || 'Unknown Number',
        contactName: undefined,
        isUnlinked: true,
        phone: m.phone,
        message: m.message,
        ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
        direction: m.direction,
        status: m.status,
        provider: m.provider,
        externalMessageId: m.externalMessageId,
        createdAt: m.createdAt,
        isRead: user ? Boolean(rs?.isRead) : undefined,
        readAt: rs?.readAt || null,
      });
    }
  }

  out.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return out.slice(0, 200);
}

export interface DbSmsCounts {
  total: number; uniqueContractors: number; outbound: number; inbound: number;
  unreadInbound: number; unlinked: number; optOutCount: number;
}

/**
 * Truthful SMS header totals in ONE aggregate query (the UI previously
 * counted the loaded 200-row page, so it always showed "200"). Scope
 * mirrors getDbAllSmsMessages: restricted roles see assigned active
 * leads only; others see their org's messages incl. unlinked (org 1).
 */
export async function getDbSmsCounts(
  user: { id: number; role: string; organizationId?: number | null }
): Promise<DbSmsCounts> {
  const empty: DbSmsCounts = { total: 0, uniqueContractors: 0, outbound: 0, inbound: 0, unreadInbound: 0, unlinked: 0, optOutCount: 0 };
  const restricted = isRestrictedSalesRole(user.role);
  const userOrgId = user.organizationId != null ? Number(user.organizationId) : undefined;
  if (userOrgId === undefined || !Number.isInteger(userOrgId) || userOrgId <= 0) return empty;
  const trackingStartedAt = await ensureSmsReadStatesInitialized();

  if (isDbConfigured && db) {
    const scope = restricted
      ? sql`${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL AND COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId} AND ${schema.leads.assignedUserId} = ${user.id}`
      : sql`(${schema.smsMessages.organizationId} = ${userOrgId} OR (${userOrgId} = 1 AND ${schema.smsMessages.leadId} IS NULL AND ${schema.smsMessages.organizationId} IS NULL) OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL AND COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}))`;
    const unreadCond = trackingStartedAt && trackingStartedAt.getTime() > 0
      ? sql`((${schema.smsReadStates.id} IS NOT NULL AND ${schema.smsReadStates.isRead} = false) OR (${schema.smsReadStates.id} IS NULL AND ${schema.smsMessages.createdAt} > ${trackingStartedAt}))`
      : sql`(${schema.smsReadStates.id} IS NULL OR ${schema.smsReadStates.isRead} = false)`;
    const [row] = await db
      .select({
        total: sql<number>`COUNT(DISTINCT ${schema.smsMessages.id})::int`,
        uniqueContractors: sql<number>`COUNT(DISTINCT COALESCE(${schema.smsMessages.leadId}::text, ${schema.smsMessages.phone}))::int`,
        outbound: sql<number>`COUNT(DISTINCT ${schema.smsMessages.id}) FILTER (WHERE LOWER(${schema.smsMessages.direction}) = 'outbound' AND UPPER(COALESCE(${schema.smsMessages.status}, '')) NOT IN ('FAILED', 'SENDING_FAILED', 'TIMEOUT'))::int`,
        inbound: sql<number>`COUNT(DISTINCT ${schema.smsMessages.id}) FILTER (WHERE LOWER(${schema.smsMessages.direction}) = 'inbound')::int`,
        unreadInbound: sql<number>`COUNT(DISTINCT ${schema.smsMessages.id}) FILTER (WHERE LOWER(${schema.smsMessages.direction}) = 'inbound' AND ${unreadCond})::int`,
        unlinked: sql<number>`COUNT(DISTINCT ${schema.smsMessages.id}) FILTER (WHERE ${schema.leads.id} IS NULL)::int`,
        optOutCount: sql<number>`(SELECT COUNT(DISTINCT phone_e164)::int FROM sms_opt_outs WHERE organization_id = ${userOrgId} OR organization_id IS NULL)`,
      })
      .from(schema.smsMessages)
      .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
      .leftJoin(schema.smsReadStates, and(
        eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
        eq(schema.smsReadStates.userId, user.id)
      ))
      .where(scope);
    return {
      total: Number(row?.total || 0), uniqueContractors: Number(row?.uniqueContractors || 0),
      outbound: Number(row?.outbound || 0), inbound: Number(row?.inbound || 0),
      unreadInbound: Number(row?.unreadInbound || 0), unlinked: Number(row?.unlinked || 0),
      optOutCount: Number(row?.optOutCount || 0),
    };
  }

  // In-memory parity
  const counts = { ...empty };
  const contractors = new Set<string>();
  const visit = (m: any, lead: any | null) => {
    const dir = String(m.direction || '').toLowerCase();
    counts.total += 1;
    contractors.add(lead ? String(lead.id) : String(m.phone || ''));
    if (dir === 'outbound' && !['FAILED', 'SENDING_FAILED', 'TIMEOUT'].includes(String(m.status || '').toUpperCase())) counts.outbound += 1;
    if (dir === 'inbound') {
      counts.inbound += 1;
      const rs = inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id);
      if (!rs || !rs.isRead) counts.unreadInbound += 1;
    }
    if (!lead) counts.unlinked += 1;
  };
  for (const l of inMemoryLeads) {
    if (l.deletedAt) continue;
    if (!canUserAccessLead(user, l)) continue;
    for (const m of l.sms || []) visit(m, l);
  }
  if (!restricted) for (const m of inMemoryOrphanSms) visit(m, null);
  counts.uniqueContractors = contractors.size;
  counts.optOutCount = new Set(
    inMemorySmsOptOuts.filter((o: any) => o.organizationId == null || Number(o.organizationId) === userOrgId)
      .map((o: any) => o.phoneE164)
  ).size;
  return counts;
}

export async function getDbAllSmsMessages(options?: {
  user?: { id: number; role: string; organizationId?: number | null };
  leadIdentifier?: string | number;
  since?: string;
  before?: string;
  limit?: number;
  search?: string;
  direction?: string;
  unreadOnly?: boolean;
  unlinkedOnly?: boolean;
  optedOutOnly?: boolean;
}) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const sinceDate = options?.since ? new Date(options.since) : null;
  const validSince = sinceDate && !isNaN(sinceDate.getTime()) ? sinceDate : null;
  const beforeDate = options?.before ? new Date(options.before) : null;
  const validBefore = beforeDate && !isNaN(beforeDate.getTime()) ? beforeDate : null;
  const user = options?.user;
  const restricted = user ? isRestrictedSalesRole(user.role) : false;
  const userOrgId = user?.organizationId != null ? Number(user.organizationId) : undefined;
  if (user && (userOrgId === undefined || !Number.isInteger(userOrgId) || userOrgId <= 0)) {
    return [];
  }
  const limit = Math.min(Math.max(Number(options?.limit || 100), 1), 100); // last-100 window only

  let targetLead: any = null;
  let targetUnlinkedLast10: string | null = null;
  if (options?.leadIdentifier !== undefined && options.leadIdentifier !== '') {
    if (isUnlinkedLeadRef(options.leadIdentifier)) {
      if (restricted) return [];
      targetUnlinkedLast10 = extractPhoneLast10FromUnlinkedRef(options.leadIdentifier);
      if (!targetUnlinkedLast10) return [];
      targetLead = await findLeadByPhone(targetUnlinkedLast10, user?.organizationId);
      if (targetLead && user && !canUserAccessLead(user, targetLead)) return [];
    } else {
      targetLead = await getDbLeadById(options.leadIdentifier);
      if (!targetLead || targetLead.deletedAt) return [];
      if (user && !canUserAccessLead(user, targetLead)) return [];
    }
  }

  if (isDbConfigured && db) {
    try {
      const conditions: any[] = [
        sql`NOT (UPPER(COALESCE(${schema.smsMessages.status}, '')) IN ('FAILED', 'SENDING_FAILED') AND LOWER(COALESCE(${schema.smsMessages.direction}, 'outbound')) <> 'inbound' AND COALESCE(${schema.smsMessages.externalMessageId}, '') LIKE 'msg_telnyx%')`,
      ];
      if (validSince) {
        conditions.push(sql`${schema.smsMessages.createdAt} > ${validSince}`);
      }
      if (validBefore) {
        conditions.push(sql`${schema.smsMessages.createdAt} < ${validBefore}`);
      }
      const dirFilter = String(options?.direction || '').trim().toLowerCase();
      if (dirFilter === 'inbound' || dirFilter === 'outbound') {
        conditions.push(sql`LOWER(COALESCE(${schema.smsMessages.direction}, '')) = ${dirFilter}`);
        if (dirFilter === 'outbound') {
          conditions.push(sql`UPPER(COALESCE(${schema.smsMessages.status}, '')) NOT IN ('FAILED', 'SENDING_FAILED', 'OPTED_OUT')`);
        }
      }
      if (options?.unlinkedOnly) conditions.push(sql`${schema.smsMessages.leadId} IS NULL`);
      if (options?.optedOutOnly) {
        conditions.push(sql`(UPPER(COALESCE(${schema.smsMessages.status}, '')) = 'OPTED_OUT' OR LOWER(COALESCE(${schema.smsMessages.message}, '')) LIKE '%stop%')`);
      }
      if (options?.unreadOnly && user) {
        conditions.push(sql`LOWER(COALESCE(${schema.smsMessages.direction}, '')) = 'inbound'`);
        conditions.push(sql`COALESCE(${schema.smsReadStates.isRead}, false) = false`);
      }
      const q = String(options?.search || '').trim().toLowerCase().slice(0, 120);
      if (q) {
        const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
        const digits = q.replace(/\D/g, '');
        conditions.push(sql`(LOWER(COALESCE(${schema.smsMessages.message}, '')) LIKE ${like} OR LOWER(COALESCE(${schema.leads.businessName}, '')) LIKE ${like} OR LOWER(COALESCE(${schema.smsMessages.phone}, '')) LIKE ${like}${digits.length >= 3 ? sql` OR regexp_replace(COALESCE(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g') LIKE ${'%' + digits + '%'}` : sql``})`);
      }
      if (restricted && user) {
        conditions.push(sql`${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL`);
        if (userOrgId !== undefined) {
          conditions.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}`);
        }
        conditions.push(eq(schema.leads.assignedUserId, user.id));
      } else if (userOrgId !== undefined) {
        conditions.push(
sql`(${schema.smsMessages.organizationId} = ${userOrgId} OR (${userOrgId} = 1 AND ${schema.smsMessages.leadId} IS NULL AND ${schema.smsMessages.organizationId} IS NULL) OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL AND COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}))`
        );
      } else {
        conditions.push(
          sql`(${schema.smsMessages.leadId} IS NULL OR ${schema.leads.id} IS NULL OR ${schema.leads.deletedAt} IS NULL)`
        );
      }
      if (targetLead) {
        const last10 = getPhoneLast10(targetLead.phoneE164 || targetLead.phone);
        if (last10) {
          conditions.push(
            or(
              eq(schema.smsMessages.leadId, targetLead.id),
              sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10})`
            )
          );
        } else {
          conditions.push(eq(schema.smsMessages.leadId, targetLead.id));
        }
      } else if (targetUnlinkedLast10) {
        conditions.push(sql`${schema.smsMessages.leadId} IS NULL`);
        conditions.push(
          sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${targetUnlinkedLast10})`
        );
      }

      const rows = user
        ? await db
            .select({
              id: schema.smsMessages.id,
              leadDbId: schema.leads.id,
              leadId: schema.leads.leadId,
              businessName: schema.leads.businessName,
              contactName: schema.leads.contactName,
              phone: schema.smsMessages.phone,
              message: schema.smsMessages.message,
              mediaUrls: schema.smsMessages.mediaUrls,
              direction: schema.smsMessages.direction,
              status: schema.smsMessages.status,
              errorCode: schema.smsMessages.errorCode,
              externalMessageId: schema.smsMessages.externalMessageId,
              sentAt: schema.smsMessages.sentAt,
              deliveredAt: schema.smsMessages.deliveredAt,
              createdAt: schema.smsMessages.createdAt,
              readStateIsRead: schema.smsReadStates.isRead,
              readStateReadAt: schema.smsReadStates.readAt,
            })
            .from(schema.smsMessages)
            .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
            .leftJoin(
              schema.smsReadStates,
              and(
                eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
                eq(schema.smsReadStates.userId, user.id)
              )
            )
            .where(and(...conditions))
            .orderBy(desc(schema.smsMessages.createdAt), desc(schema.smsMessages.id))
            .limit(limit)
        : await db
            .select({
              id: schema.smsMessages.id,
              leadDbId: schema.leads.id,
              leadId: schema.leads.leadId,
              businessName: schema.leads.businessName,
              contactName: schema.leads.contactName,
              phone: schema.smsMessages.phone,
              message: schema.smsMessages.message,
              mediaUrls: schema.smsMessages.mediaUrls,
              direction: schema.smsMessages.direction,
              status: schema.smsMessages.status,
              errorCode: schema.smsMessages.errorCode,
              externalMessageId: schema.smsMessages.externalMessageId,
              sentAt: schema.smsMessages.sentAt,
              deliveredAt: schema.smsMessages.deliveredAt,
              createdAt: schema.smsMessages.createdAt,
            })
            .from(schema.smsMessages)
            .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
            .where(and(...conditions))
            .orderBy(desc(schema.smsMessages.createdAt), desc(schema.smsMessages.id))
            .limit(limit);

      return rows.map((r: any) => {
        const isUnlinked = !r.leadDbId;
        const isInbound = String(r.direction || '').toLowerCase() === 'inbound';
        const createdTs = r.createdAt ? new Date(r.createdAt).getTime() : 0;
        const isHistoricalBeforeTracking =
          trackingStartedAt && trackingStartedAt.getTime() > 0 && createdTs <= trackingStartedAt.getTime();
        const isRead = isInbound && user
          ? r.readStateIsRead !== null && r.readStateIsRead !== undefined
            ? Boolean(r.readStateIsRead)
            : Boolean(isHistoricalBeforeTracking)
          : true;
        const mediaUrls = normalizeSmsMediaList(r.mediaUrls);
        return {
          id: r.id,
          leadDbId: r.leadDbId ?? null,
          leadId: resolveSmsSyntheticLeadId(r.leadId, r.phone),
          businessName: r.businessName || (isUnlinked ? r.phone || 'Unknown Number' : undefined),
          contactName: r.contactName,
          isUnlinked,
          phone: r.phone,
          message: r.message,
          ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
          direction: r.direction,
          status: r.status,
          ...(r.errorCode ? { errorCode: r.errorCode } : {}),
          externalMessageId: r.externalMessageId,
          sentAt: r.sentAt,
          deliveredAt: r.deliveredAt,
          createdAt: r.createdAt,
          isRead,
          readAt: r.readStateReadAt || null,
        };
      });
    } catch (error: any) {
      console.error('[All SMS] feed query failed:', error?.message);
    }
  }

  // In-memory parity
  const out: any[] = [];
  const targetLast10 = targetLead
    ? getPhoneLast10(targetLead.phoneE164 || targetLead.phone)
    : targetUnlinkedLast10;

  if (!targetUnlinkedLast10 || targetLead) {
    for (const l of inMemoryLeads) {
      if (l.deletedAt) continue;
      if (user && !canUserAccessLead(user, l)) continue;
      for (const m of l.sms || []) {
        const matchesTarget =
          !targetLead ||
          l.id === targetLead.id ||
          (targetLast10 && getPhoneLast10(m.phone) === targetLast10);
        if (!matchesTarget) continue;
        if (validSince && new Date(m.createdAt) <= validSince) continue;
        if (validBefore && new Date(m.createdAt) >= validBefore) continue;
        const isInbound = String(m.direction).toLowerCase() === 'inbound';
        const rs =
          isInbound && user
            ? inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id)
            : undefined;
        const mediaUrls = normalizeSmsMediaList(m.mediaUrls);
        out.push({
          id: m.id,
          leadDbId: targetLead ? targetLead.id : l.id,
          leadId: targetLead ? targetLead.leadId : l.leadId,
          businessName: l.businessName,
          contactName: l.contactName,
          isUnlinked: false,
          phone: m.phone,
          message: m.message,
          ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
          direction: m.direction,
          status: m.status,
          ...(m.errorCode ? { errorCode: m.errorCode } : {}),
          externalMessageId: m.externalMessageId,
          sentAt: m.sentAt || m.createdAt,
          deliveredAt: m.deliveredAt || null,
          createdAt: m.createdAt,
          isRead: isInbound && user ? Boolean(rs?.isRead) : true,
          readAt: rs?.readAt || null,
        });
      }
    }
  }

  if (!restricted && (!targetLead || targetLast10)) {
    const memLeadByLast10 = new Map<string, (typeof inMemoryLeads)[number]>();
    for (const l of inMemoryLeads) {
      if (!l || l.deletedAt) continue;
      const l10 = getPhoneLast10(l.phoneE164 || l.phone || l.normalizedPhone);
      if (l10 && !memLeadByLast10.has(l10)) memLeadByLast10.set(l10, l);
    }
    for (const m of inMemoryOrphanSms) {
      if (targetLast10 && getPhoneLast10(m.phone) !== targetLast10) continue;
      if (validSince && new Date(m.createdAt) <= validSince) continue;
      if (validBefore && new Date(m.createdAt) >= validBefore) continue;
      const o10 = getPhoneLast10(m.phone);
      const matched = o10 ? memLeadByLast10.get(o10) : undefined;
      if (matched && user && !canUserAccessLead(user, matched)) continue;
      const isInbound = String(m.direction).toLowerCase() === 'inbound';
      const rs =
        isInbound && user
          ? inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id)
          : undefined;
      const mediaUrls = normalizeSmsMediaList(m.mediaUrls);
      out.push({
        id: m.id,
        leadDbId: matched ? matched.id : null,
        leadId: matched ? matched.leadId : resolveSmsSyntheticLeadId(null, m.phone),
        businessName: matched ? matched.businessName : m.phone || 'Unknown Number',
        contactName: matched ? matched.contactName : undefined,
        isUnlinked: !matched,
        phone: m.phone,
        message: m.message,
        ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
        direction: m.direction,
        status: m.status,
        ...(m.errorCode ? { errorCode: m.errorCode } : {}),
        externalMessageId: m.externalMessageId,
        sentAt: m.sentAt || m.createdAt,
        deliveredAt: m.deliveredAt || null,
        createdAt: m.createdAt,
        isRead: isInbound && user ? Boolean(rs?.isRead) : true,
        readAt: rs?.readAt || null,
      });
    }
  }

  const qMem = String(options?.search || '').trim().toLowerCase();
  const dirMem = String(options?.direction || '').trim().toLowerCase();
  const filteredOut = out.filter((m: any) => {
    const dir = String(m.direction || '').toLowerCase();
    if ((dirMem === 'inbound' || dirMem === 'outbound') && dir !== dirMem) return false;
    if (dirMem === 'outbound' && ['FAILED', 'SENDING_FAILED', 'OPTED_OUT'].includes(String(m.status || '').toUpperCase())) return false;
    if (options?.unlinkedOnly && !m.isUnlinked) return false;
    if (options?.optedOutOnly && !(String(m.status || '').toUpperCase() === 'OPTED_OUT' || /stop/i.test(String(m.message || '')))) return false;
    if (options?.unreadOnly && !(dir === 'inbound' && !m.isRead)) return false;
    if (qMem) {
      const digits = qMem.replace(/\D/g, '');
      const phoneDigits = String(m.phone || '').replace(/\D/g, '');
      const hit = String(m.message || '').toLowerCase().includes(qMem)
        || String(m.businessName || '').toLowerCase().includes(qMem)
        || String(m.phone || '').toLowerCase().includes(qMem)
        || (digits.length >= 3 && phoneDigits.includes(digits));
      if (!hit) return false;
    }
    return true;
  });
  filteredOut.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return filteredOut.slice(0, limit);
}

export async function getDbLeadSmsHistory(options: {
  user?: { id: number; role: string; organizationId?: number | null };
  leadIdentifier: string | number;
  phone?: string;
}) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const unlinkedRefLast10 = extractPhoneLast10FromUnlinkedRef(options.leadIdentifier);
  let lead = !isUnlinkedLeadRef(options.leadIdentifier)
    ? await getDbLeadById(options.leadIdentifier)
    : null;
  if ((!lead || lead.deletedAt) && (options.phone || unlinkedRefLast10)) {
    lead = await findLeadByPhone(options.phone || unlinkedRefLast10 || '', options.user?.organizationId);
  }

  if (!lead || lead.deletedAt) {
    const last10 = unlinkedRefLast10 || getPhoneLast10(options.phone);
    if (!last10) {
      return { status: 'not_found' as const };
    }
    if (options.user && isRestrictedSalesRole(options.user.role)) {
      return { status: 'forbidden' as const };
    }

    const syntheticLeadId = resolveSmsSyntheticLeadId(null, options.phone || last10);
    const displayPhone = options.phone || (last10.length === 10 ? `+1${last10}` : last10);

    if (isDbConfigured && db) {
      try {
        const matchCond = and(
          sql`${schema.smsMessages.leadId} IS NULL`,
          sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10})`
        );

        const rows: any[] = options.user
          ? await db
              .select({
                id: schema.smsMessages.id,
                leadDbId: schema.smsMessages.leadId,
                phone: schema.smsMessages.phone,
                message: schema.smsMessages.message,
                mediaUrls: schema.smsMessages.mediaUrls,
                direction: schema.smsMessages.direction,
                status: schema.smsMessages.status,
                errorCode: schema.smsMessages.errorCode,
                provider: schema.smsMessages.provider,
                externalMessageId: schema.smsMessages.externalMessageId,
                sentAt: schema.smsMessages.sentAt,
                deliveredAt: schema.smsMessages.deliveredAt,
                createdAt: schema.smsMessages.createdAt,
                readStateIsRead: schema.smsReadStates.isRead,
                readStateReadAt: schema.smsReadStates.readAt,
              })
              .from(schema.smsMessages)
              .leftJoin(
                schema.smsReadStates,
                and(
                  eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
                  eq(schema.smsReadStates.userId, options.user.id)
                )
              )
              .where(matchCond)
              .orderBy(asc(sql`COALESCE(${schema.smsMessages.sentAt}, ${schema.smsMessages.createdAt})`), asc(schema.smsMessages.id))
          : await db
              .select({
                id: schema.smsMessages.id,
                leadDbId: schema.smsMessages.leadId,
                phone: schema.smsMessages.phone,
                message: schema.smsMessages.message,
                mediaUrls: schema.smsMessages.mediaUrls,
                direction: schema.smsMessages.direction,
                status: schema.smsMessages.status,
                errorCode: schema.smsMessages.errorCode,
                provider: schema.smsMessages.provider,
                externalMessageId: schema.smsMessages.externalMessageId,
                sentAt: schema.smsMessages.sentAt,
                deliveredAt: schema.smsMessages.deliveredAt,
                createdAt: schema.smsMessages.createdAt,
              })
              .from(schema.smsMessages)
              .where(matchCond)
              .orderBy(asc(sql`COALESCE(${schema.smsMessages.sentAt}, ${schema.smsMessages.createdAt})`), asc(schema.smsMessages.id));

        const dedup = new Map<string, any>();
        const seenContentBuckets = new Set<string>();
        for (const r of rows) {
          const key = r.externalMessageId ? `ext:${r.externalMessageId}` : `id:${r.id}`;
          const tsMs = new Date(r.sentAt || r.createdAt || 0).getTime();
          const dirKey = String(r.direction || 'outbound').toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
          const contentBucket = `${dirKey}:${Math.floor(tsMs / 120000)}:${String(r.message || '').trim()}`;
          if (dedup.has(key) || (r.message && seenContentBuckets.has(contentBucket))) continue;
          if (r.message) seenContentBuckets.add(contentBucket);
          const isInbound = String(r.direction || '').toLowerCase() === 'inbound';
          const createdTs = r.createdAt ? new Date(r.createdAt).getTime() : 0;
          const isHistoricalBeforeTracking =
            trackingStartedAt && trackingStartedAt.getTime() > 0 && createdTs <= trackingStartedAt.getTime();
          const isRead = isInbound && options.user
            ? r.readStateIsRead !== null && r.readStateIsRead !== undefined
              ? Boolean(r.readStateIsRead)
              : Boolean(isHistoricalBeforeTracking)
            : true;
          const mediaUrls = normalizeSmsMediaList(r.mediaUrls);

          dedup.set(key, {
            id: r.id,
            leadDbId: null,
            leadId: syntheticLeadId,
            businessName: r.phone || displayPhone || 'Unknown Number',
            contactName: null,
            isUnlinked: true,
            phone: r.phone,
            message: r.message,
            ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
            direction: r.direction,
            status: r.status,
            ...(r.errorCode ? { errorCode: r.errorCode } : {}),
            provider: r.provider,
            externalMessageId: r.externalMessageId,
            sentAt: r.sentAt,
            deliveredAt: r.deliveredAt,
            createdAt: r.createdAt,
            isRead,
            readAt: r.readStateReadAt || null,
          });
        }

        const dbMessages = Array.from(dedup.values()).filter(
          (m) => !(isFailedSmsStatus(m.status) && String(m.externalMessageId || '').startsWith('msg_telnyx'))
        );
        const attempts = await getDbSmsSendAttempts({
          user: options.user,
          phone: options.phone || last10,
        }).catch(() => []);
        const resolvedPhone = dbMessages[0]?.phone || displayPhone;
        return {
          status: 'ok' as const,
          lead: {
            id: null,
            leadId: syntheticLeadId,
            businessName: resolvedPhone || 'Unknown Number',
            contactName: null,
            phone: resolvedPhone,
            phoneE164: resolvedPhone.startsWith('+') ? resolvedPhone : last10.length === 10 ? `+1${last10}` : resolvedPhone,
            leadStatus: 'Unknown Number',
            isUnlinked: true,
          },
          messages: dbMessages,
          attempts,
          counts: {
            total: dbMessages.length,
            outgoing: dbMessages.filter((m) => String(m.direction || '').toLowerCase() !== 'inbound' && !isFailedSmsStatus(m.status)).length,
            incoming: dbMessages.filter((m) => String(m.direction || '').toLowerCase() === 'inbound').length,
            failed: attempts.length + dbMessages.filter((m) => isFailedSmsStatus(m.status)).length,
          },
        };
      } catch (error: any) {
        console.error('[Unlinked SMS History] DB query failed:', error?.message);
      }
    }

    const memMessages = inMemoryOrphanSms
      .filter((m: any) => getPhoneLast10(m.phone) === last10)
      .sort((a: any, b: any) => {
        const diff = new Date(a.sentAt || a.createdAt).getTime() - new Date(b.sentAt || b.createdAt).getTime();
        return diff !== 0 ? diff : Number(a.id) - Number(b.id);
      })
      .map((m: any) => {
        const isInbound = String(m.direction || '').toLowerCase() === 'inbound';
        const rs =
          isInbound && options.user
            ? inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === options.user!.id)
            : undefined;
        const mediaUrls = normalizeSmsMediaList(m.mediaUrls);
        return {
          id: m.id,
          leadDbId: null,
          leadId: syntheticLeadId,
          businessName: m.phone || displayPhone || 'Unknown Number',
          contactName: null,
          isUnlinked: true,
          phone: m.phone,
          message: m.message,
          ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
          direction: m.direction,
          status: m.status,
          ...(m.errorCode ? { errorCode: m.errorCode } : {}),
          provider: m.provider,
          externalMessageId: m.externalMessageId,
          sentAt: m.sentAt || m.createdAt,
          deliveredAt: m.deliveredAt || null,
          createdAt: m.createdAt,
          isRead: isInbound && options.user ? Boolean(rs?.isRead) : true,
          readAt: rs?.readAt || null,
        };
      });

    const unlinkedAttempts = await getDbSmsSendAttempts({
      user: options.user,
      phone: options.phone || last10,
    }).catch(() => []);
    const resolvedPhone = memMessages[0]?.phone || displayPhone;
    return {
      status: 'ok' as const,
      lead: {
        id: null,
        leadId: syntheticLeadId,
        businessName: resolvedPhone || 'Unknown Number',
        contactName: null,
        phone: resolvedPhone,
        phoneE164: resolvedPhone.startsWith('+') ? resolvedPhone : last10.length === 10 ? `+1${last10}` : resolvedPhone,
        leadStatus: 'Unknown Number',
        isUnlinked: true,
      },
      messages: memMessages,
      attempts: unlinkedAttempts,
      counts: {
        total: memMessages.length,
        outgoing: memMessages.filter((m) => String(m.direction || '').toLowerCase() !== 'inbound' && !isFailedSmsStatus(m.status)).length,
        incoming: memMessages.filter((m) => String(m.direction || '').toLowerCase() === 'inbound').length,
        failed: unlinkedAttempts.length + memMessages.filter((m) => isFailedSmsStatus(m.status)).length,
      },
    };
  }

  if (options.user && !canUserAccessLead(options.user, lead)) {
    return { status: 'forbidden' as const };
  }

  const last10 = getPhoneLast10(lead.phoneE164 || lead.phone || options.phone);

  if (isDbConfigured && db) {
    try {
      const matchCond = last10
        ? or(
            eq(schema.smsMessages.leadId, lead.id),
            sql`(length(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.smsMessages.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10})`
          )
        : eq(schema.smsMessages.leadId, lead.id);

      const rows: any[] = options.user
        ? await db
            .select({
              id: schema.smsMessages.id,
              leadDbId: schema.smsMessages.leadId,
              phone: schema.smsMessages.phone,
              message: schema.smsMessages.message,
              mediaUrls: schema.smsMessages.mediaUrls,
              direction: schema.smsMessages.direction,
              status: schema.smsMessages.status,
              errorCode: schema.smsMessages.errorCode,
              provider: schema.smsMessages.provider,
              externalMessageId: schema.smsMessages.externalMessageId,
              sentAt: schema.smsMessages.sentAt,
              deliveredAt: schema.smsMessages.deliveredAt,
              createdAt: schema.smsMessages.createdAt,
              readStateIsRead: schema.smsReadStates.isRead,
              readStateReadAt: schema.smsReadStates.readAt,
            })
            .from(schema.smsMessages)
            .leftJoin(
              schema.smsReadStates,
              and(
                eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
                eq(schema.smsReadStates.userId, options.user.id)
              )
            )
            .where(matchCond)
            .orderBy(asc(sql`COALESCE(${schema.smsMessages.sentAt}, ${schema.smsMessages.createdAt})`), asc(schema.smsMessages.id))
        : await db
            .select({
              id: schema.smsMessages.id,
              leadDbId: schema.smsMessages.leadId,
              phone: schema.smsMessages.phone,
              message: schema.smsMessages.message,
              mediaUrls: schema.smsMessages.mediaUrls,
              direction: schema.smsMessages.direction,
              status: schema.smsMessages.status,
              errorCode: schema.smsMessages.errorCode,
              provider: schema.smsMessages.provider,
              externalMessageId: schema.smsMessages.externalMessageId,
              sentAt: schema.smsMessages.sentAt,
              deliveredAt: schema.smsMessages.deliveredAt,
              createdAt: schema.smsMessages.createdAt,
            })
            .from(schema.smsMessages)
            .where(matchCond)
            .orderBy(asc(sql`COALESCE(${schema.smsMessages.sentAt}, ${schema.smsMessages.createdAt})`), asc(schema.smsMessages.id));

      const dedup = new Map<string, any>();
      const seenContentBuckets = new Set<string>();
      for (const r of rows) {
        const key = r.externalMessageId ? `ext:${r.externalMessageId}` : `id:${r.id}`;
        const tsMs = new Date(r.sentAt || r.createdAt || 0).getTime();
        const dirKey = String(r.direction || 'outbound').toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
        const contentBucket = `${dirKey}:${Math.floor(tsMs / 120000)}:${String(r.message || '').trim()}`;
        if (dedup.has(key) || (r.message && seenContentBuckets.has(contentBucket))) continue;
        if (r.message) seenContentBuckets.add(contentBucket);
        const isInbound = String(r.direction || '').toLowerCase() === 'inbound';
        const createdTs = r.createdAt ? new Date(r.createdAt).getTime() : 0;
        const isHistoricalBeforeTracking =
          trackingStartedAt && trackingStartedAt.getTime() > 0 && createdTs <= trackingStartedAt.getTime();
        const isRead = isInbound && options.user
          ? r.readStateIsRead !== null && r.readStateIsRead !== undefined
            ? Boolean(r.readStateIsRead)
            : Boolean(isHistoricalBeforeTracking)
          : true;
        const mediaUrls = normalizeSmsMediaList(r.mediaUrls);

        dedup.set(key, {
          id: r.id,
          leadDbId: lead.id,
          leadId: lead.leadId,
          businessName: lead.businessName,
          contactName: lead.contactName,
          phone: r.phone,
          message: r.message,
          ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
          direction: r.direction,
          status: r.status,
          ...(r.errorCode ? { errorCode: r.errorCode } : {}),
          provider: r.provider,
          externalMessageId: r.externalMessageId,
          sentAt: r.sentAt,
          deliveredAt: r.deliveredAt,
          createdAt: r.createdAt,
          isRead,
          readAt: r.readStateReadAt || null,
        });
      }

      const dbMessages = Array.from(dedup.values()).filter(
        (m) => !(isFailedSmsStatus(m.status) && String(m.externalMessageId || '').startsWith('msg_telnyx'))
      );
      const dbAttempts = await getDbSmsSendAttempts({
        user: options.user,
        leadIdentifier: lead.id,
        phone: options.phone || lead.phoneE164 || lead.phone,
      }).catch(() => []);
      return {
        status: 'ok' as const,
        lead: {
          id: lead.id,
          leadId: lead.leadId,
          businessName: lead.businessName,
          contactName: lead.contactName,
          phone: lead.phone,
          phoneE164: lead.phoneE164,
          leadStatus: lead.leadStatus,
        },
        messages: dbMessages,
        attempts: dbAttempts,
        counts: {
          total: dbMessages.length,
          outgoing: dbMessages.filter((m) => String(m.direction || '').toLowerCase() !== 'inbound' && !isFailedSmsStatus(m.status)).length,
          incoming: dbMessages.filter((m) => String(m.direction || '').toLowerCase() === 'inbound').length,
          failed: dbAttempts.length + dbMessages.filter((m) => isFailedSmsStatus(m.status)).length,
        },
      };
    } catch (error: any) {
      console.error('[Lead SMS History] DB query failed:', error?.message);
    }
  }

  // In-memory parity (includes direct lead.sms + phone-matched SMS across other/orphan records)
  const dedup = new Map<string, any>();
  const seenMemBuckets = new Set<string>();
  const addCandidate = (m: any) => {
    const key = m.externalMessageId ? `ext:${m.externalMessageId}` : `id:${m.id}`;
    const tsMs = new Date(m.sentAt || m.createdAt || 0).getTime();
    const dirKey = String(m.direction || 'outbound').toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
    const contentBucket = `${dirKey}:${Math.floor(tsMs / 120000)}:${String(m.message || '').trim()}`;
    if (dedup.has(key) || (m.message && seenMemBuckets.has(contentBucket))) return;
    if (m.message) seenMemBuckets.add(contentBucket);
    const isInbound = String(m.direction || '').toLowerCase() === 'inbound';
    const rs =
      isInbound && options.user
        ? inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === options.user!.id)
        : undefined;
    const mediaUrls = normalizeSmsMediaList(m.mediaUrls);
    dedup.set(key, {
      id: m.id,
      leadDbId: lead.id,
      leadId: lead.leadId,
      businessName: lead.businessName,
      contactName: lead.contactName,
      phone: m.phone,
      message: m.message,
      ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
      direction: m.direction,
      status: m.status,
      ...(m.errorCode ? { errorCode: m.errorCode } : {}),
      provider: m.provider,
      externalMessageId: m.externalMessageId,
      sentAt: m.sentAt || m.createdAt,
      deliveredAt: m.deliveredAt || null,
      createdAt: m.createdAt,
      isRead: isInbound && options.user ? Boolean(rs?.isRead) : true,
      readAt: rs?.readAt || null,
    });
  };

  for (const m of lead.sms || []) {
    addCandidate(m);
  }
  if (last10) {
    for (const other of inMemoryLeads) {
      for (const m of other.sms || []) {
        if (getPhoneLast10(m.phone) === last10) addCandidate(m);
      }
    }
    for (const m of inMemoryOrphanSms) {
      if (getPhoneLast10(m.phone) === last10) addCandidate(m);
    }
  }

  const messages = Array.from(dedup.values())
    .filter((m) => !(isFailedSmsStatus(m.status) && String(m.externalMessageId || '').startsWith('msg_telnyx')))
    .sort((a, b) => {
      const diff =
        new Date(a.sentAt || a.createdAt).getTime() - new Date(b.sentAt || b.createdAt).getTime();
      return diff !== 0 ? diff : Number(a.id) - Number(b.id);
    });

  const memAttempts = await getDbSmsSendAttempts({
    user: options.user,
    leadIdentifier: lead.id,
    phone: options.phone || lead.phoneE164 || lead.phone,
  }).catch(() => []);

  return {
    status: 'ok' as const,
    lead: {
      id: lead.id,
      leadId: lead.leadId,
      businessName: lead.businessName,
      contactName: lead.contactName,
      phone: lead.phone,
      phoneE164: lead.phoneE164,
      leadStatus: lead.leadStatus,
    },
    messages,
    attempts: memAttempts,
    counts: {
      total: messages.length,
      outgoing: messages.filter((m) => String(m.direction || '').toLowerCase() !== 'inbound' && !isFailedSmsStatus(m.status)).length,
      incoming: messages.filter((m) => String(m.direction || '').toLowerCase() === 'inbound').length,
      failed: memAttempts.length + messages.filter((m) => isFailedSmsStatus(m.status)).length,
    },
  };
}

export async function getDbIntegrations() {
  if (isDbConfigured) {
    try {
      const configuredRows = await db.select().from(schema.integrations);
      if (configuredRows && configuredRows.length > 0) return configuredRows;
    } catch (error: any) {
      // safe fallback
    }
  }

  return inMemoryIntegrations;
}

export async function updateDbIntegrationStatus(
  provider: string,
  integrationType: string,
  status: string,
  configurationReference: any = {},
  organizationId: number = 1
) {
  const existingMem = inMemoryIntegrations.find((i) => i.provider === provider);
  if (existingMem) {
    existingMem.status = status;
    existingMem.configurationReference = configurationReference;
    existingMem.lastSyncAt = new Date();
  } else {
    inMemoryIntegrations.push({
      id: inMemoryIntegrations.length + 1,
      provider,
      integrationType,
      status,
      configurationReference,
      lastSyncAt: new Date(),
    });
  }

  if (isDbConfigured) {
    try {
      const existing = await db
        .select()
        .from(schema.integrations)
        .where(eq(schema.integrations.provider, provider))
        .limit(1);

      if (existing.length > 0) {
        const [updated] = await db
          .update(schema.integrations)
          .set({ status, configurationReference, lastSyncAt: new Date() })
          .where(eq(schema.integrations.id, existing[0].id))
          .returning();
        return updated;
      } else {
        const [inserted] = await db
          .insert(schema.integrations)
          .values({
            organizationId,
            provider,
            integrationType,
            status,
            configurationReference,
            lastSyncAt: new Date(),
          })
          .returning();
        return inserted;
      }
    } catch (error: any) {
      // safe fallback
    }
  }

  return existingMem || inMemoryIntegrations[inMemoryIntegrations.length - 1];
}

/**
 * TRUNCATE cannot be organisation-scoped, so it is refused outright.
 * Kept as an export so legacy callers fail closed instead of wiping tenants.
 */
export async function truncateAllLeads() {
  return {
    success: false,
    status: 400,
    error: 'Truncate is disabled: lead deletion must be organisation-scoped.',
  };
}

/**
 * Delete all leads belonging to ONE organisation (never other tenants).
 * Legacy leads with no organisation belong to org 1 only.
 */
export async function deleteAllDbLeads(organizationId?: number | null) {
  const orgId = organizationId != null ? Number(organizationId) : NaN;
  if (!Number.isInteger(orgId) || orgId <= 0) {
    return {
      success: false,
      status: 403,
      error: 'Forbidden: organisation scope is required to delete leads.',
    };
  }

  // In-memory parity: remove only this organisation's leads.
  const beforeMem = inMemoryLeads.length;
  repoState.inMemoryLeads = inMemoryLeads.filter(
    (l) => Number(l?.organizationId ?? 1) !== orgId
  );
  const removedMem = beforeMem - inMemoryLeads.length;

  if (!isDbConfigured || !db) {
    return {
      success: true,
      message: 'Organisation leads permanently deleted',
      organizationId: orgId,
      deletedCount: removedMem,
    };
  }

  try {
    const orgLeadIds = sql`(SELECT id FROM leads WHERE COALESCE(organization_id, 1) = ${orgId})`;
    await db.delete(schema.leadDetails).where(sql`lead_id IN ${orgLeadIds}`);
    await db.delete(schema.leadAudits).where(sql`lead_id IN ${orgLeadIds}`);
    await db.delete(schema.leadScores).where(sql`lead_id IN ${orgLeadIds}`);
    const deleted = await db
      .delete(schema.leads)
      .where(sql`COALESCE(${schema.leads.organizationId}, 1) = ${orgId}`)
      .returning({ id: schema.leads.id });

    console.log(`deleteAllDbLeads: deleted ${deleted.length} leads for organisation ${orgId}`);
    return {
      success: true,
      message: 'Organisation leads permanently deleted',
      organizationId: orgId,
      deletedCount: deleted.length,
    };
  } catch (error: any) {
    console.error('deleteAllDbLeads failed:', error?.message);
    return { success: false, error: error?.message };
  }
}
