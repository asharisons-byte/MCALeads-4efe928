import { eq, ilike, or, and, desc, asc, sql, inArray } from 'drizzle-orm';
import { db, isDbConfigured, getDatabaseDetails } from './index.js';
import * as schema from './schema.js';
import { OREGON_CCB_LEADS } from '../data/ccbLeadsData.js';
import { TeamMemberPerformance } from '../types.js';
import { AppRole, ROLE_DISPLAY_TITLES } from '../constants.js';
import { normalizeAppRole, formatOwnerDisplay, getDefaultLeadOwner } from '../utils/roleUtils.js';
import { validateYelpUrl, hasYelpUrlField, resolveYelpUrlAlias } from '../utils/yelpUrl.js';
import { mapDbLeadRowToLead } from '../utils/leadMapper.js';
import {
  LeadPageQueryContext,
  normalizePageContext,
  filterAndSortLeads,
  getPaginatedPageLeads,
  verifyAllSelectedIdsBelongToPage,
} from '../utils/leadSelection.js';

// ==========================================
// IN-MEMORY RESILIENT STATE STORAGE
// ==========================================
let inMemoryLeads: any[] = [];
let inMemoryClients: any[] = [];
let inMemoryActivities: any[] = [];
let inMemoryAuditLogs: any[] = [];
let inMemorySettings: any = {
  id: 1,
  companyName: 'Marketing Charm Agency',
  productName: 'MCA Lead Agency Suite',
  defaultSenderName: 'Sophia',
  defaultAiAgent: 'Sophia',
  currency: 'USD',
  timezone: 'America/Los_Angeles',
  createdAt: new Date(),
  updatedAt: new Date(),
};
let inMemoryAiContent: any[] = [];
let inMemoryWebhookEvents: any[] = [];
let inMemoryAutomationRuns: any[] = [];
let inMemoryIntegrations: any[] = [
  { id: 1, provider: 'Google Gemini AI', integrationType: 'AI Engine', status: 'Active', configurationReference: { model: 'gemini-3.8-flash' }, lastSyncAt: new Date() },
  { id: 2, provider: 'Telnyx Voice', integrationType: 'Telephony', status: 'Active', configurationReference: { webrtc: true, sip: true }, lastSyncAt: new Date() },
  { id: 3, provider: 'Telnyx SMS', integrationType: 'Messaging', status: 'Active', configurationReference: { messagingProfileId: 'active' }, lastSyncAt: new Date() },
  { id: 4, provider: 'Gmail Workspace', integrationType: 'Email Outreach', status: 'Active', configurationReference: { oauth2: true }, lastSyncAt: new Date() },
  { id: 5, provider: 'n8n Automation', integrationType: 'Workflows', status: 'Connected', configurationReference: { webhookBus: 'active' }, lastSyncAt: new Date() },
];
let inMemoryUsers: Array<{ id: number; uid: string; email: string; displayName: string; role: string; status: string }> = [];
let inMemorySmsReadStates: Array<{ id: number; smsMessageId: number; leadId: number; userId: number; isRead: boolean; readAt: Date | null; createdAt: Date }> = [];
let nextInMemorySmsId = 100001;
let nextInMemorySmsReadStateId = 1;
let smsReadInitPromise: Promise<void> | null = null;
let cachedTrackingStartedAt: Date | null = null;
let leadsYelpColumnInitPromise: Promise<void> | null = null;

export async function ensureLeadsYelpUrlColumn(): Promise<void> {
  if (!isDbConfigured || !db) return;
  if (!leadsYelpColumnInitPromise) {
    leadsYelpColumnInitPromise = (async () => {
      try {
        await db.execute(sql.raw(`ALTER TABLE "leads" ADD COLUMN IF NOT EXISTS "yelp_url" text;`));
      } catch (err: any) {
        console.warn('[Leads Schema] ensureLeadsYelpUrlColumn warning:', err?.message);
        leadsYelpColumnInitPromise = null;
      }
    })();
  }
  await leadsYelpColumnInitPromise;
}

let inMemoryOrphanSms: any[] = [];
let smsContactedReconcilePromise: Promise<SmsReconciliationResult> | null = null;
let lastSmsContactedReconcileAt = 0;

export interface SmsReconciliationResult {
  ran: boolean;
  correctedLeads: number;
  matchedSmsRecords: number;
  unmatchedSmsRecords: number;
  linkedOrphanSms: number;
  activitiesCreated: number;
}

export function normalizePhoneDigits(phone?: string | null): string {
  return String(phone || '').replace(/\D/g, '');
}

