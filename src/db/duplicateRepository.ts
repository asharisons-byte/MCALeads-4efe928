/**
 * Duplicate lead audit, backup, consolidation, merge and dismissal (Sprint 7 batch C, MCA-059): extracted verbatim from
 * repository.ts, which re-exports this module so existing imports
 * are unchanged. Shared in-memory state lives in repositoryState.ts.
 */
import * as schema from './schema.js';
import { buildDuplicateAuditReport, canonicalPossiblePairKey, choosePrimaryAndMergePayload, computeLeadDedupKeys, computeNonDestructiveEnrichment, isMeaningfulValue } from '../utils/leadDeduplication.js';
import { db, isDbConfigured } from './index.js';
import { ensureLeadDedupBackupsTable, ensureLeadDedupDismissalsTable, ensureLeadsYelpUrlColumn } from './leadDedupSchema.js';
import { inMemoryActivities, inMemoryAiContent, inMemoryClients, inMemoryDedupBackups, inMemoryDedupDismissals, inMemoryLeads, inMemorySmsReadStates } from './repositoryState.js';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';

// ==========================================
// 11. DUPLICATE LEAD AUDIT, BACKUP & CONSOLIDATION
// ==========================================
export const STANDARD_LEAD_CHILD_TABLES = [
  { key: 'leadAudits', table: schema.leadAudits },
  { key: 'leadScores', table: schema.leadScores },
  { key: 'googleBusinessProfiles', table: schema.googleBusinessProfiles },
  { key: 'websiteAudits', table: schema.websiteAudits },
  { key: 'technologyAudits', table: schema.technologyAudits },
  { key: 'advertisingAudits', table: schema.advertisingAudits },
  { key: 'leadOpportunities', table: schema.leadOpportunities },
  { key: 'aiContent', table: schema.aiContent },
  { key: 'aiPitches', table: schema.aiPitches },
  { key: 'emailMessages', table: schema.emailMessages },
  { key: 'emailThreads', table: schema.emailThreads },
  { key: 'calls', table: schema.calls },
  { key: 'smsMessages', table: schema.smsMessages },
  { key: 'smsReadStates', table: schema.smsReadStates },
  { key: 'crmNotes', table: schema.crmNotes },
  { key: 'activities', table: schema.activities },
  { key: 'leadStatusHistory', table: schema.leadStatusHistory },
  { key: 'tasks', table: schema.tasks },
  { key: 'clients', table: schema.clients },
  { key: 'proposals', table: schema.proposals },
  { key: 'documents', table: schema.documents },
] as const;

async function fetchActiveLeadsWithEngagementCounts(
  txOrDb?: any,
  organizationId?: number | null
): Promise<any[]> {
  const scopedOrgId =
    organizationId !== undefined && organizationId !== null ? Number(organizationId) : undefined;
  if (isDbConfigured && (txOrDb || db)) {
    const runner = txOrDb || db;
    await ensureLeadsYelpUrlColumn();
    const activeRows: any[] = await runner
      .select()
      .from(schema.leads)
      .where(
        scopedOrgId !== undefined
          ? and(
              sql`${schema.leads.deletedAt} IS NULL`,
              sql`COALESCE(${schema.leads.organizationId}, 1) = ${scopedOrgId}`
            )
          : sql`${schema.leads.deletedAt} IS NULL`
      )
      .orderBy(asc(schema.leads.id));

    const [smsCounts, callCounts, noteCounts, emailCounts] = await Promise.all([
      runner
        .select({ leadId: schema.smsMessages.leadId, cnt: sql<number>`count(*)::int` })
        .from(schema.smsMessages)
        .groupBy(schema.smsMessages.leadId),
      runner
        .select({ leadId: schema.calls.leadId, cnt: sql<number>`count(*)::int` })
        .from(schema.calls)
        .groupBy(schema.calls.leadId),
      runner
        .select({ leadId: schema.crmNotes.leadId, cnt: sql<number>`count(*)::int` })
        .from(schema.crmNotes)
        .groupBy(schema.crmNotes.leadId),
      runner
        .select({ leadId: schema.emailMessages.leadId, cnt: sql<number>`count(*)::int` })
        .from(schema.emailMessages)
        .groupBy(schema.emailMessages.leadId),
    ]);

    const smsMap = new Map<number, number>(smsCounts.map((r: any) => [r.leadId, Number(r.cnt || 0)]));
    const callMap = new Map<number, number>(callCounts.map((r: any) => [r.leadId, Number(r.cnt || 0)]));
    const noteMap = new Map<number, number>(noteCounts.map((r: any) => [r.leadId, Number(r.cnt || 0)]));
    const emailMap = new Map<number, number>(emailCounts.map((r: any) => [r.leadId, Number(r.cnt || 0)]));

    return activeRows.map((row) => ({
      ...row,
      notes: Array.from({ length: noteMap.get(row.id) || 0 }),
      sms: Array.from({ length: smsMap.get(row.id) || 0 }),
      calls: Array.from({ length: callMap.get(row.id) || 0 }),
      emails: Array.from({ length: emailMap.get(row.id) || 0 }),
    }));
  }

  return inMemoryLeads.filter(
    (l) => l && !l.deletedAt && (scopedOrgId === undefined || Number(l.organizationId ?? 1) === scopedOrgId)
  );
}

async function loadDismissedPossiblePairKeys(
  txOrDb?: any,
  organizationId?: number | null
): Promise<Set<string>> {
  const orgId =
    organizationId !== undefined && organizationId !== null ? Number(organizationId) : undefined;
  if (isDbConfigured && (txOrDb || db)) {
    const runner = txOrDb || db;
    await ensureLeadDedupDismissalsTable();
    const res =
      orgId !== undefined
        ? await runner.execute(
            sql`SELECT pair_key AS "pairKey" FROM "lead_dedup_dismissals" WHERE COALESCE("organization_id", 1) = ${orgId}`
          )
        : await runner.execute(
            sql.raw(`SELECT pair_key AS "pairKey" FROM "lead_dedup_dismissals"`)
          );
    const rows = (res as any)?.rows || [];
    return new Set<string>(rows.map((r: any) => String(r.pairKey)));
  }
  if (orgId === undefined) return new Set<string>(inMemoryDedupDismissals.keys());
  return new Set<string>(
    [...inMemoryDedupDismissals.entries()]
      .filter(([, org]) => Number(org ?? 1) === orgId)
      .map(([key]) => key)
  );
}

