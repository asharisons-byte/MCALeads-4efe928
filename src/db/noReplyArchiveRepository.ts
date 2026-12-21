/**
 * No-reply SMS auto-archive automation (Sprint 7 batch C, MCA-059): extracted verbatim from
 * repository.ts, which re-exports this module so existing imports
 * are unchanged. Shared in-memory state lives in repositoryState.ts.
 */
import * as schema from './schema.js';
import { db, isDbConfigured } from './index.js';
import { getPhoneLast10, isFailedSmsStatus, isRestrictedSalesRole, parseDateSafe } from './repositoryShared.js';
import { autoArchiveSweepPromise, inMemoryActivities, inMemoryAutoArchiveSettings, inMemoryLeads, inMemoryOrphanSms, lastAutoArchiveSweepAt, repoState, withInMemoryLeadWriteLock } from './repositoryState.js';
import type { NoReplySmsArchiveCandidate, NoReplySmsArchiveResult, NoReplySmsArchiveSettings, NoReplySmsArchiveSummary } from './repositoryState.js';
import { runWithServiceContext } from './rls.js';
import { eq, sql } from 'drizzle-orm';

// ==========================================
// 11. NO-REPLY SMS AUTO-ARCHIVE AUTOMATION
// ==========================================
const NO_REPLY_ARCHIVE_SETTING_KEY = 'sms_auto_archive_no_reply';
const AUTO_ARCHIVE_SWEEP_COOLDOWN_MS = 10 * 60 * 1000;

function isEarlyOutreachStageForNoReplyArchive(rawStatus: unknown): boolean {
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

function clampNoReplyArchiveDays(value: unknown, fallback = 3): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(90, Math.floor(n)));
}

export async function getDbNoReplySmsArchiveSettings(): Promise<NoReplySmsArchiveSettings> {
  if (isDbConfigured && db) {
    try {
      const rows = await db
        .select({ settingValue: schema.organizationSettings.settingValue })
        .from(schema.organizationSettings)
        .where(eq(schema.organizationSettings.settingKey, NO_REPLY_ARCHIVE_SETTING_KEY))
        .limit(1);
      if (rows[0]?.settingValue) {
        const parsed = JSON.parse(rows[0].settingValue);
        const normalized: NoReplySmsArchiveSettings = {
          enabled: typeof parsed?.enabled === 'boolean' ? parsed.enabled : true,
          afterDays: Math.max(1, clampNoReplyArchiveDays(parsed?.afterDays, 3)),
          lastAutoRunAt: typeof parsed?.lastAutoRunAt === 'string' ? parsed.lastAutoRunAt : null,
          lastAutoArchivedCount: Number.isFinite(Number(parsed?.lastAutoArchivedCount))
            ? Number(parsed.lastAutoArchivedCount)
            : 0,
        };
        repoState.inMemoryAutoArchiveSettings = normalized;
        return { ...normalized };
      }
    } catch (err: any) {
      console.warn('[Auto-Archive SMS] getDbNoReplySmsArchiveSettings warning:', err?.message);
    }
  }
  return { ...inMemoryAutoArchiveSettings };
}

export async function updateDbNoReplySmsArchiveSettings(updates: {
  enabled?: boolean;
  afterDays?: number;
  lastAutoRunAt?: string | null;
  lastAutoArchivedCount?: number;
  updatedBy?: string;
}): Promise<NoReplySmsArchiveSettings> {
  const current = await getDbNoReplySmsArchiveSettings();
  const next: NoReplySmsArchiveSettings = {
    enabled: typeof updates.enabled === 'boolean' ? updates.enabled : current.enabled,
    afterDays:
      updates.afterDays !== undefined
        ? Math.max(1, clampNoReplyArchiveDays(updates.afterDays, current.afterDays))
        : current.afterDays,
    lastAutoRunAt:
      updates.lastAutoRunAt !== undefined ? updates.lastAutoRunAt : current.lastAutoRunAt,
    lastAutoArchivedCount:
      updates.lastAutoArchivedCount !== undefined
        ? Math.max(0, Math.floor(Number(updates.lastAutoArchivedCount) || 0))
        : current.lastAutoArchivedCount,
  };

  repoState.inMemoryAutoArchiveSettings = next;

  if (isDbConfigured && db) {
    try {
      const existing = await db
        .select({ id: schema.organizationSettings.id })
        .from(schema.organizationSettings)
        .where(eq(schema.organizationSettings.settingKey, NO_REPLY_ARCHIVE_SETTING_KEY))
        .limit(1);
      const serialized = JSON.stringify(next);
      const updatedBy = updates.updatedBy || 'System';
      if (existing[0]?.id) {
        await db
          .update(schema.organizationSettings)
          .set({
            settingValue: serialized,
            updatedBy,
            updatedAt: new Date(),
          })
          .where(eq(schema.organizationSettings.id, existing[0].id));
      } else {
        await db.insert(schema.organizationSettings).values({
          organizationId: null,
          settingKey: NO_REPLY_ARCHIVE_SETTING_KEY,
          settingValue: serialized,
          updatedBy,
          updatedAt: new Date(),
        });
      }
    } catch (err: any) {
      console.warn('[Auto-Archive SMS] updateDbNoReplySmsArchiveSettings warning:', err?.message);
    }
  }

  return { ...next };
}