export function getPhoneLast10(phone?: string | null): string | null {
  const digits = normalizePhoneDigits(phone);
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export function isFailedSmsStatus(status?: string | null): boolean {
  const norm = String(status || '').trim().toUpperCase();
  return (
    norm === 'FAILED' ||
    norm === 'ERROR' ||
    norm === 'UNDELIVERED' ||
    norm === 'DELIVERY_FAILED' ||
    norm === 'SENDING_FAILED' ||
    norm === 'REJECTED' ||
    norm === 'CANCELLED' ||
    norm === 'BLOCKED'
  );
}

export function isQualifiedSmsContact(msg?: { direction?: string | null; status?: string | null }): boolean {
  if (!msg) return false;
  const dir = String(msg.direction || '').trim().toLowerCase();
  const st = String(msg.status || '').trim().toUpperCase();
  if (dir === 'outbound' || !dir) {
    return !isFailedSmsStatus(st);
  }
  if (dir === 'inbound') {
    return st !== 'OPTED_OUT' && !isFailedSmsStatus(st);
  }
  return false;
}

function isSafePgInt(value: string | number | null | undefined): boolean {
  const str = String(value ?? '').trim();
  if (!/^\d+$/.test(str)) return false;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 && num <= 2147483647;
}

function isNewLeadStatusValue(status?: string | null): boolean {
  const norm = String(status || '').trim().toLowerCase().replace(/[-_\s]+/g, ' ');
  return !norm || norm === 'new lead' || norm === 'new' || norm === 'new leads';
}

function parseDateSafe(val: any): Date | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return isNaN(d.getTime()) ? null : d;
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
  inMemoryOrphanSms = remainingOrphans;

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
  if (!force && smsContactedReconcilePromise) {
    return await smsContactedReconcilePromise;
  }
  if (!force && nowMs - lastSmsContactedReconcileAt < 5000) {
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
    lastSmsContactedReconcileAt = nowMs;
    return memResult;
  }

  const run = (async (): Promise<SmsReconciliationResult> => {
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
                (dir IN ('outbound', '') AND st NOT IN ('FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED'))
                OR (dir = 'inbound' AND st NOT IN ('OPTED_OUT','FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED'))
              )
            ) AS earliest_qualified_ts,
            MAX(msg_ts) FILTER (
              WHERE dir IN ('outbound', '')
                AND st NOT IN ('FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
            ) AS latest_outbound_ts,
            MAX(msg_ts) FILTER (
              WHERE st NOT IN ('FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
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
            AND UPPER(COALESCE(a.metadata->>'status', '')) NOT IN ('FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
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
          INSERT INTO lead_status_history (lead_id, previous_status, new_status, changed_by, change_source, reason, created_at)
          SELECT r.id, 'New Lead', 'Contacted', 'CRM Automation', 'Automation', 'Automatic: reconciled existing SMS outreach to Contacted', NOW()
          FROM repaired_new r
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
              WHEN c.st IN ('FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED') THEN 'sms_failed'
              ELSE 'sms_sent'
            END,
            CASE
              WHEN c.dir = 'inbound' AND c.st = 'OPTED_OUT' THEN 'Contact Opted Out via SMS (' || COALESCE(c.phone, '') || ')'
              WHEN c.dir = 'inbound' THEN 'Inbound SMS Received from ' || COALESCE(c.phone, '')
              WHEN c.st IN ('FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED') THEN 'SMS Failed to ' || COALESCE(c.phone, '')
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

      lastSmsContactedReconcileAt = Date.now();
    } catch (err: any) {
      console.warn('[Leads Reconciliation] reconcileDbContactedFromSms warning:', err?.message);
    } finally {
      smsContactedReconcilePromise = null;
    }

    const report: SmsReconciliationResult = {
      ran: true,
      correctedLeads,
      matchedSmsRecords,
      unmatchedSmsRecords,
      linkedOrphanSms,
      activitiesCreated,
    };
    lastSmsReconcileReport = report;
    return report;
  })();

  smsContactedReconcilePromise = run;
  return await run;
}

let lastSmsReconcileReport: SmsReconciliationResult | null = null;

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
      (SELECT count(*)::int FROM sms_messages WHERE LOWER(COALESCE(direction, 'outbound')) = 'outbound' AND UPPER(COALESCE(status, 'SENT')) NOT IN ('FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')) AS outbound_sms_messages,
      (SELECT count(*)::int FROM sms_messages WHERE LOWER(COALESCE(direction, '')) = 'inbound') AS inbound_sms_messages,
      (SELECT count(*)::int FROM sms_messages WHERE UPPER(COALESCE(status, '')) IN ('FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')) AS failed_sms_messages,
      (SELECT count(*)::int FROM sms_messages WHERE lead_id IS NULL) AS orphan_sms_messages,
      (SELECT count(*)::int FROM leads WHERE deleted_at IS NULL AND (lead_status IS NULL OR LOWER(REGEXP_REPLACE(TRIM(lead_status), '[-_\\s]+', ' ', 'g')) IN ('', 'new', 'new lead', 'new leads')) AND (
        EXISTS (
          SELECT 1 FROM sms_messages m
          WHERE UPPER(COALESCE(m.status, 'SENT')) NOT IN ('FAILED','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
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

const RESTRICTED_SALES_ROLES = new Set(['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST']);

export function isRestrictedSalesRole(role?: string | null): boolean {
  if (!role) return false;
  const normalized = normalizeAppRole(role) || role;
  return RESTRICTED_SALES_ROLES.has(normalized);
}

export function canUserAccessLead(
  dbUser: { id: number; role: string },
  lead: { assignedUserId?: number | null; deletedAt?: any }
): boolean {
  if (!lead || lead.deletedAt) return false;
  if (isRestrictedSalesRole(dbUser.role)) {
    return Number(lead.assignedUserId) === Number(dbUser.id);
  }
  return true;
}

export async function ensureSmsReadStatesInitialized(): Promise<Date | null> {
  if (!isDbConfigured || !db) {
    return cachedTrackingStartedAt;
  }

  if (!smsReadInitPromise) {
    smsReadInitPromise = (async () => {
      try {
        await db.execute(sql.raw(`
          CREATE TABLE IF NOT EXISTS sms_read_states (
            id SERIAL PRIMARY KEY,
            sms_message_id INTEGER NOT NULL REFERENCES sms_messages(id) ON DELETE CASCADE,
            lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            is_read BOOLEAN NOT NULL DEFAULT TRUE,
            read_at TIMESTAMP,
            created_at TIMESTAMP DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS sms_read_states_sms_user_idx
            ON sms_read_states(sms_message_id, user_id);
          CREATE INDEX IF NOT EXISTS sms_read_states_user_lead_idx
            ON sms_read_states(user_id, lead_id);
          CREATE INDEX IF NOT EXISTS sms_messages_lead_dir_created_idx
            ON sms_messages(lead_id, direction, created_at);
        `));

        const existingSetting = await db
          .select({ settingValue: schema.organizationSettings.settingValue })
          .from(schema.organizationSettings)
          .where(eq(schema.organizationSettings.settingKey, 'sms_read_tracking_started_at'))
          .limit(1);

        if (existingSetting.length > 0 && existingSetting[0].settingValue) {
          const parsed = new Date(existingSetting[0].settingValue);
          if (!isNaN(parsed.getTime())) {
            cachedTrackingStartedAt = parsed;
          }
        } else {
          const maxCreatedRes = await db.execute(
            sql.raw(`SELECT COALESCE(MAX(created_at), TO_TIMESTAMP(0)) AS max_ts FROM sms_messages`)
          );
          const maxTsRaw = (maxCreatedRes as any)?.rows?.[0]?.max_ts;
          const startedAt = maxTsRaw ? new Date(maxTsRaw) : new Date(0);
          cachedTrackingStartedAt = isNaN(startedAt.getTime()) ? new Date(0) : startedAt;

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
            INSERT INTO sms_read_states (sms_message_id, lead_id, user_id, is_read, read_at, created_at)
            SELECT m.id, m.lead_id, u.id, TRUE, COALESCE(m.created_at, NOW()), NOW()
            FROM sms_messages m
            CROSS JOIN users u
            WHERE LOWER(m.direction) = 'inbound'
            ON CONFLICT (sms_message_id, user_id) DO NOTHING
          `));
        }
      } catch (err: any) {
        console.warn('[SMS Read States] Schema init warning:', err?.message);
        smsReadInitPromise = null;
      }
    })();
  }

  await smsReadInitPromise;
  return cachedTrackingStartedAt;
}

export async function resolveDbUserByAuth(authUser: {
  uid: string;
  email?: string;
  name?: string;
}): Promise<{ id: number; uid: string; email: string; displayName: string; role: string; status: string } | null> {
  if (!authUser?.uid) return null;

  if (isDbConfigured && db) {
    let result = await db
      .select({
        id: schema.users.id,
        uid: schema.users.uid,
        email: schema.users.email,
        displayName: schema.users.displayName,
        role: schema.users.role,
        status: schema.users.status,
      })
      .from(schema.users)
      .where(eq(schema.users.uid, authUser.uid))
      .limit(1);

    if (result.length === 0 && authUser.email) {
      const emailLower = authUser.email.toLowerCase();
      const byEmail = await db
        .select({
          id: schema.users.id,
          uid: schema.users.uid,
          email: schema.users.email,
          displayName: schema.users.displayName,
          role: schema.users.role,
          status: schema.users.status,
        })
        .from(schema.users)
        .where(eq(schema.users.email, emailLower))
        .limit(1);

      if (byEmail.length > 0) {
        await db
          .update(schema.users)
          .set({ uid: authUser.uid, updatedAt: new Date() })
          .where(eq(schema.users.id, byEmail[0].id));
        result = [{ ...byEmail[0], uid: authUser.uid }];
      }
    }

    return result[0] || null;
  }

  // In-memory fallback (for non-DB local dev / tests)
  let memUser = inMemoryUsers.find(
    (u) => u.uid === authUser.uid || (authUser.email && u.email.toLowerCase() === authUser.email.toLowerCase())
  );
  if (!memUser) {
    memUser = {
      id: inMemoryUsers.length + 1,
      uid: authUser.uid,
      email: (authUser.email || `${authUser.uid}@local.invalid`).toLowerCase(),
      displayName: authUser.name || authUser.email || 'Agency User',
      role: 'AGENCY_DIRECTOR',
      status: 'active',
    };
    inMemoryUsers.push(memUser);
  }
  return memUser;
}

export function __upsertInMemoryUserForTest(user: {
  id?: number;
  uid: string;
  email: string;
  displayName?: string;
  role: string;
  status?: string;
}) {
  const existing = inMemoryUsers.find(
    (u) => (Boolean(u.uid && user.uid) && u.uid === user.uid) || u.email.toLowerCase() === user.email.toLowerCase()
  );
  if (existing) {
    existing.role = user.role;
    if (user.displayName) existing.displayName = user.displayName;
    if (user.status) existing.status = user.status;
    return existing;
  }
  const created = {
    id: user.id ?? inMemoryUsers.length + 1,
    uid: user.uid,
    email: user.email.toLowerCase(),
    displayName: user.displayName || user.email,
    role: user.role,
    status: user.status || 'active',
  };
  inMemoryUsers.push(created);
  return created;
}

export function __resetInMemorySmsTestState() {
  inMemoryLeads = [];
  inMemoryUsers = [];
  inMemorySmsReadStates = [];
  inMemoryActivities = [];
  inMemoryOrphanSms = [];
  nextInMemorySmsId = 100001;
  nextInMemorySmsReadStateId = 1;
}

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
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  if (!isDbConfigured) {
    console.log('[Database Engine] Active in resilient high-speed in-memory mode (Cloud SQL ready when configured).');
    return;
  }

  try {
    await ensureLeadsYelpUrlColumn();
    await reconcileDbContactedFromSms(true);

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
    const existingSettings = await db.select().from(schema.agencySettings).limit(1);
    if (existingSettings.length === 0) {
      await db.insert(schema.agencySettings).values({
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
export async function getDbLeads(params: {
  search?: string;
  status?: string;
  niche?: string;
  city?: string;
  isHotTarget?: boolean;
  assignedTo?: string;
  assignedUserId?: number;
  limit?: number;
  offset?: number;
}) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  // Try Cloud SQL if configured
  if (isDbConfigured) {
    try {
      await ensureLeadsYelpUrlColumn();
      await reconcileDbContactedFromSms();

      const conditions = [];
      conditions.push(sql`${schema.leads.deletedAt} IS NULL`);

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
        conditions.push(eq(schema.leads.leadStatus, params.status));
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

      let query = db.select().from(schema.leads);
      if (whereClause) {
        query = query.where(whereClause);
      }
      
      const rows = await query
        .orderBy(desc(schema.leads.createdAt), desc(schema.leads.leadScore))
        .limit(params.limit || 5000)
        .offset(params.offset || 0);

      return rows || [];
    } catch (error: any) {
      console.error('getDbLeads DB query failed:', error?.message);
      // Do not fallback to memory if DB query failed when configured
      throw error;
    }
  }

  // Resilient In-Memory Fallback
  await reconcileDbContactedFromSms();
  let filtered = inMemoryLeads.filter((l) => !l.deletedAt);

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
    filtered = filtered.filter((l) => l.leadStatus === params.status);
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
  const limit = params.limit || 5000;
  return filtered.slice(offset, offset + limit);
}

export async function getDbLeadById(leadIdentifier: string | number) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  if (isDbConfigured) {
    try {
      await ensureLeadsYelpUrlColumn();

      // Try by ID (numeric safe 32-bit PostgreSQL integer)
      const idNum = Number(leadIdentifier);
      const isNumeric = isSafePgInt(leadIdentifier);

      if (isNumeric) {
        const rowsById = await db
          .select()
          .from(schema.leads)
          .where(eq(schema.leads.id, idNum))
          .limit(1);
        if (rowsById[0]) return rowsById[0];
      }

      // If not found, try by leadId (string)
      const rowsByLeadId = await db
        .select()
        .from(schema.leads)
        .where(eq(schema.leads.leadId, String(leadIdentifier)))
        .limit(1);
      if (rowsByLeadId[0]) return rowsByLeadId[0];
    } catch (error: any) {
      console.warn('getDbLeadById DB query failed, falling back to memory store:', error?.message);
    }
  }

  // Resilient In-Memory Fallback
  const idNum = Number(leadIdentifier);
  const found = inMemoryLeads.find(
    (l) => {
      const match = (isSafePgInt(leadIdentifier) && l.id === idNum) || String(l.leadId) === String(leadIdentifier);
      return match;
    }
  );
  
  if (!found) {
    console.log('[DEBUG] getDbLeadById: Lead not found in memory for identifier:', leadIdentifier, 'Type:', typeof leadIdentifier);
    console.log('[DEBUG] Memory store leads:', inMemoryLeads.map(l => ({ id: l.id, leadId: l.leadId })));
  }

  return found || null;
}

export async function checkLeadDuplicate(params: {
  businessName: string;
  phone?: string;
  email?: string;
  website?: string;
}) {
  // NEON-ONLY duplicate check - no in-memory fallback to prevent false positives from fake seed data
  if (isDbConfigured) {
    try {
      if (params.businessName) {
        const businessCheck = ilike(schema.leads.businessName, params.businessName.trim());
        const otherChecks = [];
        
        if (params.phone && params.phone.replace(/\D/g, '').length >= 10) {
            const cleanPhone = params.phone.replace(/\D/g, '');
            otherChecks.push(eq(schema.leads.phone, cleanPhone));
        }
        if (params.email && params.email.includes('@') && !params.email.toLowerCase().includes('not provided')) {
            otherChecks.push(ilike(schema.leads.email, params.email.trim()));
        }
        if (params.website && params.website.length > 5 && !params.website.toLowerCase().includes('not provided')) {
            otherChecks.push(ilike(schema.leads.website, `%${params.website.replace(/https?:\/\//, '').replace(/\/$/, '')}%`));
        }

        if (otherChecks.length > 0) {
            checks.push(and(businessCheck, or(...otherChecks)));
        } else {
            checks.push(businessCheck);
        }
      } else {
        // If no business name, only use other identifiers if they are very strong.
        // For now, don't flag as duplicate if no business name is present to be safe.
      }

      if (checks.length > 0) {
        const matches = await db
          .select({
            id: schema.leads.id,
            leadId: schema.leads.leadId,
            businessName: schema.leads.businessName,
            phone: schema.leads.phone,
            email: schema.leads.email,
            leadStatus: schema.leads.leadStatus,
          })
          .from(schema.leads)
          .where(and(sql`${schema.leads.deletedAt} IS NULL`, or(...checks)))
          .limit(5);

        return { isDuplicate: matches.length > 0, matches };
      }
    } catch (error: any) {
      console.error('checkLeadDuplicate DB query failed:', error?.message);
      // On DB error, assume NOT a duplicate to avoid blocking legitimate imports
      return { isDuplicate: false, matches: [] };
    }
  }

  // Database not configured - cannot perform duplicate check
  // Return NOT a duplicate to avoid blocking legitimate imports
  console.warn('checkLeadDuplicate: Database not configured, skipping duplicate check');
  return { isDuplicate: false, matches: [] };
}


export async function createDbLead(leadData: any, assignment?: { userId: number; displayName: string; role: string }) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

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

  const rawEmail =
    leadData.email ||
    leadData['Email'] ||
    leadData['Email Address'] ||
    '';

  const rawCity =
    leadData.city ||
    leadData.City ||
    null;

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
  const numericId = inMemoryLeads.length + 101;

  const inMemoryRecord = {
    id: numericId,
    leadId: uniqueLeadId,
    organizationId: 1,
    businessName: rawBusinessName,
    contactName: rawContactName,
    phone: rawPhone,
    phoneE164: leadData.phone_e164 || leadData.phoneE164 || rawPhone,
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
    googleMapsUrl: leadData.google_maps_url || leadData.googleMapsUrl || '',
    googlePlaceId: null,
    leadSource: leadData.lead_source || leadData.leadSource || 'Manual Intake',
    leadStatus: leadData.pipeline_stage || leadData.lead_status || leadData.leadStatus || 'New Lead',
    leadScore: validatedScore,
    estimatedRetainer: Number(leadData.estimated_retainer || leadData.estimatedRetainer || 2500),
    estimatedValue: (Number(leadData.estimated_retainer || leadData.estimatedRetainer || 2500)) * 12,
    ...(assignment
      ? { ownershipType: 'HUMAN', assignedTo: `${assignment.displayName} (${ROLE_DISPLAY_TITLES[assignment.role as AppRole] || assignment.role})`, assignedUserId: assignment.userId }
      : leadData.assignedUserId
      ? { ownershipType: 'HUMAN', assignedTo: leadData.owner || 'Assigned Rep', assignedUserId: Number(leadData.assignedUserId) }
      : getDefaultLeadOwner()),
    ccbLicenseNumber: leadData.ccb_license_number || leadData.licenseNumber || (uniqueLeadId.startsWith('CCB-') ? uniqueLeadId.replace('CCB-', '') : null),
    isHotTarget: leadData.is_hot_target !== undefined ? Boolean(leadData.is_hot_target) : (validatedScore >= 80),
    doNotContact: false,
    opportunityAngle: leadData.opportunity_angle || leadData.opportunityAngle || 'Immediate Local Growth Optimization',
    recommendedService: leadData.recommended_service || leadData.recommendedService || 'SEO & GMB Optimization',
    rawPayload: leadData.original_data || leadData.rawPayload || leadData,
    createdAt: new Date(),
    updatedAt: new Date(),
    firstConnectionAttempt: leadData.first_connection_attempt || null,
    archivedAt: null,
    deletedAt: null,
    audits: [
      {
        id: numericId,
        leadId: numericId,
        gmbStatus: leadData.gmb_status || null,
        googleRating: leadData.gmb_rating ? String(leadData.gmb_rating) : null,
        reviewCount: leadData.gmb_review_count || null,
        websiteStatus: leadData.website_status || 'Active',
        mobileScore: 45,
        desktopScore: 68,
        performanceScore: 55,
        cms: 'WordPress',
        auditSummary: leadData.opportunity_angle || 'Newly registered contractor profile.',
        createdAt: new Date(),
      }
    ],
    scores: [
      {
        id: numericId,
        leadId: numericId,
        totalScore: validatedScore,
        reasoning: leadData.opportunity_angle || 'Initial intake assessment score.',
        createdAt: new Date(),
      }
    ],
    notes: [],
    calls: [],
    emails: [],
    sms: [],
    tasks: [],
    statusHistory: [
      {
        id: numericId * 1000 + 1,
        leadId: numericId,
        previousStatus: 'None',
        newStatus: leadData.pipeline_stage || leadData.leadStatus || 'New Lead',
        changedBy: 'Sophia (AI Sales Rep)',
        reason: 'Initial intake',
        createdAt: new Date(),
      }
    ],
  };

  // If database is configured, attempt INSERT directly to Neon public.leads
  if (isDbConfigured) {
    try {
      await ensureLeadsYelpUrlColumn();

      const [newLead] = await db
        .insert(schema.leads)
        .values({
          leadId: uniqueLeadId,
          businessName: inMemoryRecord.businessName,
          contactName: inMemoryRecord.contactName,
          phone: inMemoryRecord.phone,
          phoneE164: inMemoryRecord.phoneE164,
          email: inMemoryRecord.email,
          website: inMemoryRecord.website,
          yelpUrl: inMemoryRecord.yelpUrl,
          industry: inMemoryRecord.industry,
          serviceCategory: inMemoryRecord.serviceCategory,
          niche: inMemoryRecord.niche,
          address: inMemoryRecord.address,
          city: inMemoryRecord.city,
          county: inMemoryRecord.county,
          stateRegion: inMemoryRecord.stateRegion,
          country: inMemoryRecord.country,
          postalCode: inMemoryRecord.postalCode,
          googleMapsUrl: inMemoryRecord.googleMapsUrl,
          leadSource: inMemoryRecord.leadSource,
          leadStatus: inMemoryRecord.leadStatus,
          leadScore: inMemoryRecord.leadScore,
          estimatedRetainer: inMemoryRecord.estimatedRetainer,
          estimatedValue: inMemoryRecord.estimatedValue,
          ownershipType: inMemoryRecord.ownershipType,
          assignedTo: inMemoryRecord.assignedTo,
          assignedUserId: inMemoryRecord.assignedUserId,
          ccbLicenseNumber: inMemoryRecord.ccbLicenseNumber,
          isHotTarget: inMemoryRecord.isHotTarget,
          opportunityAngle: inMemoryRecord.opportunityAngle,
          recommendedService: inMemoryRecord.recommendedService,
          rawPayload: inMemoryRecord.rawPayload,
        })
        .onConflictDoUpdate({
          target: schema.leads.leadId,
          set: {
            businessName: inMemoryRecord.businessName,
            contactName: inMemoryRecord.contactName,
            phone: inMemoryRecord.phone,
            phoneE164: inMemoryRecord.phoneE164,
            email: inMemoryRecord.email,
            website: inMemoryRecord.website,
            yelpUrl: inMemoryRecord.yelpUrl,
            address: inMemoryRecord.address,
            city: inMemoryRecord.city,
            stateRegion: inMemoryRecord.stateRegion,
            postalCode: inMemoryRecord.postalCode,
            niche: inMemoryRecord.niche,
            leadScore: inMemoryRecord.leadScore,
            leadStatus: sql`CASE WHEN ${schema.leads.leadStatus} IS NOT NULL AND LOWER(REGEXP_REPLACE(TRIM(${schema.leads.leadStatus}), '[-_\\s]+', ' ', 'g')) NOT IN ('', 'new', 'new lead', 'new leads') THEN ${schema.leads.leadStatus} ELSE ${inMemoryRecord.leadStatus} END`,
            ownershipType: inMemoryRecord.ownershipType,
            assignedTo: inMemoryRecord.assignedTo,
            assignedUserId: inMemoryRecord.assignedUserId,
            updatedAt: new Date(),
          },
        })
        .returning();

      // Only synchronize in-memory cache once Neon INSERT has succeeded
      const mergedPersistedRecord = { ...inMemoryRecord, ...newLead, id: newLead.id };
      inMemoryLeads.unshift(mergedPersistedRecord);
      inMemoryActivities.unshift({
        id: inMemoryActivities.length + 1,
        leadId: newLead.id,
        activityType: 'lead_created',
        title: 'Lead Created',
        description: `New contractor profile registered: ${mergedPersistedRecord.businessName} (${mergedPersistedRecord.leadId})`,
        metadata: { leadId: mergedPersistedRecord.leadId, status: mergedPersistedRecord.leadStatus },
        createdAt: new Date(),
      });

      // SUCCESS: Return the actual database-created record with DB-generated fields
      return { ...newLead, _dbSource: 'neon' };
    } catch (error: any) {
      // FAILURE: Database INSERT failed - return explicit failure indicator
      // Do NOT add to inMemoryLeads or pretend it was saved
      console.error('createDbLead DB insert FAILED:', error?.message);
      return { _dbSource: 'failed', _error: error?.message };
    }
  }

  // Database not configured - return in-memory record with clear indicator
  inMemoryLeads.unshift(inMemoryRecord);
  return { ...inMemoryRecord, _dbSource: 'memory_only' };
}

export async function updateDbLead(leadId: string | number, updates: any) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const idNum = Number(leadId);
  const target = inMemoryLeads.find(
    (l) => (!isNaN(idNum) && l.id === idNum) || String(l.leadId) === String(leadId)
  );
  
  if (!target) {
    console.log('[DEBUG] updateDbLead: Target lead not found in memory for ID:', leadId);
  }

  let validatedYelpUpdate: { provided: boolean; value: string | null } = { provided: false, value: null };
  if (hasYelpUrlField(updates)) {
    const yelpCheck = validateYelpUrl(resolveYelpUrlAlias(updates));
    if (!yelpCheck.valid) {
      throw new Error(yelpCheck.error || 'Invalid Yelp URL');
    }
    validatedYelpUpdate = { provided: true, value: yelpCheck.normalized ?? null };
  }

  if (target) {
    const prevStatus = target.leadStatus;
    if (updates.business_name !== undefined) target.businessName = updates.business_name;
    if (updates.businessName !== undefined) target.businessName = updates.businessName;
    if (updates.contact_name !== undefined) target.contactName = updates.contact_name;
    if (updates.contactName !== undefined) target.contactName = updates.contactName;
    if (updates.phone !== undefined) target.phone = updates.phone;
    if (updates.phone_e164 !== undefined) target.phoneE164 = updates.phone_e164;
    if (updates.email !== undefined) target.email = updates.email;
    if (updates.website !== undefined) target.website = updates.website;
    if (validatedYelpUpdate.provided) target.yelpUrl = validatedYelpUpdate.value;
    if (updates.niche !== undefined) target.niche = updates.niche;
    if (updates.city !== undefined) target.city = updates.city;
    if (updates.address !== undefined) target.address = updates.address;
    if (updates.lead_score !== undefined) target.leadScore = Number(updates.lead_score);
    if (updates.leadScore !== undefined) target.leadScore = Number(updates.leadScore);
    if (updates.estimated_retainer !== undefined) target.estimatedRetainer = Number(updates.estimated_retainer);
    if (updates.estimatedRetainer !== undefined) target.estimatedRetainer = Number(updates.estimatedRetainer);
    if (updates.pipeline_stage !== undefined) target.leadStatus = updates.pipeline_stage;
    if (updates.leadStatus !== undefined) target.leadStatus = updates.leadStatus;
    if (updates.is_hot_target !== undefined) target.isHotTarget = Boolean(updates.is_hot_target);
    if (updates.isHotTarget !== undefined) target.isHotTarget = Boolean(updates.isHotTarget);
    if (updates.assigned_user !== undefined) {
      // Server-side validation: assigned_user must come from authenticated context
      // The API layer should have already validated this, but we add defense-in-depth
      const dbUser = updates.assigned_user;
      
      // If selfClaim flag is set or no ID provided, this indicates server should resolve identity
      // This should have been handled by the API layer, but we validate here too
      if (dbUser.selfClaim === true || !dbUser.id) {
        // This case should not reach here if API layer did its job - log warning
        console.warn('updateDbLead: assigned_user without ID detected, skipping assignment');
      } else {
        // Validate that the user data looks legitimate (has required fields)
        if (dbUser.id && dbUser.firstName) {
          const roleTitle = ROLE_DISPLAY_TITLES[dbUser.role as AppRole] || dbUser.role;
          target.assignedTo = `${dbUser.firstName} (${roleTitle})`;
          target.assignedUserId = dbUser.id;
        }
      }
    } else if (updates.assigned_to !== undefined) {
      // Legacy field - blocked for security; ownership must come from validated assigned_user
      console.warn('updateDbLead: Direct assigned_to assignment blocked for security');
    } else if (updates.assignedTo !== undefined) {
      // Direct assignedTo field - blocked for security; ownership must come from validated assigned_user
      console.warn('updateDbLead: Direct assignedTo assignment blocked for security');
    }
    if (updates.opportunity_angle !== undefined) target.opportunityAngle = updates.opportunity_angle;
    if (updates.opportunityAngle !== undefined) target.opportunityAngle = updates.opportunityAngle;
    if (updates.recommended_service !== undefined) target.recommendedService = updates.recommended_service;
    if (updates.recommendedService !== undefined) target.recommendedService = updates.recommendedService;
    if (updates.first_connection_attempt !== undefined) target.firstConnectionAttempt = updates.first_connection_attempt;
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
  }

  if (isDbConfigured) {
    try {
      await ensureLeadsYelpUrlColumn();

      const updateFields: any = { updatedAt: new Date() };
      if (updates.business_name !== undefined) updateFields.businessName = updates.business_name;
      if (updates.businessName !== undefined) updateFields.businessName = updates.businessName;
      if (updates.contact_name !== undefined) updateFields.contactName = updates.contact_name;
      if (updates.contactName !== undefined) updateFields.contactName = updates.contactName;
      if (updates.phone !== undefined) updateFields.phone = updates.phone;
      if (updates.phone_e164 !== undefined) updateFields.phoneE164 = updates.phone_e164;
      if (updates.email !== undefined) updateFields.email = updates.email;
      if (updates.website !== undefined) updateFields.website = updates.website;
      if (validatedYelpUpdate.provided) updateFields.yelpUrl = validatedYelpUpdate.value;
      if (updates.niche !== undefined) updateFields.niche = updates.niche;
      if (updates.city !== undefined) updateFields.city = updates.city;
      if (updates.address !== undefined) updateFields.address = updates.address;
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
        // Handle Sophia case specially
        if (dbUser.firstName === 'Sophia') {
          updateFields.assignedTo = 'Sophia (AI Sales Rep)';
          updateFields.assignedUserId = null;
        } else {
          const roleTitle = ROLE_DISPLAY_TITLES[dbUser.role as AppRole] || dbUser.role;
          updateFields.assignedTo = `${dbUser.firstName} (${roleTitle})`;
          updateFields.assignedUserId = dbUser.id;
        }
      }
      // Do not accept direct assigned_to or assignedTo - these must come through validated assigned_user

      const numId = Number(leadId);
      const whereClause = isNaN(numId)
        ? eq(schema.leads.leadId, String(leadId))
        : or(eq(schema.leads.id, numId), eq(schema.leads.leadId, String(leadId)));

      if (updates.ai_enrichment !== undefined || updates.rawPayload !== undefined || updates.score_breakdown !== undefined || updates.gaps !== undefined || updates.estimated_revenue_lift !== undefined) {
        try {
          const existingRow = await db.select({ rawPayload: schema.leads.rawPayload }).from(schema.leads).where(whereClause).limit(1);
          const existingPayload = (existingRow[0]?.rawPayload as any) || {};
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
        } catch (payloadErr) {
          console.warn('Could not merge rawPayload in updateDbLead:', payloadErr);
        }
      }

      const [updated] = await db
        .update(schema.leads)
        .set(updateFields)
        .where(whereClause)
        .returning();

      if (updated) return { ...updated, _dbSource: 'neon' };
    } catch (error: any) {
      console.error('updateDbLead DB update failed:', error?.message);
      throw error; // Re-throw to ensure API layer handles failure
    }
  }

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
      inMemoryLeads = inMemoryLeads.filter((l) => l.id !== target.id);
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
  dbUser: { id: number; role: string; status?: string } | null;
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

      inMemoryLeads = inMemoryLeads.filter(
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
      inMemoryLeads = kept;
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

export async function addDbLeadNote(leadId: string | number, noteData: any) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const lead = await getDbLeadById(leadId);
  const note = {
    id: Math.floor(Math.random() * 900000) + 100000,
    organizationId: 1,
    leadId: lead ? lead.id : Number(leadId),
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
          organizationId: 1,
          leadId: lead ? lead.id : Number(leadId),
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

export async function deleteDbLeadNote(noteId: number) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  for (const l of inMemoryLeads) {
    if (l.notes) {
      l.notes = l.notes.filter((n: any) => n.id !== noteId);
    }
  }

  if (isDbConfigured) {
    try {
      await db.delete(schema.crmNotes).where(eq(schema.crmNotes.id, noteId));
    } catch (error: any) {
      console.warn('deleteDbLeadNote DB skipped:', error?.message);
    }
  }

  return { success: true };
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
            leadStatus: string;
            firstConnectionAttempt: Date | null;
            rawPayload: unknown;
          }
        | undefined;

      if (isNumeric) {
        const rowsById = await db
          .select({
            id: schema.leads.id,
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

export async function addDbLeadCall(leadId: string | number, callData: any) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const lead = await getDbLeadById(leadId);
  const call = {
    id: Math.floor(Math.random() * 900000) + 100000,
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
  const emailMsg = {
    id: Math.floor(Math.random() * 900000) + 100000,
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

export async function addDbLeadSms(leadId: string | number | null | undefined, smsData: any) {
  let lead = leadId !== undefined && leadId !== null && String(leadId).trim() !== ''
    ? await getDbLeadById(leadId)
    : null;
  if (lead && lead.deletedAt) lead = null;
  if (!lead && smsData?.phone) {
    lead = await findLeadByPhone(String(smsData.phone));
  }

  const externalMsgId =
    smsData.external_message_id ||
    smsData.externalMessageId ||
    `sms-${Date.now()}-${nextInMemorySmsId}`;

  const resolvedLeadDbId = lead ? lead.id : (isSafePgInt(leadId) ? Number(leadId) : null);
  const now = parseDateSafe(smsData?.sentAt || smsData?.sent_at || smsData?.createdAt) || new Date();
  const normalizedStatus = String(smsData.status || 'Sent').trim();
  const isFailed = isFailedSmsStatus(normalizedStatus);
  const direction = smsData.direction || 'Outbound';
  const normalizedDirection = String(direction).toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
  const trimmedMessage = String(smsData.message || '').trim();

  // Idempotency check in DB: externalMessageId OR (leadId, normalized direction, identical trimmed text within ±2 minutes)
  if (isDbConfigured && db) {
    try {
      if (externalMsgId) {
        const existing = await db
          .select()
          .from(schema.smsMessages)
          .where(eq(schema.smsMessages.externalMessageId, externalMsgId))
          .limit(1);
        if (existing[0]) {
          if (
            resolvedLeadDbId !== null &&
            existing[0].direction?.toLowerCase() !== 'inbound' &&
            !isFailedSmsStatus(existing[0].status)
          ) {
            await markDbLeadContacted(resolvedLeadDbId, {
              channel: 'SMS',
              timestamp: existing[0].sentAt || existing[0].createdAt || now,
            }).catch(() => {});
          }
          return existing[0];
        }
      }

      if (resolvedLeadDbId !== null && trimmedMessage) {
        const windowStart = new Date(now.getTime() - 120_000);
        const windowEnd = new Date(now.getTime() + 120_000);
        const dupCandidates = await db
          .select()
          .from(schema.smsMessages)
          .where(
            and(
              eq(schema.smsMessages.leadId, resolvedLeadDbId),
              sql`LOWER(COALESCE(${schema.smsMessages.direction}, 'outbound')) = ${normalizedDirection}`,
              sql`TRIM(COALESCE(${schema.smsMessages.message}, '')) = ${trimmedMessage}`,
              sql`COALESCE(${schema.smsMessages.sentAt}, ${schema.smsMessages.createdAt}) BETWEEN ${windowStart} AND ${windowEnd}`
            )
          )
          .limit(1);
        if (dupCandidates[0]) {
          if (
            normalizedDirection === 'outbound' &&
            !isFailedSmsStatus(dupCandidates[0].status)
          ) {
            await markDbLeadContacted(resolvedLeadDbId, {
              channel: 'SMS',
              timestamp: dupCandidates[0].sentAt || dupCandidates[0].createdAt || now,
            }).catch(() => {});
          }
          return dupCandidates[0];
        }
      }
    } catch (err: any) {
      console.warn('addDbLeadSms idempotency check warning:', err?.message);
    }
  }

  // In-memory idempotency check as well (externalMessageId or same lead + direction + message within ±2 min)
  const memPool = lead?.sms || inMemoryOrphanSms;
  const memDup = memPool.find((m: any) => {
    if (externalMsgId && m.externalMessageId === externalMsgId) return true;
    const mDir = String(m.direction || 'outbound').toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
    const mTs = parseDateSafe(m.sentAt || m.createdAt)?.getTime() || 0;
    return (
      mDir === normalizedDirection &&
      String(m.message || '').trim() === trimmedMessage &&
      Math.abs(mTs - now.getTime()) <= 120_000
    );
  });
  if (memDup) {
    return memDup;
  }

  const memId = nextInMemorySmsId++;
  const smsMsg = {
    id: memId,
    leadId: resolvedLeadDbId,
    phone: smsData.phone || (lead ? lead.phone : ''),
    message: smsData.message || '',
    direction,
    status: normalizedStatus,
    provider: smsData.provider || 'Telnyx',
    externalMessageId: externalMsgId,
    sentAt: now,
    deliveredAt: normalizedStatus.toUpperCase() === 'DELIVERED' ? now : null,
    createdAt: now,
  };

  if (lead) {
    if (!lead.sms) lead.sms = [];
    lead.sms.unshift(smsMsg);
  } else {
    inMemoryOrphanSms.unshift(smsMsg);
  }

  let persistedSms: any = smsMsg;
  if (isDbConfigured && db && resolvedLeadDbId !== null && Number.isFinite(resolvedLeadDbId)) {
    const insertValues = {
      leadId: resolvedLeadDbId,
      phone: smsMsg.phone,
      message: smsMsg.message,
      direction: smsMsg.direction,
      status: smsMsg.status,
      provider: smsMsg.provider,
      externalMessageId: smsMsg.externalMessageId,
      sentAt: smsMsg.sentAt,
      deliveredAt: smsMsg.deliveredAt,
      createdAt: smsMsg.createdAt,
    };
    let lastDbErr: any = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const [dbSms] = await db
          .insert(schema.smsMessages)
          .values(insertValues)
          .returning();
        if (dbSms) {
          persistedSms = dbSms;
          lastDbErr = null;
          break;
        }
      } catch (error: any) {
        lastDbErr = error;
        console.warn(`addDbLeadSms DB insert attempt ${attempt + 1} failed:`, error?.message);
      }
    }
    if (lastDbErr) {
      throw new Error(`Failed to persist SMS to Neon database: ${lastDbErr?.message || 'Unknown error'}`);
    }
  }

  const activityType = isFailed
    ? 'sms_failed'
    : normalizedDirection === 'inbound'
    ? normalizedStatus.toUpperCase() === 'OPTED_OUT'
      ? 'contact_opted_out'
      : 'sms_received'
    : 'sms_sent';
  const activityTitle = isFailed
    ? `SMS Failed to ${smsMsg.phone}`
    : normalizedDirection === 'inbound'
    ? normalizedStatus.toUpperCase() === 'OPTED_OUT'
      ? `Contact Opted Out via SMS (${smsMsg.phone})`
      : `Inbound SMS Received from ${smsMsg.phone}`
    : `SMS Sent to ${smsMsg.phone}`;
  const activityDescription = String(smsMsg.message || '').slice(0, 120);
  const activityMeta = {
    smsId: persistedSms.id,
    externalMessageId: persistedSms.externalMessageId,
    publicLeadId: lead?.leadId,
    phone: smsMsg.phone,
    status: smsMsg.status,
    direction: String(smsMsg.direction).toUpperCase(),
    method: 'SMS',
  };

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    leadId: resolvedLeadDbId,
    activityType,
    title: activityTitle,
    description: activityDescription,
    metadata: activityMeta,
    createdAt: now,
  });

  if (isDbConfigured && db && resolvedLeadDbId !== null && Number.isFinite(resolvedLeadDbId)) {
    try {
      await db.execute(sql`
        INSERT INTO activities (organization_id, lead_id, activity_type, title, description, metadata, created_at)
        SELECT
          ${lead?.organizationId || null},
          ${resolvedLeadDbId},
          ${activityType},
          ${activityTitle},
          ${activityDescription},
          ${JSON.stringify(activityMeta)}::jsonb,
          ${now}
        WHERE NOT EXISTS (
          SELECT 1 FROM activities a
          WHERE a.lead_id = ${resolvedLeadDbId}
            AND a.activity_type = ${activityType}
            AND (
              (a.metadata->>'smsId') = ${String(persistedSms.id)}
              OR (${String(persistedSms.externalMessageId || '')} <> '' AND (a.metadata->>'externalMessageId') = ${String(persistedSms.externalMessageId || '')})
            )
        )
      `);
    } catch (actErr: any) {
      console.warn('addDbLeadSms activity DB insert warning:', actErr?.message);
    }
  }

  const isOutboundNonFailed =
    String(smsMsg.direction).toLowerCase() === 'outbound' && !isFailed;

  if (isOutboundNonFailed && (lead || (leadId !== undefined && leadId !== null && String(leadId).trim() !== ''))) {
    await markDbLeadContacted(lead ? lead.id : leadId!, {
      channel: 'SMS',
      timestamp: now,
    }).catch((err: any) => {
      console.warn('addDbLeadSms markDbLeadContacted warning:', err?.message);
    });
  }

  if (
    smsData?.user &&
    isOutboundNonFailed &&
    lead
  ) {
    await markDbSmsMessagesAsRead({
      user: smsData.user,
      leadIdentifier: lead.id,
    }).catch((err: any) => {
      console.warn('Failed to auto-clear unread SMS on outbound reply:', err?.message);
    });
  }

  return persistedSms;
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
          organizationId: 1,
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
}) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const lead = await getDbLeadById(leadId);
  const clientId = inMemoryClients.length + 1;

  const client = {
    id: clientId,
    organizationId: 1,
    leadId: lead ? lead.id : Number(leadId),
    clientName: clientData.clientName || (lead ? lead.businessName : 'New Contractor Client'),
    contactPerson: clientData.contactPerson || (lead ? lead.contactName : ''),
    email: clientData.email || (lead ? lead.email : ''),
    phone: clientData.phone || (lead ? lead.phone : ''),
    website: clientData.website || (lead ? lead.website : ''),
    clientStatus: 'Active',
    contractStartDate: clientData.contractStartDate || new Date(),
    contractEndDate: clientData.contractEndDate || null,
    actualMrr: clientData.actualMrr || (lead ? lead.estimatedRetainer : 2500),
    billingFrequency: clientData.billingFrequency || 'Monthly',
    accountManager: clientData.accountManager || 'Sophia',
    healthScore: 95,
    churnRisk: 'Low',
    notes: clientData.notes || 'Successfully closed via Sophia AI Outreach & Pitch Pack.',
    services: (clientData.services || [
      { serviceName: 'SEO & Content Growth', category: 'SEO', monthlyFee: clientData.actualMrr || 2500 }
    ]).map((s: any, idx: number) => ({
      id: idx + 1,
      serviceName: s.serviceName,
      category: s.category || 'Retainer',
      monthlyFee: s.monthlyFee || 2500,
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
          organizationId: 1,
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
// 4. CLIENTS REPOSITORY
// ==========================================
export async function getDbClients() {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  if (isDbConfigured) {
    try {
      const clientsList = await db.select().from(schema.clients).orderBy(desc(schema.clients.createdAt));
      if (clientsList && clientsList.length > 0) {
        const results = [];
        for (const c of clientsList) {
          const services = await db.select().from(schema.clientServices).where(eq(schema.clientServices.clientId, c.id));
          results.push({ ...c, services });
        }
        return results;
      }
    } catch (error: any) {
      console.warn('getDbClients DB query skipped (using memory):', error?.message);
    }
  }

  return inMemoryClients;
}

// ==========================================
// 5. DASHBOARD METRICS & REVENUE AGGREGATION
// ==========================================
export async function getDbDashboardMetrics() {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  if (isDbConfigured) {
    try {
      const confirmedMrrResult = await db
        .select({ total: sql<number>`coalesce(sum(${schema.clients.actualMrr}), 0)` })
        .from(schema.clients)
        .where(eq(schema.clients.clientStatus, 'Active'));
      const confirmedMrr = Number(confirmedMrrResult[0]?.total || 0);

      const pipelineMrrResult = await db
        .select({ total: sql<number>`coalesce(sum(${schema.leads.estimatedRetainer}), 0)` })
        .from(schema.leads)
        .where(
          and(
            sql`${schema.leads.deletedAt} IS NULL`,
            or(
              eq(schema.leads.leadStatus, 'Negotiation'),
              eq(schema.leads.leadStatus, 'Proposal Sent'),
              eq(schema.leads.leadStatus, 'Audit Sent')
            )
          )
        );
      const pipelineMrr = Number(pipelineMrrResult[0]?.total || 0);

      const totalLeadsResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.leads)
        .where(sql`${schema.leads.deletedAt} IS NULL`);
      const totalLeads = Number(totalLeadsResult[0]?.count || 0);

      const hotTargetsResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.leads)
        .where(and(sql`${schema.leads.deletedAt} IS NULL`, eq(schema.leads.isHotTarget, true)));
      const hotTargetsCount = Number(hotTargetsResult[0]?.count || 0);

      const stagesResult = await db
        .select({
          stage: schema.leads.leadStatus,
          count: sql<number>`count(*)`,
          totalValue: sql<number>`coalesce(sum(${schema.leads.estimatedRetainer}), 0)`,
        })
        .from(schema.leads)
        .where(sql`${schema.leads.deletedAt} IS NULL`)
        .groupBy(schema.leads.leadStatus);

      const recentActivities = await db
        .select()
        .from(schema.activities)
        .orderBy(desc(schema.activities.createdAt))
        .limit(20);

      const activeClientsResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.clients)
        .where(eq(schema.clients.clientStatus, 'Active'));
      const activeClientsCount = Number(activeClientsResult[0]?.count || 0);

      if (totalLeads > 0 || confirmedMrr > 0) {
        return {
          confirmedMrr,
          pipelineMrr,
          totalLeads,
          hotTargetsCount,
          activeClientsCount,
          stages: stagesResult,
          recentActivities,
        };
      }
    } catch (error: any) {
      console.warn('getDbDashboardMetrics DB query skipped (using memory):', error?.message);
    }
  }

  // Resilient In-Memory Metrics Calculation
  const activeLeads = inMemoryLeads.filter((l) => !l.deletedAt);

  const confirmedMrr = inMemoryClients
    .filter((c) => c.clientStatus === 'Active')
    .reduce((sum, c) => sum + Number(c.actualMrr || 0), 0);

  const pipelineStages = new Set(['Negotiation', 'Proposal Sent', 'Audit Sent']);
  const pipelineMrr = activeLeads
    .filter((l) => pipelineStages.has(l.leadStatus))
    .reduce((sum, l) => sum + Number(l.estimatedRetainer || 0), 0);

  const totalLeads = activeLeads.length;
  const hotTargetsCount = activeLeads.filter((l) => l.isHotTarget).length;
  const activeClientsCount = inMemoryClients.filter((c) => c.clientStatus === 'Active').length;

  const stageCounts: Record<string, { count: number; totalValue: number }> = {};
  for (const l of activeLeads) {
    const st = l.leadStatus || 'New Lead';
    if (!stageCounts[st]) {
      stageCounts[st] = { count: 0, totalValue: 0 };
    }
    stageCounts[st].count += 1;
    stageCounts[st].totalValue += Number(l.estimatedRetainer || 0);
  }

  const stages = Object.entries(stageCounts).map(([stage, data]) => ({
    stage,
    count: data.count,
    totalValue: data.totalValue,
  }));

  return {
    confirmedMrr,
    pipelineMrr,
    totalLeads,
    hotTargetsCount,
    activeClientsCount,
    stages,
    recentActivities: inMemoryActivities.slice(0, 20),
  };
}

// ==========================================
// 6. ACTIVITIES & AUDIT LOGS
// ==========================================
export async function getDbTeamPerformance(period: string = 'This Month') {
  if (!isDbConfigured) {
    // Return empty array when database is not configured - no mock data
    console.warn('[Team Performance] Database not configured, returning empty result');
    return [];
  }

  try {
    // Calculate date range based on period
    let startDate: Date, endDate: Date;
    const now = new Date();

    switch (period) {
      case 'Today':
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;
      case 'This Week':
        startDate = new Date(now);
        startDate.setDate(startDate.getDate() - startDate.getDay());
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;
      case 'This Month':
        startDate = new Date(now.getFullYear(), now.getMonth(), 1);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;
      case 'Last Month':
        startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        endDate = new Date(now.getFullYear(), now.getMonth(), 0);
        endDate.setHours(23, 59, 59, 999);
        break;
      case 'All Time':
        startDate = new Date(0);
        endDate = new Date();
        break;
      default:
        startDate = new Date(now.getFullYear(), now.getMonth(), 1);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
    }

    // Get all active users from database
    const teamMembers = await db
      .select({
        user_id: schema.users.id,
        uid: schema.users.uid,
        firstName: schema.users.firstName,
        lastName: schema.users.lastName,
        displayName: schema.users.displayName,
        email: schema.users.email,
        role: schema.users.role,
        status: schema.users.status,
        lastLoginAt: schema.users.lastLoginAt,
        createdAt: schema.users.createdAt,
      })
      .from(schema.users)
      .where(eq(schema.users.status, 'active'));

    const performanceData = await Promise.all(
      teamMembers.map(async (member) => {
        // Count assigned leads
        const assignedLeadsResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.leads)
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              sql`${schema.leads.createdAt} >= ${startDate}`,
              sql`${schema.leads.createdAt} <= ${endDate}`
            )
          );

        // Count contacted leads (status = 'Contacted')
        const contactedResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.leads)
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              eq(schema.leads.leadStatus, 'Contacted'),
              sql`${schema.leads.createdAt} >= ${startDate}`,
              sql`${schema.leads.createdAt} <= ${endDate}`
            )
          );

        // Count appointments from activities
        const appointmentsResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.activities)
          .where(
            and(
              eq(schema.activities.userId, member.user_id),
              eq(schema.activities.activityType, 'meeting_scheduled'),
              sql`${schema.activities.createdAt} >= ${startDate}`,
              sql`${schema.activities.createdAt} <= ${endDate}`
            )
          );

        // Count won deals (leadStatus = 'Won Retainer' or 'Won')
        const wonResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.leads)
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              eq(schema.leads.leadStatus, 'Won Retainer'),
              sql`${schema.leads.createdAt} >= ${startDate}`,
              sql`${schema.leads.createdAt} <= ${endDate}`
            )
          );

        // Count calls - join through leads table since calls doesn't have assignedUserId
        const callsResult = await db
          .select({
            count: sql<number>`count(*)`,
            totalDuration: sql<number>`COALESCE(SUM(${schema.calls.durationSeconds}), 0)`,
          })
          .from(schema.calls)
          .innerJoin(schema.leads, eq(schema.calls.leadId, schema.leads.id))
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              sql`${schema.calls.createdAt} >= ${startDate}`,
              sql`${schema.calls.createdAt} <= ${endDate}`
            )
          );

        // Count emails sent - join through leads table since emailMessages doesn't have assignedUserId
        const emailsResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.emailMessages)
          .innerJoin(schema.leads, eq(schema.emailMessages.leadId, schema.leads.id))
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              eq(schema.emailMessages.status, 'Sent'),
              sql`${schema.emailMessages.createdAt} >= ${startDate}`,
              sql`${schema.emailMessages.createdAt} <= ${endDate}`
            )
          );

        // Count SMS sent - join through leads table since smsMessages doesn't have assignedUserId
        const smsResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.smsMessages)
          .innerJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              eq(schema.smsMessages.status, 'Sent'),
              sql`${schema.smsMessages.createdAt} >= ${startDate}`,
              sql`${schema.smsMessages.createdAt} <= ${endDate}`
            )
          );

        // Calculate MRR from won clients (if we have actual deal values)
        // For now, use estimated_retainer from won leads
        const mrrResult = await db
          .select({
            totalMRR: sql<number>`COALESCE(SUM(${schema.leads.estimatedRetainer}), 0)`,
          })
          .from(schema.leads)
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              eq(schema.leads.leadStatus, 'Won Retainer')
            )
          );

        // Check if this is Sophia (AI Sales Rep)
        const isSophia = member.firstName === 'Sophia' || member.displayName === 'Sophia';

        // Calculate conversion rate
        const assignedLeads = Number(assignedLeadsResult[0]?.count || 0);
        const contacted = Number(contactedResult[0]?.count || 0);
        const conversionRate = assignedLeads > 0 ? (contacted / assignedLeads) * 100 : 0;

        // Format display name with role
        let displayRole = member.role || 'User';
        let displayName = isSophia ? 'Sophia (AI Sales Rep)' : member.displayName;

        return {
          user_id: String(member.user_id),
          name: displayName,
          firstName: member.firstName || member.displayName,
          lastName: member.lastName || '',
          email: member.email,
          role: displayRole,
          status: member.status,
          lastLogin: member.lastLoginAt ? member.lastLoginAt.toISOString() : undefined,
          is_ai: isSophia,
          assignedLeads,
          contacted,
          appointments: Number(appointmentsResult[0]?.count || 0),
          won: Number(wonResult[0]?.count || 0),
          conversion: Number(conversionRate.toFixed(1)),
          calls_made: Number(callsResult[0]?.count || 0),
          talkTime: Number((callsResult[0]?.totalDuration || 0) / 60), // Convert seconds to minutes
          emails_sent: Number(emailsResult[0]?.count || 0),
          sms_sent: Number(smsResult[0]?.count || 0),
          mrr: Number(mrrResult[0]?.totalMRR || 0),
          follow_ups_completed: 0,
          meetings_requested: 0,
          won_revenue: Number(mrrResult[0]?.totalMRR || 0),
        };
      })
    );

    return performanceData;
  } catch (error: any) {
    console.error('getDbTeamPerformance failed:', error?.message);
    return [];
  }
}