function dedupBackupOrgId(backup: any): number {
  if (backup?.organizationId != null) return Number(backup.organizationId);
  const snapOrg = backup?.snapshot?.groups?.[0]?.primaryBefore?.organizationId;
  return snapOrg != null ? Number(snapOrg) : 1;
}

export async function generateDbDuplicateReport(organizationId?: number | null) {
  if (organizationId == null || !Number.isInteger(Number(organizationId)) || Number(organizationId) <= 0) {
    return buildDuplicateAuditReport([], { dismissedPairKeys: new Set<string>() });
  }
  const [activeLeads, dismissedPairKeys] = await Promise.all([
    fetchActiveLeadsWithEngagementCounts(undefined, organizationId),
    loadDismissedPossiblePairKeys(undefined, organizationId),
  ]);
  return buildDuplicateAuditReport(activeLeads, { dismissedPairKeys });
}

export async function listDbDuplicateBackups(organizationId?: number | null) {
  const orgId =
    organizationId !== undefined && organizationId !== null ? Number(organizationId) : undefined;
  if (orgId === undefined || !Number.isInteger(orgId) || orgId <= 0) return [];
  if (isDbConfigured && db) {
    await ensureLeadDedupBackupsTable();
    const res = await db.execute(sql`
      SELECT id, batch_id AS "batchId", organization_id AS "organizationId",
             executed_by AS "executedBy", total_scanned AS "totalScanned",
             groups_count AS "groupsCount", removed_count AS "removedCount",
             restored_at AS "restoredAt", created_at AS "createdAt"
      FROM "lead_dedup_backups"
      WHERE COALESCE("organization_id",
              CASE WHEN snapshot->'groups'->0->'primaryBefore'->>'organizationId' ~ '^[0-9]+$'
                   THEN (snapshot->'groups'->0->'primaryBefore'->>'organizationId')::integer
                   ELSE 1 END) = ${orgId}
      ORDER BY id DESC LIMIT 20`);
    return (res as any)?.rows || [];
  }

  return [...inMemoryDedupBackups]
    .filter((b) => dedupBackupOrgId(b) === orgId)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .map(({ snapshot: _snap, ...rest }) => rest);
}

