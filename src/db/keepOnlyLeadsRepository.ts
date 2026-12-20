/**
 * DB/in-memory store for the keep-only-listed-leads cleanup.
 * Soft-delete only; see src/server/keepOnlyLeads.ts for the contract.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import { inMemoryLeads } from './repositoryState.js';
import {
  executeKeepOnlyLeads,
  type KeepOnlyLeadsResult,
  type KeepOnlyLeadsStore,
} from '../server/keepOnlyLeads.js';

export async function keepOnlyDbLeads(params: {
  organizationId: number;
  keepLeadIds: unknown;
  dryRun: boolean;
  confirmText?: unknown;
  audit: KeepOnlyLeadsStore['audit'];
}): Promise<KeepOnlyLeadsResult> {
  const store: KeepOnlyLeadsStore =
    isDbConfigured && db
      ? {
          async withTransaction(fn) {
            return db.transaction(async (tx: any) =>
              fn({
                async loadActiveLeads(organizationId) {
                  const res: any = await tx.execute(sql`
                    SELECT lead_id, business_name, organization_id, lead_status
                    FROM leads
                    WHERE deleted_at IS NULL
                      AND COALESCE(organization_id, 1) = ${organizationId}
                    FOR UPDATE
                  `);
                  return (res?.rows || []).map((r: any) => ({
                    leadId: String(r.lead_id),
                    businessName: String(r.business_name || r.lead_id),
                    organizationId:
                      r.organization_id == null ? null : Number(r.organization_id),
                    leadStatus: r.lead_status ?? null,
                  }));
                },
                async archiveOthers(organizationId, keepLeadIds, now) {
                  const res: any = await tx.execute(sql`
                    UPDATE leads
                    SET
                      deleted_at = ${now},
                      archived_at = COALESCE(archived_at, ${now}),
                      lead_status = 'Archived',
                      updated_at = ${now}
                    WHERE deleted_at IS NULL
                      AND COALESCE(organization_id, 1) = ${organizationId}
                      AND lead_id NOT IN (${sql.join(
                        keepLeadIds.map((id) => sql`${id}`),
                        sql`, `
                      )})
                    RETURNING id
                  `);
                  return (res?.rows || []).length;
                },
              })
            );
          },
          audit: params.audit,
        }
      : {
          async withTransaction(fn) {
            const snapshot = inMemoryLeads.map((l: any) => ({ ...l }));
            try {
              return await fn({
                async loadActiveLeads(organizationId) {
                  return inMemoryLeads
                    .filter(
                      (l: any) =>
                        l &&
                        !l.deletedAt &&
                        Number(l.organizationId ?? 1) === organizationId
                    )
                    .map((l: any) => ({
                      leadId: String(l.leadId ?? l.id),
                      businessName: String(l.businessName || l.leadId || l.id),
                      organizationId:
                        l.organizationId == null ? null : Number(l.organizationId),
                      leadStatus: l.leadStatus ?? null,
                    }));
                },
                async archiveOthers(organizationId, keepLeadIds, now) {
                  let archived = 0;
                  for (const lead of inMemoryLeads as any[]) {
                    if (
                      lead &&
                      !lead.deletedAt &&
                      Number(lead.organizationId ?? 1) === organizationId &&
                      !keepLeadIds.includes(String(lead.leadId ?? lead.id))
                    ) {
                      lead.deletedAt = now;
                      lead.archivedAt = lead.archivedAt || now;
                      lead.leadStatus = 'Archived';
                      lead.updatedAt = now;
                      archived += 1;
                    }
                  }
                  return archived;
                },
              });
            } catch (err) {
              inMemoryLeads.length = 0;
              inMemoryLeads.push(...snapshot);
              throw err;
            }
          },
          audit: params.audit,
        };

  return executeKeepOnlyLeads({
    organizationId: params.organizationId,
    keepLeadIds: params.keepLeadIds,
    dryRun: params.dryRun,
    confirmText: params.confirmText,
    store,
  });
}