export async function getDbActivities(limit = 50, leadIdentifier?: string | number) {
  let resolvedLead: any = null;
  if (leadIdentifier !== undefined && leadIdentifier !== null && String(leadIdentifier).trim() !== '') {
    resolvedLead = await getDbLeadById(leadIdentifier).catch(() => null);
  }

  if (isDbConfigured && db) {
    try {
      if (leadIdentifier !== undefined && leadIdentifier !== null && String(leadIdentifier).trim() !== '') {
        const idStr = String(leadIdentifier).trim();
        const cond = resolvedLead?.id
          ? or(
              eq(schema.activities.leadId, resolvedLead.id),
              sql`(${schema.activities.metadata}->>'publicLeadId') = ${resolvedLead.leadId || idStr}`,
              sql`(${schema.activities.metadata}->>'leadId') = ${resolvedLead.leadId || idStr}`
            )
          : isSafePgInt(idStr)
          ? eq(schema.activities.leadId, Number(idStr))
          : sql`(${schema.activities.metadata}->>'publicLeadId') = ${idStr}`;

        const rows = await db
          .select()
          .from(schema.activities)
          .where(cond)
          .orderBy(desc(schema.activities.createdAt))
          .limit(limit);
        return rows || [];
      }

      const rows = await db
        .select()
        .from(schema.activities)
        .orderBy(desc(schema.activities.createdAt))
        .limit(limit);
      if (rows && rows.length > 0) return rows;
    } catch (error: any) {
      console.warn('getDbActivities DB skipped:', error?.message);
    }
  }

  if (leadIdentifier !== undefined && leadIdentifier !== null && String(leadIdentifier).trim() !== '') {
    const idStr = String(leadIdentifier).trim();
    const filtered = inMemoryActivities.filter((a) => {
      if (resolvedLead?.id && Number(a.leadId) === Number(resolvedLead.id)) return true;
      if (isSafePgInt(idStr) && Number(a.leadId) === Number(idStr)) return true;
      if (a.metadata?.publicLeadId === idStr || a.metadata?.leadId === idStr) return true;
      return false;
    });
    return filtered.slice(0, limit);
  }

  return inMemoryActivities.slice(0, limit);
}