export async function executeDbDuplicateCleanup(params?: {
  executedBy?: string;
  groupKeys?: string[];
  organizationId?: number | null;
}) {
  const executedBy = params?.executedBy || 'Agency Administrator';
  const organizationId = params?.organizationId;
  if (organizationId == null || !Number.isInteger(Number(organizationId)) || Number(organizationId) <= 0) {
    return {
      success: false,
      status: 403,
      error: 'Forbidden: organisation scope is required for duplicate cleanup',
      batchId: null,
      totalLeadsScanned: 0,
      confirmedDuplicateGroupCount: 0,
      consolidatedGroupsCount: 0,
      removedCount: 0,
      uniqueLeadsRetained: 0,
      possibleDuplicatesCount: 0,
      possibleDuplicatesForReview: [],
    };
  }
  const filterKeys =
    Array.isArray(params?.groupKeys) && params!.groupKeys!.length > 0
      ? new Set(params!.groupKeys!)
      : null;

  const batchId = `DEDUP-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  if (isDbConfigured && db) {
    await ensureLeadsYelpUrlColumn();
    await ensureLeadDedupBackupsTable();
    await ensureLeadDedupDismissalsTable();

    return await db.transaction(async (tx: any) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(9042101)`);

      const [activeLeads, dismissedPairKeys] = await Promise.all([
        fetchActiveLeadsWithEngagementCounts(tx, organizationId),
        loadDismissedPossiblePairKeys(tx, organizationId),
      ]);
      const report = buildDuplicateAuditReport(activeLeads, { dismissedPairKeys });
      const targetGroups = filterKeys
        ? report.confirmedDuplicateGroups.filter((g) => filterKeys.has(g.groupKey))
        : report.confirmedDuplicateGroups;

      if (targetGroups.length === 0) {
        return {
          success: true,
          batchId: null,
          totalLeadsScanned: report.totalLeadsScanned,
          confirmedDuplicateGroupCount: 0,
          consolidatedGroupsCount: 0,
          removedCount: 0,
          uniqueLeadsRetained: report.totalLeadsScanned,
          possibleDuplicatesCount: report.possibleDuplicatesCount,
          possibleDuplicatesForReview: report.possibleDuplicatesForReview,
        };
      }

      const backupSnapshot: any = {
        groups: [],
      };
      let totalRemoved = 0;

      for (const group of targetGroups) {
        const primaryId = Number(group.primaryLead.id);
        const dupIds = group.duplicateLeads
          .map((d) => Number(d.id))
          .filter((id) => Number.isFinite(id) && id !== primaryId);
        if (!Number.isFinite(primaryId) || dupIds.length === 0) continue;

        const [primaryRow] = await tx
          .select()
          .from(schema.leads)
          .where(eq(schema.leads.id, primaryId))
          .limit(1);
        if (!primaryRow || primaryRow.deletedAt) continue;

        const dupRows = await tx
          .select()
          .from(schema.leads)
          .where(inArray(schema.leads.id, dupIds));
        if (dupRows.length === 0) continue;

        const { mergeUpdates } = choosePrimaryAndMergePayload([primaryRow, ...dupRows]);

        const groupBackup: any = {
          groupKey: group.groupKey,
          primaryBefore: primaryRow,
          duplicatesBefore: dupRows,
          reassignedChildren: [],
          leadDetailsBackup: {
            primaryBefore: null,
            deletedDuplicates: [],
            reassignedId: null,
          },
        };

        // 1. Reassign or merge unique lead_details
        const [primaryDetails] = await tx
          .select()
          .from(schema.leadDetails)
          .where(eq(schema.leadDetails.leadId, primaryId))
          .limit(1);
        groupBackup.leadDetailsBackup.primaryBefore = primaryDetails || null;

        for (const dupId of dupIds) {
          const [dupDetails] = await tx
            .select()
            .from(schema.leadDetails)
            .where(eq(schema.leadDetails.leadId, dupId))
            .limit(1);
          if (!dupDetails) continue;

          if (!groupBackup.leadDetailsBackup.primaryBefore && !groupBackup.leadDetailsBackup.reassignedId) {
            await tx
              .update(schema.leadDetails)
              .set({ leadId: primaryId, updatedAt: new Date() })
              .where(eq(schema.leadDetails.id, dupDetails.id));
            groupBackup.leadDetailsBackup.reassignedId = {
              id: dupDetails.id,
              originalLeadId: dupId,
            };
            groupBackup.leadDetailsBackup.primaryBefore = dupDetails;
          } else {
            groupBackup.leadDetailsBackup.deletedDuplicates.push(dupDetails);
            const curPrimary = groupBackup.leadDetailsBackup.primaryBefore;
            const detailPatch: any = {};
            if (!isMeaningfulValue(curPrimary?.description) && isMeaningfulValue(dupDetails.description)) {
              detailPatch.description = dupDetails.description;
            }
            if (!isMeaningfulValue(curPrimary?.businessHours) && isMeaningfulValue(dupDetails.businessHours)) {
              detailPatch.businessHours = dupDetails.businessHours;
            }
            if (!curPrimary?.yearEstablished && dupDetails.yearEstablished) {
              detailPatch.yearEstablished = dupDetails.yearEstablished;
            }
            if (!isMeaningfulValue(curPrimary?.employeeSize) && isMeaningfulValue(dupDetails.employeeSize)) {
              detailPatch.employeeSize = dupDetails.employeeSize;
            }
            if (!isMeaningfulValue(curPrimary?.serviceArea) && isMeaningfulValue(dupDetails.serviceArea)) {
              detailPatch.serviceArea = dupDetails.serviceArea;
            }
            if (isMeaningfulValue(dupDetails.notes)) {
              if (!isMeaningfulValue(curPrimary?.notes)) {
                detailPatch.notes = dupDetails.notes;
              } else if (!String(curPrimary.notes).includes(String(dupDetails.notes))) {
                detailPatch.notes = `${curPrimary.notes}\n---\n${dupDetails.notes}`;
              }
            }
            if (Object.keys(detailPatch).length > 0 && curPrimary?.id) {
              detailPatch.updatedAt = new Date();
              await tx
                .update(schema.leadDetails)
                .set(detailPatch)
                .where(eq(schema.leadDetails.id, curPrimary.id));
            }
            await tx.delete(schema.leadDetails).where(eq(schema.leadDetails.id, dupDetails.id));
          }
        }

        // 2. Reassign all standard child tables to primaryId
        for (const childDef of STANDARD_LEAD_CHILD_TABLES) {
          for (const dupId of dupIds) {
            const childRows = await tx
              .select({ id: (childDef.table as any).id })
              .from(childDef.table as any)
              .where(eq((childDef.table as any).leadId, dupId));
            const rowIds = childRows.map((r: any) => Number(r.id)).filter(Number.isFinite);
            if (rowIds.length > 0) {
              await tx
                .update(childDef.table as any)
                .set({ leadId: primaryId })
                .where(inArray((childDef.table as any).id, rowIds));
              groupBackup.reassignedChildren.push({
                tableKey: childDef.key,
                rowIds,
                originalLeadId: dupId,
              });
            }
          }
        }

        // 3. Soft-delete & archive consolidated duplicate leads FIRST (clears partial unique indexes before primary update)
        const now = new Date();
        await tx
          .update(schema.leads)
          .set({
            deletedAt: now,
            archivedAt: now,
            leadStatus: 'Archived',
            normalizedPhone: null,
            normalizedDomain: null,
            updatedAt: now,
          })
          .where(inArray(schema.leads.id, dupIds));

        // 4. Apply non-destructive field merge & recomputed normalized dedup keys onto primary lead
        const primaryUpdated = { ...primaryRow, ...mergeUpdates };
        const primaryKeys = computeLeadDedupKeys(primaryUpdated);
        await tx
          .update(schema.leads)
          .set({
            ...mergeUpdates,
            normalizedPhone: primaryKeys.normalizedPhone,
            normalizedDomain: primaryKeys.normalizedDomain,
            normalizedNameCity: primaryKeys.normalizedNameCity,
            updatedAt: now,
          })
          .where(eq(schema.leads.id, primaryId));

        totalRemoved += dupIds.length;
        backupSnapshot.groups.push(groupBackup);
      }

      // 5. Persist reversible backup snapshot
      await tx.execute(
        sql`INSERT INTO "lead_dedup_backups" ("batch_id", "organization_id", "executed_by", "total_scanned", "groups_count", "removed_count", "snapshot")
            VALUES (${batchId}, ${organizationId ?? null}, ${executedBy}, ${report.totalLeadsScanned}, ${backupSnapshot.groups.length}, ${totalRemoved}, ${JSON.stringify(backupSnapshot)}::jsonb)`
      );

      await tx.insert(schema.auditLogs).values({
        organizationId: Number(organizationId ?? 1),
        actorEmail: executedBy,
        action: 'leads.deduplication_cleanup',
        resourceType: 'lead',
        resourceId: batchId,
        previousDataReference: { totalScanned: report.totalLeadsScanned, groups: backupSnapshot.groups.length },
        newDataReference: { removedCount: totalRemoved, uniqueLeadsRetained: report.totalLeadsScanned - totalRemoved },
      });

      return {
        success: true,
        batchId,
        totalLeadsScanned: report.totalLeadsScanned,
        confirmedDuplicateGroupCount: report.confirmedDuplicateGroupCount,
        consolidatedGroupsCount: backupSnapshot.groups.length,
        removedCount: totalRemoved,
        uniqueLeadsRetained: report.totalLeadsScanned - totalRemoved,
        possibleDuplicatesCount: report.possibleDuplicatesCount,
        possibleDuplicatesForReview: report.possibleDuplicatesForReview,
      };
    });
  }

  // In-memory transactional consolidation & backup
  const report = await generateDbDuplicateReport(organizationId);
  const targetGroups = filterKeys
    ? report.confirmedDuplicateGroups.filter((g) => filterKeys.has(g.groupKey))
    : report.confirmedDuplicateGroups;

  if (targetGroups.length === 0) {
    return {
      success: true,
      batchId: null,
      totalLeadsScanned: report.totalLeadsScanned,
      confirmedDuplicateGroupCount: 0,
      consolidatedGroupsCount: 0,
      removedCount: 0,
      uniqueLeadsRetained: report.totalLeadsScanned,
      possibleDuplicatesCount: report.possibleDuplicatesCount,
      possibleDuplicatesForReview: report.possibleDuplicatesForReview,
    };
  }

  const backupGroups: any[] = [];
  let totalRemoved = 0;

  for (const group of targetGroups) {
    const primaryMem = inMemoryLeads.find((l) => String(l.id) === String(group.primaryLead.id));
    if (!primaryMem || primaryMem.deletedAt) continue;

    const dupMems = group.duplicateLeads
      .map((d) => inMemoryLeads.find((l) => String(l.id) === String(d.id)))
      .filter((l): l is any => Boolean(l && !l.deletedAt && l.id !== primaryMem.id));
    if (dupMems.length === 0) continue;

    const primaryBefore = structuredCloneSafe(primaryMem);
    const duplicatesBefore = dupMems.map((d) => structuredCloneSafe(d));
    const movedActivities: Array<{ id: number; originalLeadId: number }> = [];
    const movedClients: Array<{ id: number; originalLeadId: number }> = [];
    const movedAiContent: Array<{ id: number; originalLeadId: number }> = [];
    const movedSmsReadStates: Array<{ id: number; originalLeadId: number }> = [];

    const { mergeUpdates } = choosePrimaryAndMergePayload([primaryMem, ...dupMems]);
    Object.assign(primaryMem, mergeUpdates, { updatedAt: new Date() });

    const mergeChildArray = (key: string) => {
      if (!Array.isArray(primaryMem[key])) primaryMem[key] = [];
      const seenIds = new Set(primaryMem[key].map((item: any) => String(item.id ?? JSON.stringify(item))));
      for (const dup of dupMems) {
        for (const item of dup[key] || []) {
          const itemKey = String(item.id ?? JSON.stringify(item));
          if (!seenIds.has(itemKey)) {
            seenIds.add(itemKey);
            primaryMem[key].push({ ...item, leadId: primaryMem.id });
          }
        }
      }
    };

    for (const arrKey of ['notes', 'calls', 'emails', 'sms', 'tasks', 'audits', 'scores', 'statusHistory']) {
      mergeChildArray(arrKey);
    }

    for (const dup of dupMems) {
      for (const act of inMemoryActivities) {
        if (act.leadId === dup.id) {
          movedActivities.push({ id: act.id, originalLeadId: dup.id });
          act.leadId = primaryMem.id;
        }
      }
      for (const cli of inMemoryClients) {
        if (cli.leadId === dup.id) {
          movedClients.push({ id: cli.id, originalLeadId: dup.id });
          cli.leadId = primaryMem.id;
        }
      }
      for (const ai of inMemoryAiContent) {
        if (ai.leadId === dup.id) {
          movedAiContent.push({ id: ai.id, originalLeadId: dup.id });
          ai.leadId = primaryMem.id;
        }
      }
      for (const rs of inMemorySmsReadStates) {
        if (rs.leadId === dup.id) {
          movedSmsReadStates.push({ id: rs.id, originalLeadId: dup.id });
          rs.leadId = primaryMem.id;
        }
      }

      dup.deletedAt = new Date();
      dup.archivedAt = new Date();
      dup.leadStatus = 'Archived';
      dup.updatedAt = new Date();
      totalRemoved++;
    }

    backupGroups.push({
      groupKey: group.groupKey,
      primaryBefore,
      duplicatesBefore,
      movedActivities,
      movedClients,
      movedAiContent,
      movedSmsReadStates,
    });
  }

  inMemoryDedupBackups.push({
    id: inMemoryDedupBackups.length + 1,
    batchId,
    organizationId: organizationId ?? null,
    executedBy,
    totalScanned: report.totalLeadsScanned,
    groupsCount: backupGroups.length,
    removedCount: totalRemoved,
    snapshot: { groups: backupGroups },
    restoredAt: null,
    createdAt: new Date(),
  });

  return {
    success: true,
    batchId,
    totalLeadsScanned: report.totalLeadsScanned,
    confirmedDuplicateGroupCount: report.confirmedDuplicateGroupCount,
    consolidatedGroupsCount: backupGroups.length,
    removedCount: totalRemoved,
    uniqueLeadsRetained: report.totalLeadsScanned - totalRemoved,
    possibleDuplicatesCount: report.possibleDuplicatesCount,
    possibleDuplicatesForReview: report.possibleDuplicatesForReview,
  };
}