function collectInMemoryNoReplyCandidates(params: {
  cutoffMs: number;
  nowMs: number;
  restrictedUserId?: number;
  organizationId?: number;
}): NoReplySmsArchiveCandidate[] {
  const { cutoffMs, nowMs, restrictedUserId, organizationId } = params;
  const candidates: NoReplySmsArchiveCandidate[] = [];

  for (const mem of inMemoryLeads) {
    if (!mem || mem.deletedAt) continue;
    if (organizationId !== undefined && Number(mem.organizationId ?? 1) !== organizationId) {
      continue;
    }
    if (restrictedUserId !== undefined && Number(mem.assignedUserId) !== restrictedUserId) {
      continue;
    }
    if (!isEarlyOutreachStageForNoReplyArchive(mem.leadStatus)) {
      continue;
    }

    const leadLast10 = getPhoneLast10(mem.phoneE164 || mem.phone);
    const matchedSms: any[] = [...(Array.isArray(mem.sms) ? mem.sms : [])];
    for (const orphan of inMemoryOrphanSms) {
      if (orphan?.leadId && Number(orphan.leadId) === Number(mem.id)) {
        matchedSms.push(orphan);
        continue;
      }
      if (leadLast10) {
        const oLast10 = getPhoneLast10(orphan?.phone);
        if (oLast10 && oLast10 === leadLast10) {
          matchedSms.push(orphan);
        }
      }
    }

    let firstOutboundMs: number | null = null;
    const inboundTimestampsMs: number[] = [];

    for (const m of matchedSms) {
      const dir = String(m?.direction || 'outbound').trim().toLowerCase();
      const ts = parseDateSafe(m?.sentAt || m?.createdAt)?.getTime() ?? null;
      if (dir === 'inbound') {
        if (ts !== null) inboundTimestampsMs.push(ts);
        continue;
      }
      if (!isFailedSmsStatus(m?.status) && ts !== null) {
        if (firstOutboundMs === null || ts < firstOutboundMs) {
          firstOutboundMs = ts;
        }
      }
    }

    if (firstOutboundMs === null) {
      for (const act of inMemoryActivities) {
        if (
          act &&
          Number(act.leadId) === Number(mem.id) &&
          (act.activityType === 'sms_sent' || act.activityType === 'sms_delivered') &&
          !isFailedSmsStatus(act.metadata?.status)
        ) {
          const ts = parseDateSafe(act.createdAt)?.getTime() ?? null;
          if (ts !== null && (firstOutboundMs === null || ts < firstOutboundMs)) {
            firstOutboundMs = ts;
          }
        }
      }
    }

    if (firstOutboundMs === null) continue;
    if (firstOutboundMs > cutoffMs) continue;

    const hasInboundReplyAfterFirstOutbound = inboundTimestampsMs.some(
      (inTs) => inTs >= firstOutboundMs!
    );
    if (hasInboundReplyAfterFirstOutbound) continue;

    const ageDays = Math.max(0, Math.floor((nowMs - firstOutboundMs) / 86400000));
    candidates.push({
      id: Number(mem.id),
      leadId: String(mem.leadId || mem.id),
      businessName: String(mem.businessName || mem.leadId || 'Prospect'),
      phone: String(mem.phoneE164 || mem.phone || ''),
      leadStatus: String(mem.leadStatus || 'New Lead'),
      firstOutboundAt: new Date(firstOutboundMs).toISOString(),
      daysSinceFirstOutbound: ageDays,
    });
  }

  candidates.sort(
    (a, b) => new Date(a.firstOutboundAt).getTime() - new Date(b.firstOutboundAt).getTime()
  );
  return candidates;
}