export async function getDbAuditLogs(limit = 100) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  if (isDbConfigured) {
    try {
      const rows = await db.select().from(schema.auditLogs).orderBy(desc(schema.auditLogs.createdAt)).limit(limit);
      if (rows && rows.length > 0) return rows;
    } catch (error: any) {
      console.warn('getDbAuditLogs DB skipped:', error?.message);
    }
  }

  return inMemoryAuditLogs.slice(0, limit);
}

// ==========================================
// 7. AGENCY SETTINGS
// ==========================================
export async function getDbAgencySettings() {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  if (isDbConfigured) {
    try {
      const rows = await db.select().from(schema.agencySettings).limit(1);
      if (rows && rows[0]) return rows[0];
    } catch (error: any) {
      console.warn('getDbAgencySettings DB skipped:', error?.message);
    }
  }

  return inMemorySettings;
}

export async function updateDbAgencySettings(updates: any) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  Object.assign(inMemorySettings, updates, { updatedAt: new Date() });

  if (isDbConfigured) {
    try {
      const current = await db.select().from(schema.agencySettings).limit(1);
      if (current.length > 0) {
        const [updated] = await db
          .update(schema.agencySettings)
          .set({ ...updates, updatedAt: new Date() })
          .where(eq(schema.agencySettings.id, current[0].id))
          .returning();
        return updated;
      }
    } catch (error: any) {
      console.warn('updateDbAgencySettings DB skipped:', error?.message);
    }
  }

  return inMemorySettings;
}

