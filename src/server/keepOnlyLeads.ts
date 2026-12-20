/**
 * Keep-only-listed-leads cleanup.
 *
 * Safety contract:
 * - 1..100 unique public lead IDs, every one must exist ACTIVE in the
 *   caller's organisation or the whole request aborts (no partial run).
 * - Dry-run only reports counts + the kept businesses.
 * - Execute requires confirmText exactly `KEEP <n>` and soft-deletes
 *   (deleted_at + lead_status='Archived') every other active lead in
 *   the organisation inside one transaction. Never hard-deletes,
 *   never touches other organisations or already-deleted rows, so the
 *   cleanup is reversible by clearing deleted_at.
 */

export interface KeepOnlyLeadRow {
  leadId: string;
  businessName: string;
  organizationId: number | null;
  leadStatus?: string | null;
  deletedAt?: Date | null;
  updatedAt?: Date | null;
}

export interface KeepOnlyTransactionStore {
  loadActiveLeads(organizationId: number): Promise<KeepOnlyLeadRow[]>;
  archiveOthers(
    organizationId: number,
    keepLeadIds: string[],
    now: Date
  ): Promise<number>;
}

export interface KeepOnlyLeadsStore {
  withTransaction<T>(
    fn: (tx: KeepOnlyTransactionStore) => Promise<T>
  ): Promise<T>;
  audit(entry: {
    action: string;
    resourceType: string;
    resourceId: string;
    newData: Record<string, unknown>;
  }): Promise<void>;
}

export interface KeepOnlyLeadsResult {
  success: true;
  dryRun: boolean;
  activeTotal: number;
  keepCount: number;
  archiveCount: number;
  archivedCount: number;
  remainingCount: number;
  keepLeads: Array<{ id: string; business: string }>;
  missingLeadIds: string[];
}

export class KeepOnlyLeadsError extends Error {
  statusCode: number;
  missingLeadIds: string[];

  constructor(message: string, statusCode = 400, missingLeadIds: string[] = []) {
    super(message);
    this.name = 'KeepOnlyLeadsError';
    this.statusCode = statusCode;
    this.missingLeadIds = missingLeadIds;
  }
}

export function validateKeepLeadIds(input: unknown): string[] {
  if (!Array.isArray(input)) {
    throw new KeepOnlyLeadsError('keepLeadIds must be an array of lead IDs.');
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    const id = String(raw ?? '').trim();
    if (!id) continue;
    if (id.length > 100) {
      throw new KeepOnlyLeadsError(`Lead ID too long: ${id.slice(0, 40)}…`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  if (ids.length === 0) {
    throw new KeepOnlyLeadsError('keepLeadIds must contain at least one lead ID.');
  }
  if (ids.length > 100) {
    throw new KeepOnlyLeadsError('keepLeadIds accepts at most 100 lead IDs.');
  }
  return ids;
}

export async function executeKeepOnlyLeads(params: {
  organizationId: number;
  keepLeadIds: unknown;
  dryRun: boolean;
  confirmText?: unknown;
  store: KeepOnlyLeadsStore;
  now?: Date;
}): Promise<KeepOnlyLeadsResult> {
  const organizationId = Number(params.organizationId);
  if (!Number.isInteger(organizationId) || organizationId <= 0) {
    throw new KeepOnlyLeadsError(
      'Forbidden: organisation scope is required.',
      403
    );
  }
  const keepLeadIds = validateKeepLeadIds(params.keepLeadIds);
  const dryRun = params.dryRun === true;
  if (!dryRun && params.confirmText !== `KEEP ${keepLeadIds.length}`) {
    throw new KeepOnlyLeadsError(
      `Confirmation mismatch: type KEEP ${keepLeadIds.length} exactly to archive all other leads.`
    );
  }
  const now = params.now ?? new Date();

  const result = await params.store.withTransaction(async (tx) => {
    const active = await tx.loadActiveLeads(organizationId);
    const byId = new Map(active.map((lead) => [lead.leadId, lead]));
    const missingLeadIds = keepLeadIds.filter((id) => !byId.has(id));
    if (missingLeadIds.length > 0) {
      throw new KeepOnlyLeadsError(
        `Aborted, nothing archived: ${missingLeadIds.length} keep ID(s) not found active in your organisation: ${missingLeadIds.join(', ')}`,
        422,
        missingLeadIds
      );
    }
    const archiveCount = active.length - keepLeadIds.length;
    const archivedCount = dryRun
      ? 0
      : await tx.archiveOthers(organizationId, keepLeadIds, now);
    return {
      success: true as const,
      dryRun,
      activeTotal: active.length,
      keepCount: keepLeadIds.length,
      archiveCount,
      archivedCount,
      remainingCount: active.length - archivedCount,
      keepLeads: keepLeadIds.map((id) => ({
        id,
        business: byId.get(id)?.businessName || id,
      })),
      missingLeadIds: [] as string[],
    };
  });

  if (!dryRun) {
    await params.store.audit({
      action: 'lead.keep_only',
      resourceType: 'lead',
      resourceId: `keep:${keepLeadIds.length}`,
      newData: {
        keepLeadIds,
        activeTotal: result.activeTotal,
        keepCount: result.keepCount,
        archivedCount: result.archivedCount,
        remainingCount: result.remainingCount,
      },
    });
  }
  return result;
}