function structuredCloneSafe<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

export async function restoreDbDuplicateCleanup(batchId: string, organizationId?: number | null) {
  if (!batchId) {
    return { success: false, error: 'batchId is required' };
  }
  const orgId =
    organizationId !== undefined && organizationId !== null ? Number(organizationId) : NaN;
  if (!Number.isInteger(orgId) || orgId <= 0) {
    return { success: false, status: 403, error: 'Forbidden: organisation scope is required to restore a backup' };
  }

  if (isDbConfigured && db) {
    await ensureLeadDedupBackupsTable();

    return await db.transaction(async (tx: any) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(9042101)`);

      const backupRes = await tx.execute(
        sql`SELECT id, batch_id AS "batchId", organization_id AS "organizationId", snapshot, restored_at AS "restoredAt" FROM "lead_dedup_backups" WHERE batch_id = ${batchId} LIMIT 1`
      );
      const backupRow = (backupRes as any)?.rows?.[0];
      if (!backupRow || dedupBackupOrgId(backupRow) !== orgId) {
        return { success: false, status: 404, error: 'Backup batch not found' };
      }
      if (backupRow.restoredAt) {
        return { success: false, status: 409, error: 'Backup batch has already been restored' };
      }

      const snapshot = backupRow.snapshot || { groups: [] };
      let restoredLeadsCount = 0;

      for (const group of snapshot.groups || []) {
        const primaryBefore = group.primaryBefore;
        if (primaryBefore?.id) {
          await tx
            .update(schema.leads)
            .set({
              contactName: primaryBefore.contactName,
              phone: primaryBefore.phone,
              phoneE164: primaryBefore.phoneE164,
              email: primaryBefore.email,
              website: primaryBefore.website,
              yelpUrl: primaryBefore.yelpUrl,
              address: primaryBefore.address,
              city: primaryBefore.city,
              stateRegion: primaryBefore.stateRegion,
              postalCode: primaryBefore.postalCode,
              googleMapsUrl: primaryBefore.googleMapsUrl,
              googlePlaceId: primaryBefore.googlePlaceId,
              ccbLicenseNumber: primaryBefore.ccbLicenseNumber,
              niche: primaryBefore.niche,
              industry: primaryBefore.industry,
              serviceCategory: primaryBefore.serviceCategory,
              opportunityAngle: primaryBefore.opportunityAngle,
              recommendedService: primaryBefore.recommendedService,
              leadStatus: primaryBefore.leadStatus,
              leadScore: primaryBefore.leadScore,
              isHotTarget: primaryBefore.isHotTarget,
              doNotContact: primaryBefore.doNotContact,
              firstConnectionAttempt: primaryBefore.firstConnectionAttempt
                ? new Date(primaryBefore.firstConnectionAttempt)
                : null,
              updatedAt: new Date(),
            })
            .where(eq(schema.leads.id, Number(primaryBefore.id)));
        }

        for (const dupBefore of group.duplicatesBefore || []) {
          await tx
            .update(schema.leads)
            .set({
              deletedAt: dupBefore.deletedAt ? new Date(dupBefore.deletedAt) : null,
              archivedAt: dupBefore.archivedAt ? new Date(dupBefore.archivedAt) : null,
              leadStatus: dupBefore.leadStatus,
              normalizedPhone: null,
              normalizedDomain: null,
              updatedAt: new Date(),
            })
            .where(eq(schema.leads.id, Number(dupBefore.id)));
          restoredLeadsCount++;
        }

        for (const childRef of group.reassignedChildren || []) {
          const tableDef = STANDARD_LEAD_CHILD_TABLES.find((t) => t.key === childRef.tableKey);
          if (!tableDef || !Array.isArray(childRef.rowIds) || childRef.rowIds.length === 0) continue;
          await tx
            .update(tableDef.table as any)
            .set({ leadId: Number(childRef.originalLeadId) })
            .where(inArray((tableDef.table as any).id, childRef.rowIds.map(Number)));
        }

        const ldBackup = group.leadDetailsBackup;
        if (ldBackup?.reassignedId?.id) {
          await tx
            .update(schema.leadDetails)
            .set({ leadId: Number(ldBackup.reassignedId.originalLeadId), updatedAt: new Date() })
            .where(eq(schema.leadDetails.id, Number(ldBackup.reassignedId.id)));
        } else if (ldBackup?.primaryBefore?.id) {
          await tx
            .update(schema.leadDetails)
            .set({
              description: ldBackup.primaryBefore.description,
              businessHours: ldBackup.primaryBefore.businessHours,
              yearEstablished: ldBackup.primaryBefore.yearEstablished,
              employeeSize: ldBackup.primaryBefore.employeeSize,
              serviceArea: ldBackup.primaryBefore.serviceArea,
              notes: ldBackup.primaryBefore.notes,
              updatedAt: new Date(),
            })
            .where(eq(schema.leadDetails.id, Number(ldBackup.primaryBefore.id)));
        }

        for (const delLd of ldBackup?.deletedDuplicates || []) {
          await tx.insert(schema.leadDetails).values({
            leadId: Number(delLd.leadId),
            description: delLd.description,
            businessHours: delLd.businessHours,
            yearEstablished: delLd.yearEstablished,
            employeeSize: delLd.employeeSize,
            serviceArea: delLd.serviceArea,
            websiteStatus: delLd.websiteStatus,
            notes: delLd.notes,
          });
        }
      }

      await tx.execute(
        sql`UPDATE "lead_dedup_backups" SET restored_at = now() WHERE batch_id = ${batchId}`
      );

      return {
        success: true,
        batchId,
        restoredLeadsCount,
      };
    });
  }

  // In-memory restore
  const backup = inMemoryDedupBackups.find((b) => b.batchId === batchId);
  if (!backup || dedupBackupOrgId(backup) !== orgId) {
    return { success: false, status: 404, error: 'Backup batch not found' };
  }
  if (backup.restoredAt) {
    return { success: false, status: 409, error: 'Backup batch has already been restored' };
  }

  let restoredLeadsCount = 0;
  for (const group of backup.snapshot?.groups || []) {
    const pIdx = inMemoryLeads.findIndex((l) => String(l.id) === String(group.primaryBefore.id));
    if (pIdx >= 0) {
      inMemoryLeads[pIdx] = structuredCloneSafe(group.primaryBefore);
    }
    for (const dupBefore of group.duplicatesBefore || []) {
      const dIdx = inMemoryLeads.findIndex((l) => String(l.id) === String(dupBefore.id));
      if (dIdx >= 0) {
        inMemoryLeads[dIdx] = structuredCloneSafe(dupBefore);
        restoredLeadsCount++;
      }
    }
    for (const actRef of group.movedActivities || []) {
      const a = inMemoryActivities.find((x) => x.id === actRef.id);
      if (a) a.leadId = actRef.originalLeadId;
    }
    for (const cliRef of group.movedClients || []) {
      const c = inMemoryClients.find((x) => x.id === cliRef.id);
      if (c) c.leadId = cliRef.originalLeadId;
    }
    for (const aiRef of group.movedAiContent || []) {
      const ai = inMemoryAiContent.find((x) => x.id === aiRef.id);
      if (ai) ai.leadId = aiRef.originalLeadId;
    }
    for (const rsRef of group.movedSmsReadStates || []) {
      const rs = inMemorySmsReadStates.find((x) => x.id === rsRef.id);
      if (rs) rs.leadId = rsRef.originalLeadId;
    }
  }

  backup.restoredAt = new Date();
  return {
    success: true,
    batchId,
    restoredLeadsCount,
  };
}

function buildStrictPrimaryMergeUpdates(primaryRow: any, dupRow: any): Record<string, any> {
  const mergeUpdates = computeNonDestructiveEnrichment(primaryRow, dupRow);

  const primaryFirst = primaryRow.firstConnectionAttempt ? new Date(primaryRow.firstConnectionAttempt) : null;
  const dupFirst = dupRow.firstConnectionAttempt ? new Date(dupRow.firstConnectionAttempt) : null;
  if (dupFirst && !isNaN(dupFirst.getTime())) {
    if (!primaryFirst || isNaN(primaryFirst.getTime()) || dupFirst.getTime() < primaryFirst.getTime()) {
      mergeUpdates.firstConnectionAttempt = dupFirst;
    }
  }

  const primaryScore = Number(primaryRow.leadScore ?? 0);
  const dupScore = Number(dupRow.leadScore ?? 0);
  if (Number.isFinite(dupScore) && dupScore > primaryScore) {
    mergeUpdates.leadScore = dupScore;
  }

  if (!primaryRow.isHotTarget && dupRow.isHotTarget) {
    mergeUpdates.isHotTarget = true;
  }
  if (!primaryRow.doNotContact && dupRow.doNotContact) {
    mergeUpdates.doNotContact = true;
  }

  return mergeUpdates;
}

export async function mergeDbDuplicatePair(params: {
  primaryId: number;
  duplicateId: number;
  executedBy?: string;
  organizationId?: number | null;
}) {
  const primaryId = Number(params.primaryId);
  const duplicateId = Number(params.duplicateId);
  const executedBy = params.executedBy || 'Agency Administrator';
  const scopedOrgId =
    params.organizationId !== undefined && params.organizationId !== null
      ? Number(params.organizationId)
      : undefined;

  if (!Number.isFinite(primaryId) || !Number.isFinite(duplicateId) || primaryId === duplicateId) {
    return { success: false, status: 400, error: 'Valid distinct primaryId and duplicateId are required' };
  }
  if (scopedOrgId === undefined || !Number.isInteger(scopedOrgId) || scopedOrgId <= 0) {
    return { success: false, status: 403, error: 'Forbidden: organisation scope is required for duplicate merge' };
  }

  const batchId = `DEDUP-PAIR-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  if (isDbConfigured && db) {
    await ensureLeadsYelpUrlColumn();
    await ensureLeadDedupBackupsTable();
    await ensureLeadDedupDismissalsTable();

    return await db.transaction(async (tx: any) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(9042101)`);

      const [primaryRow] = await tx
        .select()
        .from(schema.leads)
        .where(eq(schema.leads.id, primaryId))
        .limit(1);
      const [dupRow] = await tx
        .select()
        .from(schema.leads)
        .where(eq(schema.leads.id, duplicateId))
        .limit(1);

      if (!primaryRow || primaryRow.deletedAt || !dupRow || dupRow.deletedAt) {
        return { success: false, status: 404, error: 'One or both leads not found or already archived' };
      }
      if (
        scopedOrgId !== undefined &&
        (Number(primaryRow.organizationId ?? 1) !== scopedOrgId ||
          Number(dupRow.organizationId ?? 1) !== scopedOrgId)
      ) {
        return { success: false, status: 403, error: 'Forbidden: cross-organization lead merge denied' };
      }

      const mergeUpdates = buildStrictPrimaryMergeUpdates(primaryRow, dupRow);
      const groupKey = `manual-pair-${primaryId}-${duplicateId}`;

      const groupBackup: any = {
        groupKey,
        primaryBefore: primaryRow,
        duplicatesBefore: [dupRow],
        reassignedChildren: [],
        leadDetailsBackup: {
          primaryBefore: null,
          deletedDuplicates: [],
          reassignedId: null,
        },
      };

      const [primaryDetails] = await tx
        .select()
        .from(schema.leadDetails)
        .where(eq(schema.leadDetails.leadId, primaryId))
        .limit(1);
      groupBackup.leadDetailsBackup.primaryBefore = primaryDetails || null;

      const [dupDetails] = await tx
        .select()
        .from(schema.leadDetails)
        .where(eq(schema.leadDetails.leadId, duplicateId))
        .limit(1);

      if (dupDetails) {
        if (!groupBackup.leadDetailsBackup.primaryBefore) {
          await tx
            .update(schema.leadDetails)
            .set({ leadId: primaryId, updatedAt: new Date() })
            .where(eq(schema.leadDetails.id, dupDetails.id));
          groupBackup.leadDetailsBackup.reassignedId = {
            id: dupDetails.id,
            originalLeadId: duplicateId,
          };
          groupBackup.leadDetailsBackup.primaryBefore = dupDetails;
        } else {
          groupBackup.leadDetailsBackup.deletedDuplicates.push(dupDetails);
          const curPrimary = groupBackup.leadDetailsBackup.primaryBefore;
          const detailPatch: any = {};
          if (!isMeaningfulValue(curPrimary?.description) && isMeaningfulValue(dupDetails.description)) {
            detailPatch.description = dupDetails.description;
          }
          if (!isMeaningfulValue(curPrimary?.businessHours) && isMeaningfulValue(dupDetails.businessHours)) {
            detailPatch.businessHours = dupDetails.businessHours;
          }
          if (!curPrimary?.yearEstablished && dupDetails.yearEstablished) {
            detailPatch.yearEstablished = dupDetails.yearEstablished;
          }
          if (!isMeaningfulValue(curPrimary?.employeeSize) && isMeaningfulValue(dupDetails.employeeSize)) {
            detailPatch.employeeSize = dupDetails.employeeSize;
          }
          if (!isMeaningfulValue(curPrimary?.serviceArea) && isMeaningfulValue(dupDetails.serviceArea)) {
            detailPatch.serviceArea = dupDetails.serviceArea;
          }
          if (isMeaningfulValue(dupDetails.notes)) {
            if (!isMeaningfulValue(curPrimary?.notes)) {
              detailPatch.notes = dupDetails.notes;
            } else if (!String(curPrimary.notes).includes(String(dupDetails.notes))) {
              detailPatch.notes = `${curPrimary.notes}\n---\n${dupDetails.notes}`;
            }
          }
          if (Object.keys(detailPatch).length > 0 && curPrimary?.id) {
            detailPatch.updatedAt = new Date();
            await tx
              .update(schema.leadDetails)
              .set(detailPatch)
              .where(eq(schema.leadDetails.id, curPrimary.id));
          }
          await tx.delete(schema.leadDetails).where(eq(schema.leadDetails.id, dupDetails.id));
        }
      }

      for (const childDef of STANDARD_LEAD_CHILD_TABLES) {
        const childRows = await tx
          .select({ id: (childDef.table as any).id })
          .from(childDef.table as any)
          .where(eq((childDef.table as any).leadId, duplicateId));
        const rowIds = childRows.map((r: any) => Number(r.id)).filter(Number.isFinite);
        if (rowIds.length > 0) {
          await tx
            .update(childDef.table as any)
            .set({ leadId: primaryId })
            .where(inArray((childDef.table as any).id, rowIds));
          groupBackup.reassignedChildren.push({
            tableKey: childDef.key,
            rowIds,
            originalLeadId: duplicateId,
          });
        }
      }

      const now = new Date();
      await tx
        .update(schema.leads)
        .set({
          deletedAt: now,
          archivedAt: now,
          leadStatus: 'Archived',
          normalizedPhone: null,
          normalizedDomain: null,
          updatedAt: now,
        })
        .where(eq(schema.leads.id, duplicateId));

      const primaryUpdated = { ...primaryRow, ...mergeUpdates };
      const primaryKeys = computeLeadDedupKeys(primaryUpdated);
      await tx
        .update(schema.leads)
        .set({
          ...mergeUpdates,
          normalizedPhone: primaryKeys.normalizedPhone,
          normalizedDomain: primaryKeys.normalizedDomain,
          normalizedNameCity: primaryKeys.normalizedNameCity,
          updatedAt: now,
        })
        .where(eq(schema.leads.id, primaryId));

      const backupSnapshot = { groups: [groupBackup] };
      await tx.execute(
        sql`INSERT INTO "lead_dedup_backups" ("batch_id", "organization_id", "executed_by", "total_scanned", "groups_count", "removed_count", "snapshot")
            VALUES (${batchId}, ${scopedOrgId ?? null}, ${executedBy}, 2, 1, 1, ${JSON.stringify(backupSnapshot)}::jsonb)`
      );

      await tx.insert(schema.auditLogs).values({
        organizationId: Number(scopedOrgId ?? 1),
        actorEmail: executedBy,
        action: 'leads.dedup_pair_merged',
        resourceType: 'lead',
        resourceId: batchId,
        previousDataReference: { primaryId, duplicateId },
        newDataReference: { primaryId, archivedDuplicateId: duplicateId, executedBy },
      });

      return {
        success: true,
        batchId,
        primaryId,
        duplicateId,
        removedCount: 1,
      };
    });
  }

  // In-memory manual pair merge
  const primaryMem = inMemoryLeads.find((l) => Number(l.id) === primaryId && !l.deletedAt);
  const dupMem = inMemoryLeads.find((l) => Number(l.id) === duplicateId && !l.deletedAt);
  if (!primaryMem || !dupMem) {
    return { success: false, status: 404, error: 'One or both leads not found or already archived' };
  }
  if (
    scopedOrgId !== undefined &&
    (Number(primaryMem.organizationId ?? 1) !== scopedOrgId ||
      Number(dupMem.organizationId ?? 1) !== scopedOrgId)
  ) {
    return { success: false, status: 403, error: 'Forbidden: cross-organization lead merge denied' };
  }

  const primaryBefore = structuredCloneSafe(primaryMem);
  const duplicatesBefore = [structuredCloneSafe(dupMem)];
  const movedActivities: Array<{ id: number; originalLeadId: number }> = [];
  const movedClients: Array<{ id: number; originalLeadId: number }> = [];
  const movedAiContent: Array<{ id: number; originalLeadId: number }> = [];
  const movedSmsReadStates: Array<{ id: number; originalLeadId: number }> = [];

  const mergeUpdates = buildStrictPrimaryMergeUpdates(primaryMem, dupMem);
  Object.assign(primaryMem, mergeUpdates, { updatedAt: new Date() });
  const pKeys = computeLeadDedupKeys(primaryMem);
  primaryMem.normalizedPhone = pKeys.normalizedPhone;
  primaryMem.normalizedDomain = pKeys.normalizedDomain;
  primaryMem.normalizedNameCity = pKeys.normalizedNameCity;

  for (const arrKey of ['notes', 'calls', 'emails', 'sms', 'tasks', 'audits', 'scores', 'statusHistory']) {
    if (!Array.isArray(primaryMem[arrKey])) primaryMem[arrKey] = [];
    const seenIds = new Set(primaryMem[arrKey].map((item: any) => String(item.id ?? JSON.stringify(item))));
    for (const item of dupMem[arrKey] || []) {
      const itemKey = String(item.id ?? JSON.stringify(item));
      if (!seenIds.has(itemKey)) {
        seenIds.add(itemKey);
        primaryMem[arrKey].push({ ...item, leadId: primaryMem.id });
      }
    }
  }

  for (const act of inMemoryActivities) {
    if (act.leadId === dupMem.id) {
      movedActivities.push({ id: act.id, originalLeadId: dupMem.id });
      act.leadId = primaryMem.id;
    }
  }
  for (const cli of inMemoryClients) {
    if (cli.leadId === dupMem.id) {
      movedClients.push({ id: cli.id, originalLeadId: dupMem.id });
      cli.leadId = primaryMem.id;
    }
  }
  for (const ai of inMemoryAiContent) {
    if (ai.leadId === dupMem.id) {
      movedAiContent.push({ id: ai.id, originalLeadId: dupMem.id });
      ai.leadId = primaryMem.id;
    }
  }
  for (const rs of inMemorySmsReadStates) {
    if (rs.leadId === dupMem.id) {
      movedSmsReadStates.push({ id: rs.id, originalLeadId: dupMem.id });
      rs.leadId = primaryMem.id;
    }
  }

  dupMem.deletedAt = new Date();
  dupMem.archivedAt = new Date();
  dupMem.leadStatus = 'Archived';
  dupMem.normalizedPhone = null;
  dupMem.normalizedDomain = null;
  dupMem.updatedAt = new Date();

  inMemoryDedupBackups.push({
    id: inMemoryDedupBackups.length + 1,
    batchId,
    organizationId: scopedOrgId ?? null,
    executedBy,
    totalScanned: 2,
    groupsCount: 1,
    removedCount: 1,
    snapshot: {
      groups: [
        {
          groupKey: `manual-pair-${primaryId}-${duplicateId}`,
          primaryBefore,
          duplicatesBefore,
          movedActivities,
          movedClients,
          movedAiContent,
          movedSmsReadStates,
        },
      ],
    },
    restoredAt: null,
    createdAt: new Date(),
  });

  return {
    success: true,
    batchId,
    primaryId,
    duplicateId,
    removedCount: 1,
  };
}

export async function dismissDbPossibleDuplicatePair(params: {
  leadAId: number;
  leadBId: number;
  reason?: string;
  dismissedBy?: string;
  organizationId?: number | null;
}) {
  const leadAId = Number(params.leadAId);
  const leadBId = Number(params.leadBId);
  if (!Number.isFinite(leadAId) || !Number.isFinite(leadBId) || leadAId === leadBId) {
    return { success: false, status: 400, error: 'Valid distinct leadAId and leadBId are required' };
  }

  const pairKey = canonicalPossiblePairKey(leadAId, leadBId);
  const [minId, maxId] = leadAId < leadBId ? [leadAId, leadBId] : [leadBId, leadAId];
  const reason = params.reason || 'Confirmed distinct businesses sharing identifier';
  const dismissedBy = params.dismissedBy || 'Agency Administrator';
  const orgId =
    params.organizationId !== undefined && params.organizationId !== null
      ? Number(params.organizationId)
      : NaN;
  if (!Number.isInteger(orgId) || orgId <= 0) {
    return { success: false, status: 403, error: 'Forbidden: organisation scope is required to dismiss a duplicate pair' };
  }

  if (isDbConfigured && db) {
    await ensureLeadDedupDismissalsTable();
    await db.execute(
      sql`INSERT INTO "lead_dedup_dismissals" ("pair_key", "organization_id", "lead_a_id", "lead_b_id", "reason", "dismissed_by")
          VALUES (${pairKey}, ${orgId}, ${minId}, ${maxId}, ${reason}, ${dismissedBy})
          ON CONFLICT ("pair_key") DO UPDATE SET "reason" = EXCLUDED."reason", "dismissed_by" = EXCLUDED."dismissed_by", "organization_id" = EXCLUDED."organization_id"`
    );
    await db.insert(schema.auditLogs).values({
      organizationId: orgId,
      action: 'leads.dedup_pair_dismissed',
      resourceType: 'lead',
      resourceId: pairKey,
      newDataReference: { leadAId: minId, leadBId: maxId, reason, dismissedBy },
    });
    return { success: true, pairKey };
  }

  inMemoryDedupDismissals.set(pairKey, orgId);
  return { success: true, pairKey };
}

function stripMapsKeysFromRawPayload(rawPayload: any) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return rawPayload;
  }
  const cloned = { ...rawPayload };
  delete cloned.google_maps_url;
  delete cloned.googleMapsUrl;
  delete cloned.gmbMapsUrl;
  delete cloned.gmb_url;
  delete cloned['Google Maps URL'];
  delete cloned.google_place_id;
  delete cloned.googlePlaceId;
  delete cloned.place_id;
  delete cloned.placeId;
  return cloned;
}

export async function unlinkDbMismatchedMapsUrl(params: {
  leadId: number;
  executedBy?: string;
  organizationId?: number | null;
}) {
  const leadId = Number(params.leadId);
  const executedBy = params.executedBy || 'Agency Administrator';
  const scopedOrgId =
    params.organizationId !== undefined && params.organizationId !== null
      ? Number(params.organizationId)
      : undefined;
  if (!Number.isFinite(leadId)) {
    return { success: false, status: 400, error: 'Valid numeric leadId is required' };
  }

  if (isDbConfigured && db) {
    await ensureLeadsYelpUrlColumn();
    const [row] = await db
      .select()
      .from(schema.leads)
      .where(eq(schema.leads.id, leadId))
      .limit(1);

    if (!row || row.deletedAt) {
      return { success: false, status: 404, error: 'Lead not found or archived' };
    }
    if (scopedOrgId !== undefined && Number(row.organizationId ?? 1) !== scopedOrgId) {
      return { success: false, status: 403, error: 'Forbidden: cross-organization access denied' };
    }

    const previousGoogleMapsUrl = row.googleMapsUrl || '';
    const cleanedPayload = stripMapsKeysFromRawPayload(row.rawPayload);

    await db
      .update(schema.leads)
      .set({
        googleMapsUrl: '',
        googlePlaceId: null,
        rawPayload: cleanedPayload,
        updatedAt: new Date(),
      })
      .where(eq(schema.leads.id, leadId));

    await db.insert(schema.auditLogs).values({
      organizationId: Number(row.organizationId ?? 1),
      action: 'leads.unlink_mismatched_maps_url',
      resourceType: 'lead',
      resourceId: String(leadId),
      previousDataReference: { googleMapsUrl: previousGoogleMapsUrl, googlePlaceId: row.googlePlaceId },
      newDataReference: { googleMapsUrl: '', googlePlaceId: null, executedBy },
    });

    return { success: true, leadId, previousGoogleMapsUrl };
  }

  const lead = inMemoryLeads.find((l) => Number(l.id) === leadId && !l.deletedAt);
  if (!lead) {
    return { success: false, status: 404, error: 'Lead not found or archived' };
  }
  if (scopedOrgId !== undefined && Number(lead.organizationId ?? 1) !== scopedOrgId) {
    return { success: false, status: 403, error: 'Forbidden: cross-organization access denied' };
  }

  const previousGoogleMapsUrl = lead.googleMapsUrl || '';
  lead.googleMapsUrl = '';
  lead.googlePlaceId = null;
  if (lead.rawPayload) {
    lead.rawPayload = stripMapsKeysFromRawPayload(lead.rawPayload);
  }
  lead.updatedAt = new Date();

  return { success: true, leadId, previousGoogleMapsUrl };
}