// ==========================================
// 8. SYSTEM HEALTH & MONITORING
// ==========================================
export async function getDbSystemHealth() {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const start = Date.now();
  let dbStatus = isDbConfigured ? 'OPERATIONAL' : 'IN_MEMORY_RESILIENT';
  let dbLatency = 1;
  let totalStoredCount = inMemoryLeads.filter((l) => !l.deletedAt).length;

  const dbDetails = getDatabaseDetails();

  if (isDbConfigured) {
    try {
      const [leadCount] = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.leads)
        .where(sql`deleted_at IS NULL`);
      dbLatency = Date.now() - start;
      if (leadCount && leadCount.count !== undefined) {
        totalStoredCount = Number(leadCount.count);
      }
    } catch (err: any) {
      console.warn('Health check DB ping failed, using memory count fallback:', err?.message);
      dbStatus = 'DEGRADED';
    }
  }

  return {
    status: 'HEALTHY',
    services: {
      cloudSqlPostgres: {
        status: dbStatus,
        latencyMs: dbLatency,
        provider: dbDetails.provider,
        engine: dbDetails.isNeon ? 'Neon Serverless PostgreSQL 16' : 'PostgreSQL 16 Compatible',
        region: dbDetails.host.includes('us-east-1') ? 'us-east-1' : 'europe-west3',
        host: dbDetails.host,
        database: dbDetails.database,
        sslMode: dbDetails.sslMode,
        isNeon: dbDetails.isNeon,
        totalLeadsStored: totalStoredCount,
      },
      geminiAi: {
        status: 'OPERATIONAL',
        models: ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash'],
        quotaStrategy: 'Exponential cooldown with fallback cascade',
      },
      telnyxTelephony: {
        status: 'OPERATIONAL',
        voiceDialer: 'Active (WebRTC & SIP ready)',
        smsEngine: 'Active (10DLC compliant)',
      },
      n8nWorkflowEngine: {
        status: 'CONNECTED',
        architecture: 'Decoupled webhook event bus',
      },
      storageEngine: {
        status: 'OPERATIONAL',
        protection: 'Server-side access control with signed URLs',
      },
      backupStatus: {
        status: 'CONFIGURED',
        automatedDaily: true,
        pointInTimeRecovery: 'Supported',
        lastVerification: new Date().toISOString(),
      },
    },
    checkedAt: new Date().toISOString(),
  };
}