export async function archiveNoReplySmsLeads(params: {
  minAgeDays?: number;
  dbUser?: { id: number; role: string; status?: string; displayName?: string; organizationId?: number | null } | null;
  dryRun?: boolean;
  changedBy?: string;
  changeSource?: 'Automation' | 'User';
  reason?: string;
  limit?: number;
} = {}): Promise<NoReplySmsArchiveResult> {
  const minAgeDays = clampNoReplyArchiveDays(params.minAgeDays ?? 3, 3);
  const dryRun = Boolean(params.dryRun);
  const now = new Date();
  const nowMs = now.getTime();
  const cutoffDate = minAgeDays > 0 ? new Date(nowMs - minAgeDays * 86400000) : now;
  const scopedOrgId =
    params.dbUser?.organizationId !== undefined && params.dbUser?.organizationId !== null
      ? Number(params.dbUser.organizationId)
      : undefined;
  const restrictedUserId =
    params.dbUser && isRestrictedSalesRole(params.dbUser.role)
      ? Number(params.dbUser.id)
      : undefined;
  const changedBy =
    params.changedBy ||
    params.dbUser?.displayName ||
    (params.changeSource === 'User' ? 'Agency User' : 'CRM Automation');
  const changeSource = params.changeSource || (params.dbUser ? 'User' : 'Automation');
  const reason =
    params.reason ||
    (minAgeDays > 0
      ? `Auto-archived: no SMS reply received ${minAgeDays}+ days after 1st outbound SMS`
      : 'Archived: no SMS reply received after 1st outbound SMS');
  const previewLimit = Math.min(Math.max(Number(params.limit || 200), 1), 1000);

  if (isDbConfigured && db) {
    const orgPredicate =
      scopedOrgId !== undefined
        ? sql`AND COALESCE(l.organization_id, 1) = ${scopedOrgId}`
        : sql``;
    const scopePredicate =
      restrictedUserId !== undefined
        ? sql`AND l.assigned_user_id = ${restrictedUserId}`
        : sql``;

    const findCandidatesQuery = (txOrDb: any) =>
      txOrDb.execute(sql`
        WITH active_outreach_leads AS (
          SELECT
            l.id,
            l.lead_id,
            l.business_name,
            COALESCE(l.phone_e164, l.phone, '') AS phone,
            COALESCE(l.phone, '') AS raw_phone,
            COALESCE(l.phone_e164, '') AS phone_e164,
            COALESCE(l.lead_status, 'New Lead') AS lead_status,
            l.organization_id
          FROM leads l
          WHERE l.deleted_at IS NULL
            AND (
              l.lead_status IS NULL
              OR LOWER(REGEXP_REPLACE(TRIM(l.lead_status), '[-_\\s]+', ' ', 'g')) IN ('', 'new', 'new lead', 'new leads', 'contacted')
            )
            ${orgPredicate}
            ${scopePredicate}
        ),
        lead_sms_matches AS (
          SELECT
            l.id AS lead_pk,
            LOWER(COALESCE(m.direction, 'outbound')) AS dir,
            UPPER(COALESCE(m.status, 'SENT')) AS st,
            COALESCE(m.sent_at, m.created_at, NOW()) AS msg_ts
          FROM active_outreach_leads l
          JOIN sms_messages m
            ON m.lead_id = l.id
            OR (
              length(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g')) >= 10
              AND (
                right(regexp_replace(coalesce(l.raw_phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
                OR right(regexp_replace(coalesce(l.phone_e164, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m.phone, ''), '[^0-9]', '', 'g'), 10)
              )
            )
        ),
        lead_outbound_from_sms AS (
          SELECT
            lead_pk,
            MIN(msg_ts) AS first_outbound_at
          FROM lead_sms_matches
          WHERE dir IN ('outbound', '')
            AND st NOT IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
          GROUP BY lead_pk
        ),
        lead_outbound_from_act AS (
          SELECT
            a.lead_id AS lead_pk,
            MIN(COALESCE(a.created_at, NOW())) AS first_act_at
          FROM activities a
          JOIN active_outreach_leads l ON l.id = a.lead_id
          WHERE a.activity_type IN ('sms_sent', 'sms_delivered')
            AND UPPER(COALESCE(a.metadata->>'status', '')) NOT IN ('FAILED','TIMEOUT','ERROR','UNDELIVERED','DELIVERY_FAILED','SENDING_FAILED','REJECTED','CANCELLED','BLOCKED')
          GROUP BY a.lead_id
        ),
        lead_first_outbound AS (
          SELECT
            l.id AS lead_pk,
            l.lead_id,
            l.business_name,
            l.phone,
            l.lead_status,
            l.organization_id,
            COALESCE(s.first_outbound_at, act.first_act_at) AS first_outbound_at
          FROM active_outreach_leads l
          LEFT JOIN lead_outbound_from_sms s ON s.lead_pk = l.id
          LEFT JOIN lead_outbound_from_act act ON act.lead_pk = l.id
          WHERE COALESCE(s.first_outbound_at, act.first_act_at) IS NOT NULL
        )
        SELECT
          o.lead_pk AS "id",
          o.lead_id AS "leadId",
          o.business_name AS "businessName",
          o.phone AS "phone",
          o.lead_status AS "leadStatus",
          o.organization_id AS "organizationId",
          o.first_outbound_at AS "firstOutboundAt"
        FROM lead_first_outbound o
        WHERE NOT EXISTS (
          SELECT 1
          FROM lead_sms_matches m
          WHERE m.lead_pk = o.lead_pk
            AND m.dir = 'inbound'
            AND m.msg_ts >= o.first_outbound_at
        )
        AND o.first_outbound_at <= ${cutoffDate}
        ORDER BY o.first_outbound_at ASC
      `);

    if (dryRun) {
      const res: any = await findCandidatesQuery(db);
      const rows: any[] = res?.rows || [];
      const candidates: NoReplySmsArchiveCandidate[] = rows.slice(0, previewLimit).map((r) => {
        const firstMs = parseDateSafe(r.firstOutboundAt)?.getTime() || nowMs;
        return {
          id: Number(r.id),
          leadId: String(r.leadId || r.id),
          businessName: String(r.businessName || r.leadId || 'Prospect'),
          phone: String(r.phone || ''),
          leadStatus: String(r.leadStatus || 'New Lead'),
          firstOutboundAt: new Date(firstMs).toISOString(),
          daysSinceFirstOutbound: Math.max(0, Math.floor((nowMs - firstMs) / 86400000)),
        };
      });
      return {
        success: true,
        dryRun: true,
        minAgeDays,
        archivedCount: 0,
        eligibleCount: rows.length,
        archivedIds: [],
        candidates,
        ranAt: now.toISOString(),
      };
    }

    const txResult = await db.transaction(async (tx: any) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(9042188)`);
      const res: any = await findCandidatesQuery(tx);
      const rows: any[] = res?.rows || [];
      if (rows.length === 0) {
        return { archivedRows: [] as any[], candidates: [] as NoReplySmsArchiveCandidate[] };
      }

      const targetIds = rows.map((r) => Number(r.id)).filter((n) => Number.isFinite(n));
      const archivedIso = now.toISOString();

      await tx.execute(sql`
        UPDATE leads
        SET
          lead_status = 'Archived',
          archived_at = COALESCE(archived_at, ${now}),
          updated_at = ${now},
          raw_payload = COALESCE(raw_payload, '{}'::jsonb) || jsonb_build_object(
            'pipeline_stage', 'Archived',
            'archived_at', ${archivedIso}::text,
            'archive_reason', ${reason}::text
          )
        WHERE id IN (${sql.join(targetIds.map((id) => sql`${id}`), sql`, `)})
          AND deleted_at IS NULL
      `);

      const historyValues: Array<{
        organizationId: number;
        leadId: number;
        previousStatus: string;
        newStatus: string;
        changedBy: string;
        changeSource: string;
        reason: string;
        createdAt: Date;
      }> = [];
      const activityValues: Array<{
        organizationId: number;
        userId: number | null;
        leadId: number;
        activityType: string;
        title: string;
        description: string;
        metadata: Record<string, any>;
        createdAt: Date;
      }> = [];

      const candidates: NoReplySmsArchiveCandidate[] = [];
      for (const r of rows) {
        const numericId = Number(r.id);
        const publicLeadId = String(r.leadId || r.id);
        const prevStatus = String(r.leadStatus || 'New Lead');
        const firstDate = parseDateSafe(r.firstOutboundAt) || now;
        const ageDays = Math.max(0, Math.floor((nowMs - firstDate.getTime()) / 86400000));

        historyValues.push({
          organizationId: Number(r.organizationId ?? scopedOrgId ?? 1),
          leadId: numericId,
          previousStatus: prevStatus,
          newStatus: 'Archived',
          changedBy,
          changeSource,
          reason,
          createdAt: now,
        });

        activityValues.push({
          organizationId: Number(r.organizationId ?? scopedOrgId ?? 1),
          userId: params.dbUser?.id ? Number(params.dbUser.id) : null,
          leadId: numericId,
          activityType: 'stage_changed',
          title: `Archived (No SMS Reply): ${r.businessName || publicLeadId}`,
          description: reason,
          metadata: {
            leadId: publicLeadId,
            from: prevStatus,
            to: 'Archived',
            automation: 'no_reply_sms_archive',
            firstOutboundAt: firstDate.toISOString(),
            daysSinceFirstOutbound: ageDays,
            minAgeDays,
          },
          createdAt: now,
        });

        if (candidates.length < previewLimit) {
          candidates.push({
            id: numericId,
            leadId: publicLeadId,
            businessName: String(r.businessName || publicLeadId),
            phone: String(r.phone || ''),
            leadStatus: prevStatus,
            firstOutboundAt: firstDate.toISOString(),
            daysSinceFirstOutbound: ageDays,
          });
        }
      }

      if (historyValues.length > 0) {
        await tx.insert(schema.leadStatusHistory).values(historyValues);
      }
      if (activityValues.length > 0) {
        await tx.insert(schema.activities).values(activityValues);
      }

      return { archivedRows: rows, candidates };
    });

    const archivedDbIds = new Set(txResult.archivedRows.map((r: any) => Number(r.id)));
    const archivedLeadIds = txResult.archivedRows.map((r: any) =>
      String(r.leadId || r.id)
    );
    const archivedLeadIdSet = new Set(archivedLeadIds);

    for (const memLead of inMemoryLeads) {
      if (
        (memLead.id !== undefined && archivedDbIds.has(Number(memLead.id))) ||
        (memLead.leadId && archivedLeadIdSet.has(String(memLead.leadId)))
      ) {
        memLead.leadStatus = 'Archived';
        memLead.archivedAt = memLead.archivedAt || now;
        memLead.updatedAt = now;
        memLead.rawPayload = {
          ...(memLead.rawPayload || {}),
          pipeline_stage: 'Archived',
          archived_at: now.toISOString(),
          archive_reason: reason,
        };
      }
    }

    return {
      success: true,
      dryRun: false,
      minAgeDays,
      archivedCount: archivedLeadIds.length,
      eligibleCount: archivedLeadIds.length,
      archivedIds: archivedLeadIds,
      candidates: txResult.candidates,
      ranAt: now.toISOString(),
    };
  }

  // In-memory branch
  return await withInMemoryLeadWriteLock(async () => {
    const candidates = collectInMemoryNoReplyCandidates({
      cutoffMs: cutoffDate.getTime(),
      nowMs,
      restrictedUserId,
      organizationId: scopedOrgId,
    });

    if (dryRun || candidates.length === 0) {
      return {
        success: true,
        dryRun,
        minAgeDays,
        archivedCount: 0,
        eligibleCount: candidates.length,
        archivedIds: [],
        candidates: candidates.slice(0, previewLimit),
        ranAt: now.toISOString(),
      };
    }

    const archivedIds: string[] = [];
    for (const c of candidates) {
      const memLead = inMemoryLeads.find(
        (l) => !l.deletedAt && (Number(l.id) === c.id || String(l.leadId) === c.leadId)
      );
      if (!memLead) continue;
      const prevStatus = String(memLead.leadStatus || 'New Lead');
      memLead.leadStatus = 'Archived';
      memLead.archivedAt = memLead.archivedAt || now;
      memLead.updatedAt = now;
      memLead.rawPayload = {
        ...(memLead.rawPayload || {}),
        pipeline_stage: 'Archived',
        archived_at: now.toISOString(),
        archive_reason: reason,
      };
      memLead.statusHistory = memLead.statusHistory || [];
      memLead.statusHistory.unshift({
        id: Date.now() + memLead.statusHistory.length,
        leadId: memLead.id,
        previousStatus: prevStatus,
        newStatus: 'Archived',
        changedBy,
        changeSource,
        reason,
        createdAt: now,
      });
      inMemoryActivities.unshift({
        id: inMemoryActivities.length + 1,
        userId: params.dbUser?.id || null,
        leadId: memLead.id,
        activityType: 'stage_changed',
        title: `Archived (No SMS Reply): ${memLead.businessName || c.leadId}`,
        description: reason,
        metadata: {
          leadId: c.leadId,
          from: prevStatus,
          to: 'Archived',
          automation: 'no_reply_sms_archive',
          firstOutboundAt: c.firstOutboundAt,
          daysSinceFirstOutbound: c.daysSinceFirstOutbound,
          minAgeDays,
        },
        createdAt: now,
      });
      archivedIds.push(c.leadId);
    }

    return {
      success: true,
      dryRun: false,
      minAgeDays,
      archivedCount: archivedIds.length,
      eligibleCount: candidates.length,
      archivedIds,
      candidates: candidates.slice(0, previewLimit),
      ranAt: now.toISOString(),
    };
  });
}

export async function getNoReplySmsArchiveSummary(
  dbUser?: { id: number; role: string; status?: string; displayName?: string; organizationId?: number | null } | null
): Promise<NoReplySmsArchiveSummary> {
  const settings = await getDbNoReplySmsArchiveSettings();
  const [allPreview, autoPreview] = await Promise.all([
    archiveNoReplySmsLeads({ minAgeDays: 0, dryRun: true, dbUser, limit: 50 }),
    archiveNoReplySmsLeads({ minAgeDays: settings.afterDays, dryRun: true, dbUser, limit: 50 }),
  ]);

  return {
    settings,
    allNoReplyCount: allPreview.eligibleCount,
    autoEligibleCount: autoPreview.eligibleCount,
    allCandidates: allPreview.candidates,
    autoEligibleCandidates: autoPreview.candidates,
  };
}

export async function runAutoArchiveNoReplySmsIfDue(
  options: { force?: boolean } = {}
): Promise<NoReplySmsArchiveResult | null> {
  if (autoArchiveSweepPromise) {
    return await autoArchiveSweepPromise;
  }

  const nowMs = Date.now();
  if (!options.force && nowMs - lastAutoArchiveSweepAt < AUTO_ARCHIVE_SWEEP_COOLDOWN_MS) {
    return null;
  }

  // Cross-org system sweep: service RLS context regardless of caller.
  repoState.autoArchiveSweepPromise = runWithServiceContext(async () => {
    try {
      const settings = await getDbNoReplySmsArchiveSettings();
      repoState.lastAutoArchiveSweepAt = Date.now();
      if (!settings.enabled) {
        return null;
      }
      const result = await archiveNoReplySmsLeads({
        minAgeDays: settings.afterDays,
        dryRun: false,
        changedBy: 'CRM Automation',
        changeSource: 'Automation',
        reason: `Auto-archived: no SMS reply received ${settings.afterDays}+ days after 1st outbound SMS`,
      });
      await updateDbNoReplySmsArchiveSettings({
        lastAutoRunAt: result.ranAt,
        lastAutoArchivedCount: result.archivedCount,
        updatedBy: 'CRM Automation',
      });
      return result;
    } catch (err: any) {
      console.warn('[Auto-Archive SMS] Scheduled sweep warning:', err?.message);
      return null;
    } finally {
      repoState.autoArchiveSweepPromise = null;
    }
  });

  return await autoArchiveSweepPromise;
}