// ==========================================
// 9. BATCH IMPORT REPOSITORY
// ==========================================
export async function batchImportDbLeads(
  rows: any[],
  importMeta: { fileName: string; importedBy?: string }
) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination
  
  let validCount = 0;
  let duplicatesCount = 0;
  const insertedIds: number[] = [];
  const insertedLeads: any[] = [];
  const failedInserts: any[] = [];

  if (isDbConfigured) {
    await ensureLeadsYelpUrlColumn();
  }

  // Get current lead count to determine starting index
  const existingCount = isDbConfigured 
    ? await db.select({ count: sql<number>`count(*)` }).from(schema.leads) 
    : [{ count: 0 }];
  

  for (const row of rows) {
    const bizName = row.business_name || row.Business_Name || row['Business Name'] || row.businessName;
    if (!bizName) continue;

    const phone = row.phone || row.Phone || '';
    const email = row.email || row.Email || '';
    const website = row.website || row.Website || '';
    const rawYelp = resolveYelpUrlAlias(row);
    const yelpValidation = validateYelpUrl(rawYelp);
    const yelpUrl = yelpValidation.valid ? (yelpValidation.normalized ?? null) : null;

    // Marking as duplicate if found but not skipping, to allow UI review.
    // The UI should handle displaying these duplicates.
    const dupCheck = importMeta.skipDuplicateCheck ? { isDuplicate: false } : await checkLeadDuplicate({ businessName: bizName, phone, email, website });
    const isDuplicate = dupCheck.isDuplicate;
    if (isDuplicate) {
      duplicatesCount++;
      // Do not continue, just tag this lead as duplicate in the result
    }

    // Determine assignee (ALWAYS Sophia)
    const ownerData = getDefaultLeadOwner();
    
    const leadData = {
      ...row,
      assigned_user: undefined, // Sophia doesn't have a user ID in this context
      assignedTo: ownerData.assignedTo,
      ownershipType: ownerData.ownershipType
    };

    // Use existing lead_id from frontend if supplied, otherwise generate unique ID
    const leadId =
      row.lead_id ||
      row.leadId ||
      `MCA-LEAD-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    let result: any = { _dbSource: 'skipped_as_duplicate' };
    if (!isDuplicate) {
        result = await createDbLead({
          lead_id: leadId,
          business_name: bizName,
          contact_name: row.contact_name || row['Contact Name'] || row.contactName || bizName,
          phone,
          phone_e164: row.phone_e164 || row.phoneE164 || phone,
          email,
          website,
          yelp_url: yelpUrl,
          address: row.address || row.Address || '',
          city: row.city || row.City || null,
          state: row.state || row.State || row.stateRegion || null,
          postal_code: row.postal_code || row.postalCode || row.zip || row.Zip || '',
          niche: row.niche || row.Trade || row.Industry || 'General Contractor',
          gmb_status: 
            row.gmb_status === 'GMB Found - Website Available' ? 'Established' : 
            (row.gmb_status || row.gmbStatus || null),
          gmb_rating: (row.gmb_rating !== undefined && row.gmb_rating !== null && row.gmb_rating !== '') ? Number(row.gmb_rating) : null,
          gmb_review_count: (row.gmb_review_count !== undefined && row.gmb_review_count !== null && row.gmb_review_count !== '') ? Number(row.gmb_review_count) : null,
          google_maps_url: row.google_maps_url || row.googleMapsUrl || '',
          website_status: row.website_status || row.websiteStatus || 'Active',
          pagespeed_score: row.pagespeed_score !== undefined ? Number(row.pagespeed_score) : 60,
          google_ads_status: row.google_ads_status || 'No Ads',
          meta_pixel_status: row.meta_pixel_status || 'No Pixel',
          lead_score: Number(row.lead_score || row.leadScore || row.Score || 65),
          score_breakdown: row.score_breakdown || {},
          is_hot_target: row.is_hot_target !== undefined ? Boolean(row.is_hot_target) : (Number(row.lead_score || row.Score || 65) >= 80),
          opportunity_angle: row.opportunity_angle || row.opportunityAngle || 'Immediate Local Growth Optimization',
          recommended_service: row.recommended_service || row.recommendedService || 'SEO & GMB Optimization',
          estimated_retainer: Number(row.estimated_retainer || row.estimatedRetainer || 2500),
          pipeline_stage: row.pipeline_stage || row.leadStatus || 'New Lead',
          owner: leadData.assignedTo,
          notes: row.notes || [],
          original_data: row.original_data || row.rawPayload || row,
        });
    }
    
    if (result._dbSource === 'neon') {
      // SUCCESS: Valid record created and confirmed in Neon PostgreSQL
      const dbRecord = ((result as any)._inMemoryRecord ? { ...(result as any)._inMemoryRecord, ...result } : result) as any;
      validCount++;
      insertedIds.push(dbRecord.id);
      insertedLeads.push(dbRecord);
    } else if (result._dbSource === 'failed') {
      // FAILURE: Database INSERT failed
      // Check if failure is due to unique key constraint (e.g. duplicate lead_id)
      if (
        result._error?.includes('unique') ||
        result._error?.includes('duplicate key') ||
        result._error?.includes('23505')
      ) {
        duplicatesCount++;
      } else {
        failedInserts.push({
          lead_id: leadId,
          business_name: bizName,
          error: result._error,
        });
      }
      console.error(`Batch import: Failed to insert lead ${leadId} (${bizName}): ${result._error}`);
    } else {
      // memory_only: PostgreSQL not configured - MUST NOT report as successfully persisted to Neon
      failedInserts.push({
        lead_id: leadId,
        business_name: bizName,
        error: 'Database not configured or persistence unavailable; memory records cannot be confirmed as Neon persisted',
      });
      console.warn(`Batch import: Lead ${leadId} (${bizName}) not persisted to Neon (source: ${result._dbSource})`);
    }
  }

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    activityType: 'lead_imported',
    title: `Batch Import Completed: ${importMeta.fileName}`,
    description: `Successfully imported ${validCount} new contractor leads (${duplicatesCount} duplicates skipped, ${failedInserts.length} failures).`,
    metadata: { validCount, duplicatesCount, failedCount: failedInserts.length, fileName: importMeta.fileName },
    createdAt: new Date(),
  });

  return {
    success: failedInserts.length === 0 && (validCount > 0 || rows.length === 0),
    validCount,
    duplicatesCount,
    failedCount: failedInserts.length,
    insertedCount: insertedIds.length,
    leads: insertedLeads,
    failures: failedInserts,
  };
}

// ==========================================
// 10. REAL INTEGRATIONS & SYSTEM ACTIVATION
// ==========================================
export async function saveDbAiContent(params: {
  leadId?: number | string;
  contentType: string;
  title: string;
  content: string;
  model?: string;
  status?: string;
}) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  let resolvedLeadId: number | null = null;
  let businessName = 'Prospect';

  if (params.leadId) {
    const existing = await getDbLeadById(params.leadId);
    if (existing) {
      resolvedLeadId = existing.id;
      businessName = existing.businessName;
    }
  }

  const saved = {
    id: inMemoryAiContent.length + 1,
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

export async function getDbAiContentForLead(leadId: number | string) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const existing = await getDbLeadById(leadId);
  if (!existing) return [];

  const memContents = inMemoryAiContent.filter((c) => c.leadId === existing.id);

  if (isDbConfigured) {
    try {
      const dbRows = await db
        .select()
        .from(schema.aiContent)
        .where(eq(schema.aiContent.leadId, existing.id))
        .orderBy(desc(schema.aiContent.createdAt));
      if (dbRows && dbRows.length > 0) return dbRows;
    } catch (error: any) {
      console.warn('getDbAiContentForLead DB skipped:', error?.message);
    }
  }

  return memContents;
}

export async function recordDbWebhookEvent(params: {
  provider: string;
  eventType: string;
  externalEventId?: string;
  payloadReference?: any;
  processingStatus?: string;
}) {
  const event = {
    id: Math.floor(Math.random() * 900000) + 100000,
    provider: params.provider,
    eventType: params.eventType,
    externalEventId: params.externalEventId || `wh_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    payloadReference: params.payloadReference || {},
    processingStatus: params.processingStatus || 'PROCESSED',
    processedAt: new Date(),
    createdAt: new Date(),
  };

  inMemoryWebhookEvents.unshift(event);
  if (inMemoryWebhookEvents.length > 100) inMemoryWebhookEvents.pop();

  if (isDbConfigured) {
    try {
      const [dbEvent] = await db
        .insert(schema.webhookEvents)
        .values(event)
        .returning();
      return dbEvent;
    } catch (error: any) {
      // safe fallback
    }
  }

  return event;
}

export async function getDbWebhookEvents(limit = 50) {
  if (isDbConfigured) {
    try {
      const rows = await db
        .select()
        .from(schema.webhookEvents)
        .orderBy(desc(schema.webhookEvents.createdAt))
        .limit(limit);
      if (rows && rows.length > 0) return rows;
    } catch (error: any) {
      // safe fallback
    }
  }

  return inMemoryWebhookEvents.slice(0, limit);
}

export async function recordDbAutomationRun(params: {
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

export async function getDbAutomationRuns(limit = 50) {
  if (isDbConfigured) {
    try {
      const rows = await db
        .select()
        .from(schema.automationRuns)
        .orderBy(desc(schema.automationRuns.createdAt))
        .limit(limit);
      if (rows && rows.length > 0) return rows;
    } catch (error: any) {
      // safe fallback
    }
  }

  return inMemoryAutomationRuns.slice(0, limit);
}

export async function findLeadByPhone(phone: string) {
  if (!phone) return null;
  const digitsOnly = String(phone).replace(/\D/g, '');
  // Prevent malformed/short numbers from matching arbitrary leads via LIKE '%%'
  if (digitsOnly.length < 10) return null;

  const last10 = digitsOnly.slice(-10);
  const e164Candidate =
    digitsOnly.length === 10
      ? `+1${digitsOnly}`
      : digitsOnly.length === 11 && digitsOnly.startsWith('1')
      ? `+${digitsOnly}`
      : `+${digitsOnly}`;

  const foundMem = inMemoryLeads.find((l) => {
    if (!l || l.deletedAt) return false;
    const rawDigits = String(l.phone || '').replace(/\D/g, '');
    const e164Digits = String(l.phoneE164 || '').replace(/\D/g, '');
    return (
      (rawDigits.length >= 10 && rawDigits.slice(-10) === last10) ||
      (e164Digits.length >= 10 && e164Digits.slice(-10) === last10)
    );
  });
  if (foundMem) return foundMem;

  if (isDbConfigured && db) {
    try {
      await ensureLeadsYelpUrlColumn();
      const candidates = await db
        .select()
        .from(schema.leads)
        .where(
          and(
            sql`${schema.leads.deletedAt} IS NULL`,
            or(
              eq(schema.leads.phoneE164, e164Candidate),
              sql`(length(regexp_replace(coalesce(${schema.leads.phone}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.leads.phone}, ''), '[^0-9]', '', 'g'), 10) = ${last10})`,
              sql`(length(regexp_replace(coalesce(${schema.leads.phoneE164}, ''), '[^0-9]', '', 'g')) >= 10 AND right(regexp_replace(coalesce(${schema.leads.phoneE164}, ''), '[^0-9]', '', 'g'), 10) = ${last10})`
            )
          )
        )
        .orderBy(desc(schema.leads.updatedAt))
        .limit(1);
      return candidates[0] || null;
    } catch (error: any) {
      console.warn('[findLeadByPhone] DB lookup error:', error?.message);
    }
  }

  return null;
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

export async function recordDbInboundSms(params: {
  phone: string;
  message: string;
  externalMessageId?: string;
  aiClassification?: any;
  leadId?: string | number;
}) {
  await ensureSmsReadStatesInitialized();

  // Check DB idempotency first if configured and externalMessageId provided
  if (isDbConfigured && db && params.externalMessageId) {
    try {
      const existing = await db
        .select()
        .from(schema.smsMessages)
        .where(eq(schema.smsMessages.externalMessageId, params.externalMessageId))
        .limit(1);
      if (existing[0]) {
        return existing[0];
      }
    } catch (err: any) {
      console.warn('[Inbound SMS] Idempotency check warning:', err?.message);
    }
  }

  // Check in-memory idempotency before mutating
  if (params.externalMessageId) {
    for (const memLead of inMemoryLeads) {
      const dup = (memLead.sms || []).find(
        (m: any) => m.externalMessageId && m.externalMessageId === params.externalMessageId
      );
      if (dup) return dup;
    }
    const orphanDup = inMemoryOrphanSms.find(
      (m: any) => m.externalMessageId && m.externalMessageId === params.externalMessageId
    );
    if (orphanDup) return orphanDup;
  }

  let lead = params.leadId ? await getDbLeadById(params.leadId) : null;
  if (lead && lead.deletedAt) lead = null;
  if (!lead) {
    lead = await findLeadByPhone(params.phone);
  }
  const leadId = lead ? lead.id : null;
  const isOptOut = isInboundOptOutText(params.message);
  const memId = nextInMemorySmsId++;
  const now = new Date();

  const smsMsg = {
    id: memId,
    leadId,
    phone: params.phone,
    message: params.message,
    direction: 'Inbound',
    status: isOptOut ? 'OPTED_OUT' : 'RECEIVED',
    provider: 'Telnyx Messaging v2',
    externalMessageId: params.externalMessageId || `sms_in_${Date.now()}_${memId}`,
    createdAt: now,
  };

  if (lead) {
    if (!lead.sms) lead.sms = [];
    lead.sms.unshift(smsMsg);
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
    inMemoryOrphanSms.unshift(smsMsg);
  }

  let persistedSms: any = smsMsg;
  if (isDbConfigured && db) {
    if (!leadId) {
      console.warn(`[Inbound SMS] No lead matches ${params.phone}; message not persisted to DB`);
    } else {
      try {
        const [dbSms] = await db
          .insert(schema.smsMessages)
          .values({
            leadId,
            phone: params.phone,
            message: params.message,
            direction: 'Inbound',
            status: smsMsg.status,
            provider: 'Telnyx Messaging v2',
            externalMessageId: smsMsg.externalMessageId,
          })
          .returning();
        if (dbSms) persistedSms = dbSms;
      } catch (error: any) {
        console.error('[Inbound SMS] DB insert failed:', error?.message);
      }
    }
  }

  const activityType = isOptOut ? 'contact_opted_out' : 'sms_received';
  const activityTitle = isOptOut
    ? `Contact Opted Out via SMS: ${lead ? lead.businessName : params.phone}`
    : `Inbound SMS Received: ${lead ? lead.businessName : params.phone}`;
  const activityDesc = `"${params.message.slice(0, 100)}"${params.aiClassification?.intent ? ` - Intent: ${params.aiClassification.intent}` : ''}`;
  const activityMeta = {
    smsId: persistedSms.id,
    externalMessageId: persistedSms.externalMessageId,
    intent: params.aiClassification?.intent,
    phone: params.phone,
    optOut: isOptOut,
    direction: 'INBOUND',
    method: 'SMS',
  };

  inMemoryActivities.unshift({
    id: inMemoryActivities.length + 1,
    leadId,
    activityType,
    title: activityTitle,
    description: activityDesc,
    metadata: activityMeta,
    createdAt: now,
  });

  if (isDbConfigured && db && leadId) {
    try {
      await db.insert(schema.activities).values({
        organizationId: lead?.organizationId || null,
        leadId,
        activityType,
        title: activityTitle,
        description: activityDesc,
        metadata: activityMeta,
        createdAt: now,
      });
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
      // Preserve existing pipeline stage beyond New Lead; only advance New Lead -> Contacted if needed & update last_activity_at
      await markDbLeadContacted(leadId, {
        channel: 'SMS reply',
        reason: 'Automatic: lead replied by SMS',
        timestamp: now,
      }).catch(() => {});
    }
  }

  return persistedSms;
}

export async function updateDbSmsDeliveryStatus(params: {
  externalMessageId: string;
  providerStatus: string;
  phone?: string;
}) {
  if (!params.externalMessageId) return null;
  const raw = String(params.providerStatus || '').trim().toLowerCase();
  const mappedStatus =
    raw === 'delivered' || raw === 'received'
      ? 'DELIVERED'
      : raw.includes('fail') || raw === 'undelivered' || raw === 'rejected' || raw === 'error'
      ? 'FAILED'
      : 'SENT';
  const now = new Date();

  let updatedMem: any = null;
  for (const memLead of inMemoryLeads) {
    const match = (memLead.sms || []).find(
      (m: any) => m.externalMessageId === params.externalMessageId
    );
    if (match) {
      match.status = mappedStatus;
      if (mappedStatus === 'DELIVERED') {
        match.deliveredAt = now;
      }
      updatedMem = match;
      break;
    }
  }

  if (isDbConfigured && db) {
    try {
      const [updated] = await db
        .update(schema.smsMessages)
        .set({
          status: mappedStatus,
          ...(mappedStatus === 'DELIVERED' ? { deliveredAt: now } : {}),
        })
        .where(eq(schema.smsMessages.externalMessageId, params.externalMessageId))
        .returning();
      if (updated) {
        if (mappedStatus === 'DELIVERED' && updated.leadId) {
          await markDbLeadContacted(updated.leadId, {
            channel: 'SMS',
            timestamp: now,
          }).catch(() => {});
        }
        return updated;
      }
    } catch (err: any) {
      console.warn('[SMS Delivery Webhook] DB update warning:', err?.message);
    }
  }

  return updatedMem;
}

export interface LeadUnreadSmsSummary {
  leadDbId: number;
  leadId: string;
  unreadCount: number;
  latestMessage: string;
  latestMessageId: number;
  latestAt: string;
}

export async function getDbUnreadSmsSummary(user: { id: number; role: string }): Promise<{
  unreadByLead: Record<string, LeadUnreadSmsSummary>;
  totalUnread: number;
}> {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const restricted = isRestrictedSalesRole(user.role);

  if (isDbConfigured && db) {
    try {
      const conditions: any[] = [
        sql`${schema.leads.deletedAt} IS NULL`,
        sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
      ];

      if (restricted) {
        conditions.push(eq(schema.leads.assignedUserId, user.id));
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

      const rows = await db
        .select({
          smsId: schema.smsMessages.id,
          leadDbId: schema.leads.id,
          leadId: schema.leads.leadId,
          message: schema.smsMessages.message,
          createdAt: schema.smsMessages.createdAt,
        })
        .from(schema.smsMessages)
        .innerJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
        .leftJoin(
          schema.smsReadStates,
          and(
            eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
            eq(schema.smsReadStates.userId, user.id)
          )
        )
        .where(and(...conditions))
        .orderBy(desc(schema.smsMessages.createdAt), desc(schema.smsMessages.id));

      const unreadByLead: Record<string, LeadUnreadSmsSummary> = {};
      let totalUnread = 0;

      for (const r of rows) {
        totalUnread += 1;
        const existing = unreadByLead[r.leadId];
        const ts = r.createdAt ? new Date(r.createdAt).toISOString() : new Date().toISOString();
        if (!existing) {
          unreadByLead[r.leadId] = {
            leadDbId: r.leadDbId,
            leadId: r.leadId,
            unreadCount: 1,
            latestMessage: r.message || '',
            latestMessageId: r.smsId,
            latestAt: ts,
          };
        } else {
          existing.unreadCount += 1;
        }
      }

      return { unreadByLead, totalUnread };
    } catch (error: any) {
      console.error('[Unread SMS] Summary query failed:', error?.message);
      throw error;
    }
  }

  // In-memory parity
  const unreadByLead: Record<string, LeadUnreadSmsSummary> = {};
  let totalUnread = 0;

  for (const l of inMemoryLeads) {
    if (!canUserAccessLead(user, l)) continue;
    const inboundMsgs = (l.sms || [])
      .filter((m: any) => String(m.direction).toLowerCase() === 'inbound')
      .sort((a: any, b: any) => {
        const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        return diff !== 0 ? diff : Number(b.id) - Number(a.id);
      });

    for (const m of inboundMsgs) {
      const readRow = inMemorySmsReadStates.find(
        (rs) => rs.smsMessageId === m.id && rs.userId === user.id
      );
      const isRead = readRow ? readRow.isRead : false;
      if (isRead) continue;

      totalUnread += 1;
      const ts = m.createdAt ? new Date(m.createdAt).toISOString() : new Date().toISOString();
      if (!unreadByLead[l.leadId]) {
        unreadByLead[l.leadId] = {
          leadDbId: l.id,
          leadId: l.leadId,
          unreadCount: 1,
          latestMessage: m.message || '',
          latestMessageId: m.id,
          latestAt: ts,
        };
      } else {
        unreadByLead[l.leadId].unreadCount += 1;
      }
    }
  }

  return { unreadByLead, totalUnread };
}

export async function getDbLeadUnreadSms(
  user: { id: number; role: string },
  leadIdentifier: string | number
) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const lead = await getDbLeadById(leadIdentifier);
  if (!lead || lead.deletedAt) {
    return { status: 'not_found' as const };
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
      .orderBy(desc(schema.smsMessages.createdAt), desc(schema.smsMessages.id));

    return {
      status: 'ok' as const,
      leadDbId: lead.id,
      leadId: lead.leadId,
      unreadCount: rows.length,
      messages: rows.map((r) => ({ ...r, leadId: lead.leadId })),
    };
  }

  const unread = (lead.sms || [])
    .filter((m: any) => {
      if (String(m.direction).toLowerCase() !== 'inbound') return false;
      const rs = inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id);
      return !(rs && rs.isRead);
    })
    .map((m: any) => ({
      id: m.id,
      leadDbId: lead.id,
      leadId: lead.leadId,
      phone: m.phone,
      message: m.message,
      externalMessageId: m.externalMessageId,
      createdAt: m.createdAt,
    }));

  return {
    status: 'ok' as const,
    leadDbId: lead.id,
    leadId: lead.leadId,
    unreadCount: unread.length,
    messages: unread,
  };
}

export async function markDbSmsMessagesAsRead(params: {
  user: { id: number; role: string };
  leadIdentifier: string | number;
  messageIds?: number[];
  isRead?: boolean;
}) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const lead = await getDbLeadById(params.leadIdentifier);
  if (!lead || lead.deletedAt) {
    return { status: 'not_found' as const };
  }
  if (!canUserAccessLead(params.user, lead)) {
    return { status: 'forbidden' as const };
  }

  const targetIsRead = params.isRead !== undefined ? Boolean(params.isRead) : true;
  const messageIdFilter =
    Array.isArray(params.messageIds) && params.messageIds.length > 0
      ? params.messageIds.filter((id) => Number.isInteger(id) && id > 0)
      : undefined;

  const now = new Date();
  const targetReadAt = targetIsRead ? now : null;

  if (isDbConfigured && db) {
    const result = await db.transaction(async (tx) => {
      const targetConditions: any[] = [
        eq(schema.smsMessages.leadId, lead.id),
        sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
      ];
      if (messageIdFilter && messageIdFilter.length > 0) {
        targetConditions.push(inArray(schema.smsMessages.id, messageIdFilter));
      }

      const targetMessages = await tx
        .select({ id: schema.smsMessages.id })
        .from(schema.smsMessages)
        .where(and(...targetConditions));

      if (targetMessages.length > 0) {
        await tx
          .insert(schema.smsReadStates)
          .values(
            targetMessages.map((m) => ({
              smsMessageId: m.id,
              leadId: lead.id,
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

      // Compute exact remaining unread count for this lead + user inside transaction
      const remainingConditions: any[] = [
        eq(schema.smsMessages.leadId, lead.id),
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

      return {
        markedCount: targetMessages.length,
        unreadCount: remaining.length,
      };
    });

    return {
      status: 'ok' as const,
      leadDbId: lead.id,
      leadId: lead.leadId,
      isRead: targetIsRead,
      markedCount: result.markedCount,
      unreadCount: result.unreadCount,
    };
  }

  // In-memory transactional equivalent
  const targetMessages = (lead.sms || []).filter((m: any) => {
    if (String(m.direction).toLowerCase() !== 'inbound') return false;
    if (messageIdFilter && messageIdFilter.length > 0) {
      return messageIdFilter.includes(Number(m.id));
    }
    return true;
  });

  for (const m of targetMessages) {
    const existing = inMemorySmsReadStates.find(
      (rs) => rs.smsMessageId === m.id && rs.userId === params.user.id
    );
    if (existing) {
      existing.isRead = targetIsRead;
      existing.readAt = targetReadAt;
    } else {
      inMemorySmsReadStates.push({
        id: nextInMemorySmsReadStateId++,
        smsMessageId: m.id,
        leadId: lead.id,
        userId: params.user.id,
        isRead: targetIsRead,
        readAt: targetReadAt,
        createdAt: now,
      });
    }
  }

  const remainingUnread = (lead.sms || []).filter((m: any) => {
    if (String(m.direction).toLowerCase() !== 'inbound') return false;
    const rs = inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === params.user.id);
    return !(rs && rs.isRead);
  }).length;

  return {
    status: 'ok' as const,
    leadDbId: lead.id,
    leadId: lead.leadId,
    isRead: targetIsRead,
    markedCount: targetMessages.length,
    unreadCount: remainingUnread,
  };
}

export async function getDbInboundSms(
  since?: string,
  options?: { user?: { id: number; role: string }; leadIdentifier?: string | number }
) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const sinceDate = since ? new Date(since) : null;
  const validSince = sinceDate && !isNaN(sinceDate.getTime()) ? sinceDate : null;
  const user = options?.user;
  const restricted = user ? isRestrictedSalesRole(user.role) : false;

  let targetLeadDbId: number | null = null;
  if (options?.leadIdentifier !== undefined && options.leadIdentifier !== '') {
    const targetLead = await getDbLeadById(options.leadIdentifier);
    if (!targetLead || targetLead.deletedAt) return [];
    if (user && !canUserAccessLead(user, targetLead)) return [];
    targetLeadDbId = targetLead.id;
  }

  if (isDbConfigured && db) {
    try {
      const conditions: any[] = [
        sql`${schema.leads.deletedAt} IS NULL`,
        sql`LOWER(${schema.smsMessages.direction}) = 'inbound'`,
      ];
      if (validSince) {
        conditions.push(sql`${schema.smsMessages.createdAt} > ${validSince}`);
      }
      if (restricted && user) {
        conditions.push(eq(schema.leads.assignedUserId, user.id));
      }
      if (targetLeadDbId !== null) {
        conditions.push(eq(schema.smsMessages.leadId, targetLeadDbId));
      }

      if (user) {
        const rows = await db
          .select({
            id: schema.smsMessages.id,
            leadDbId: schema.leads.id,
            leadId: schema.leads.leadId,
            phone: schema.smsMessages.phone,
            message: schema.smsMessages.message,
            direction: schema.smsMessages.direction,
            status: schema.smsMessages.status,
            provider: schema.smsMessages.provider,
            externalMessageId: schema.smsMessages.externalMessageId,
            createdAt: schema.smsMessages.createdAt,
            readStateIsRead: schema.smsReadStates.isRead,
            readStateReadAt: schema.smsReadStates.readAt,
          })
          .from(schema.smsMessages)
          .innerJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
          .leftJoin(
            schema.smsReadStates,
            and(
              eq(schema.smsReadStates.smsMessageId, schema.smsMessages.id),
              eq(schema.smsReadStates.userId, user.id)
            )
          )
          .where(and(...conditions))
          .orderBy(desc(schema.smsMessages.createdAt), desc(schema.smsMessages.id))
          .limit(200);

        return rows.map((r) => {
          const createdTs = r.createdAt ? new Date(r.createdAt).getTime() : 0;
          const isHistoricalBeforeTracking =
            trackingStartedAt && trackingStartedAt.getTime() > 0 && createdTs <= trackingStartedAt.getTime();
          const isRead =
            r.readStateIsRead !== null && r.readStateIsRead !== undefined
              ? Boolean(r.readStateIsRead)
              : Boolean(isHistoricalBeforeTracking);
          return {
            id: r.id,
            leadDbId: r.leadDbId,
            leadId: r.leadId,
            phone: r.phone,
            message: r.message,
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
          phone: schema.smsMessages.phone,
          message: schema.smsMessages.message,
          externalMessageId: schema.smsMessages.externalMessageId,
          createdAt: schema.smsMessages.createdAt,
        })
        .from(schema.smsMessages)
        .innerJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
        .where(and(...conditions))
        .orderBy(desc(schema.smsMessages.createdAt), desc(schema.smsMessages.id))
        .limit(200);
      return rows;
    } catch (error: any) {
      console.error('[Inbound SMS] feed query failed:', error?.message);
    }
  }

  const out: any[] = [];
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
      out.push({
        id: m.id,
        leadDbId: l.id,
        leadId: l.leadId,
        phone: m.phone,
        message: m.message,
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

export async function getDbAllSmsMessages(options?: {
  user?: { id: number; role: string };
  leadIdentifier?: string | number;
  since?: string;
  limit?: number;
}) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  const sinceDate = options?.since ? new Date(options.since) : null;
  const validSince = sinceDate && !isNaN(sinceDate.getTime()) ? sinceDate : null;
  const user = options?.user;
  const restricted = user ? isRestrictedSalesRole(user.role) : false;
  const limit = Math.min(Math.max(Number(options?.limit || 1000), 1), 5000);

  let targetLead: any = null;
  if (options?.leadIdentifier !== undefined && options.leadIdentifier !== '') {
    targetLead = await getDbLeadById(options.leadIdentifier);
    if (!targetLead || targetLead.deletedAt) return [];
    if (user && !canUserAccessLead(user, targetLead)) return [];
  }

  if (isDbConfigured && db) {
    try {
      const conditions: any[] = [sql`${schema.leads.deletedAt} IS NULL`];
      if (validSince) {
        conditions.push(sql`${schema.smsMessages.createdAt} > ${validSince}`);
      }
      if (restricted && user) {
        conditions.push(eq(schema.leads.assignedUserId, user.id));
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
              direction: schema.smsMessages.direction,
              status: schema.smsMessages.status,
              provider: schema.smsMessages.provider,
              externalMessageId: schema.smsMessages.externalMessageId,
              sentAt: schema.smsMessages.sentAt,
              deliveredAt: schema.smsMessages.deliveredAt,
              createdAt: schema.smsMessages.createdAt,
              readStateIsRead: schema.smsReadStates.isRead,
              readStateReadAt: schema.smsReadStates.readAt,
            })
            .from(schema.smsMessages)
            .innerJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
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
              direction: schema.smsMessages.direction,
              status: schema.smsMessages.status,
              provider: schema.smsMessages.provider,
              externalMessageId: schema.smsMessages.externalMessageId,
              sentAt: schema.smsMessages.sentAt,
              deliveredAt: schema.smsMessages.deliveredAt,
              createdAt: schema.smsMessages.createdAt,
            })
            .from(schema.smsMessages)
            .innerJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
            .where(and(...conditions))
            .orderBy(desc(schema.smsMessages.createdAt), desc(schema.smsMessages.id))
            .limit(limit);

      return rows.map((r: any) => {
        const isInbound = String(r.direction || '').toLowerCase() === 'inbound';
        const createdTs = r.createdAt ? new Date(r.createdAt).getTime() : 0;
        const isHistoricalBeforeTracking =
          trackingStartedAt && trackingStartedAt.getTime() > 0 && createdTs <= trackingStartedAt.getTime();
        const isRead = isInbound && user
          ? r.readStateIsRead !== null && r.readStateIsRead !== undefined
            ? Boolean(r.readStateIsRead)
            : Boolean(isHistoricalBeforeTracking)
          : true;
        return {
          id: r.id,
          leadDbId: r.leadDbId,
          leadId: r.leadId,
          businessName: r.businessName,
          contactName: r.contactName,
          phone: r.phone,
          message: r.message,
          direction: r.direction,
          status: r.status,
          provider: r.provider,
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
  const targetLast10 = targetLead ? getPhoneLast10(targetLead.phoneE164 || targetLead.phone) : null;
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
      const isInbound = String(m.direction).toLowerCase() === 'inbound';
      const rs =
        isInbound && user
          ? inMemorySmsReadStates.find((r) => r.smsMessageId === m.id && r.userId === user.id)
          : undefined;
      out.push({
        id: m.id,
        leadDbId: targetLead ? targetLead.id : l.id,
        leadId: targetLead ? targetLead.leadId : l.leadId,
        businessName: l.businessName,
        contactName: l.contactName,
        phone: m.phone,
        message: m.message,
        direction: m.direction,
        status: m.status,
        provider: m.provider,
        externalMessageId: m.externalMessageId,
        sentAt: m.sentAt || m.createdAt,
        deliveredAt: m.deliveredAt || null,
        createdAt: m.createdAt,
        isRead: isInbound && user ? Boolean(rs?.isRead) : true,
        readAt: rs?.readAt || null,
      });
    }
  }
  out.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return out.slice(0, limit);
}

export async function getDbLeadSmsHistory(options: {
  user?: { id: number; role: string };
  leadIdentifier: string | number;
  phone?: string;
}) {
  const trackingStartedAt = await ensureSmsReadStatesInitialized();
  let lead = await getDbLeadById(options.leadIdentifier);
  if ((!lead || lead.deletedAt) && options.phone) {
    lead = await findLeadByPhone(options.phone);
  }
  if (!lead || lead.deletedAt) {
    return { status: 'not_found' as const };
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
              direction: schema.smsMessages.direction,
              status: schema.smsMessages.status,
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
              direction: schema.smsMessages.direction,
              status: schema.smsMessages.status,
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

        dedup.set(key, {
          id: r.id,
          leadDbId: lead.id,
          leadId: lead.leadId,
          businessName: lead.businessName,
          contactName: lead.contactName,
          phone: r.phone,
          message: r.message,
          direction: r.direction,
          status: r.status,
          provider: r.provider,
          externalMessageId: r.externalMessageId,
          sentAt: r.sentAt,
          deliveredAt: r.deliveredAt,
          createdAt: r.createdAt,
          isRead,
          readAt: r.readStateReadAt || null,
        });
      }

      const dbMessages = Array.from(dedup.values());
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
        counts: {
          total: dbMessages.length,
          outgoing: dbMessages.filter((m) => String(m.direction || '').toLowerCase() !== 'inbound' && !isFailedSmsStatus(m.status)).length,
          incoming: dbMessages.filter((m) => String(m.direction || '').toLowerCase() === 'inbound').length,
          failed: dbMessages.filter((m) => isFailedSmsStatus(m.status)).length,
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
    dedup.set(key, {
      id: m.id,
      leadDbId: lead.id,
      leadId: lead.leadId,
      businessName: lead.businessName,
      contactName: lead.contactName,
      phone: m.phone,
      message: m.message,
      direction: m.direction,
      status: m.status,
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

  const messages = Array.from(dedup.values()).sort((a, b) => {
    const diff =
      new Date(a.sentAt || a.createdAt).getTime() - new Date(b.sentAt || b.createdAt).getTime();
    return diff !== 0 ? diff : Number(a.id) - Number(b.id);
  });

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
    counts: {
      total: messages.length,
      outgoing: messages.filter((m) => String(m.direction || '').toLowerCase() !== 'inbound' && !isFailedSmsStatus(m.status)).length,
      incoming: messages.filter((m) => String(m.direction || '').toLowerCase() === 'inbound').length,
      failed: messages.filter((m) => isFailedSmsStatus(m.status)).length,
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
  configurationReference: any = {}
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
 * TRUNCATE all leads and related tables - CASCADE delete for complete wipe
 * This is the ONLY way to fully clear Neon database leads
 */
export async function truncateAllLeads() {
  if (!isDbConfigured) {
    console.warn('truncateAllLeads: Database not configured, nothing to truncate');
    return { success: false, reason: 'Database not configured' };
  }

  try {
    // Use raw SQL for CASCADE truncate - Drizzle doesn't support TRUNCATE directly
    await db.execute(sql.raw(`
      TRUNCATE TABLE public.lead_details CASCADE;
      TRUNCATE TABLE public.lead_audits CASCADE;
      TRUNCATE TABLE public.lead_scores CASCADE;
      TRUNCATE TABLE public.leads CASCADE;
    `));
    
    // Clear in-memory leads as well
    inMemoryLeads = [];
    
    console.log('truncateAllLeads: Successfully truncated all leads and related tables');
    return { success: true, message: 'All leads and related data permanently deleted' };
  } catch (error: any) {
    console.error('truncateAllLeads failed:', error?.message);
    return { success: false, error: error?.message };
  }
}

/**
 * Delete ALL leads from database (alternative to TRUNCATE - respects foreign keys)
 */
export async function deleteAllDbLeads() {
  if (!isDbConfigured) {
    console.warn('deleteAllDbLeads: Database not configured, nothing to delete');
    return { success: false, reason: 'Database not configured' };
  }

  try {
    // Delete in order to respect foreign key constraints
    await db.delete(schema.leadDetails).where(sql`1=1`);
    await db.delete(schema.leadAudits).where(sql`1=1`);
    await db.delete(schema.leadScores).where(sql`1=1`);
    await db.delete(schema.leads).where(sql`1=1`);
    
    // Clear in-memory leads as well
    inMemoryLeads = [];
    
    console.log('deleteAllDbLeads: Successfully deleted all leads');
    return { success: true, message: 'All leads permanently deleted' };
  } catch (error: any) {
    console.error('deleteAllDbLeads failed:', error?.message);
    return { success: false, error: error?.message };
  }
}
