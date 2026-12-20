/**
 * Async lead import (Sprint 4 batch B, MCA-033).
 *
 * Job-based import on the Sprint 2 durable queue (outbound_jobs,
 * job_type 'lead_import'): enqueue stages the rows in lead_import_runs
 * and puts only {importRunId} on the queue; the cron drain handler
 * processes the run in chunks through the existing batchImportDbLeads
 * (same server-side dedup: confirmed duplicates merge/skip, possible
 * duplicates skip unless explicitly allowed), updating progress +
 * per-row results after every chunk so a retry resumes from
 * next_row_index instead of restarting. The synchronous
 * POST /api/leads/batch-import route is untouched and keeps working.
 *
 * Guarantees preserved: org-scoped runs (cross-org id = 404), contact
 * cap checked at enqueue for the whole file and again per chunk before
 * inserting (a run that loses the cap race ends 'blocked', it does not
 * over-import), inserted contacts metered idempotently per lead id,
 * restricted sales roles import only into their own assignment, foreign
 * assignee ids are stripped, and no consent is created or inferred from
 * import rows. Optional verifyContacts/enrich run the MCA-033
 * verification/enrichment hooks on newly inserted leads only.
 */
import crypto from 'node:crypto';
import { batchImportDbLeads, listDbTeamUsers } from '../db/repository.js';
import { isRestrictedSalesRole } from '../db/repositoryShared.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import {
  getLeadImportRun,
  insertLeadImportRun,
  listLeadImportRuns,
  updateLeadImportRun,
  type LeadImportRun,
} from '../db/leadManagementRepository.js';
import { recordAudit } from './auditLog.js';
import type { OutboundJob } from './jobQueue.js';
import {
  LeadManagementError,
  type LeadManagementActor,
  type LeadManagementCtx,
} from './leadManagementService.js';
import {
  runLeadEnrichment,
  runLeadVerification,
  verifyEmailLocal,
} from './leadVerificationService.js';
import {
  USAGE_METRICS,
  checkUsageCap,
  meterContactsCreated,
} from './usageMetering.js';

export const MAX_ASYNC_IMPORT_ROWS = 5000;
export const IMPORT_CHUNK_SIZE = 100;

const bad = (msg: string, code = 'LEAD_IMPORT_BAD_REQUEST') =>
  new LeadManagementError(code, 400, msg);
const notFound = () =>
  new LeadManagementError('NOT_FOUND', 404, 'Import run not found in this organisation');

function audit(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  action: string,
  resourceId: string,
  newData?: unknown,
  outcome?: 'success' | 'denied' | 'failed' | 'error'
) {
  return recordAudit(getAuditStore(), {
    organizationId,
    userId: actor.userId,
    actorEmail: actor.email,
    actorRole: actor.role,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    action,
    resourceType: 'lead_import_run',
    resourceId,
    ...(outcome ? { outcome } : {}),
    ...(newData !== undefined ? { newData } : {}),
  });
}

export function importRowBusinessName(row: any): string {
  if (!row || typeof row !== 'object') return '';
  const name =
    row.business_name || row.Business_Name || row['Business Name'] ||
    row.businessName || row.company_name || row.companyName ||
    row['Company Name'] || row.name;
  return name == null ? '' : String(name).trim();
}

/** Per-row validation; errors are reported, the row is not imported. */
export function validateImportRow(row: any): string[] {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    return ['Row is not an object'];
  }
  const errors: string[] = [];
  if (!importRowBusinessName(row)) errors.push('Business name is required');
  const email = row.email || row.Email || row['Email Address'];
  if (email && String(email).trim() && verifyEmailLocal(email).status === 'format_invalid') {
    errors.push(`Invalid email format: ${String(email).trim().slice(0, 80)}`);
  }
  const phone = row.phone || row.Phone || row.phone_e164 || row.phoneE164;
  if (phone && String(phone).trim()) {
    const digits = String(phone).replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      errors.push(`Invalid phone number: ${String(phone).trim().slice(0, 40)}`);
    }
  }
  return errors;
}

function publicRun(run: LeadImportRun, includeResults = false) {
  const terminal = ['completed', 'completed_with_errors', 'failed', 'cancelled', 'blocked'].includes(run.status);
  return {
    id: run.id,
    status: run.status,
    fileName: run.fileName,
    totalRows: run.totalRows,
    processedRows: run.processedRows,
    progressPercent:
      run.totalRows > 0 ? Math.round((run.processedRows / run.totalRows) * 100) : 100,
    insertedCount: run.insertedCount,
    skippedCount: run.skippedCount,
    mergedCount: run.mergedCount,
    duplicateCount: run.duplicateCount,
    possibleDuplicateCount: run.possibleDuplicateCount,
    failedCount: run.failedCount,
    options: run.options ?? {},
    jobId: run.jobId,
    error: run.error,
    terminal,
    createdByUserId: run.createdByUserId,
    startedAt: run.startedAt ? new Date(run.startedAt).toISOString() : null,
    completedAt: run.completedAt ? new Date(run.completedAt).toISOString() : null,
    createdAt: run.createdAt ? new Date(run.createdAt).toISOString() : null,
    updatedAt: run.updatedAt ? new Date(run.updatedAt).toISOString() : null,
    ...(includeResults ? { rowResults: run.rowResults ?? [] } : {}),
  };
}

export async function enqueueLeadImport(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  input: any
) {
  const rows = input?.rows;
  if (!Array.isArray(rows)) throw bad('rows must be an array');
  if (rows.length === 0) throw bad('rows must not be empty');
  if (rows.length > MAX_ASYNC_IMPORT_ROWS) {
    throw bad(
      `Async import is capped at ${MAX_ASYNC_IMPORT_ROWS} rows per run (got ${rows.length}); split the file`,
      'LEAD_IMPORT_ROW_CAP'
    );
  }
  const fileName = String(input?.fileName || input?.meta?.fileName || 'upload.csv').slice(0, 200);
  const idempotencyKey =
    String(input?.idempotencyKey || '').trim().slice(0, 200) ||
    `import-${crypto.randomUUID()}`;

  // Contact cap for the whole file, exactly like the synchronous route:
  // an over-cap import is refused up front rather than partially applied.
  const cap = await checkUsageCap({
    organizationId,
    metric: USAGE_METRICS.CONTACT_CREATED,
    units: rows.length,
    actor: { userId: actor.userId, actorEmail: actor.email, actorRole: actor.role },
  });
  if (!cap.allowed) {
    throw new LeadManagementError(cap.code, 402, cap.reason, {
      usage: { metric: cap.metric, used: cap.used, cap: cap.cap, remaining: cap.remaining },
    });
  }

  // Sanitise assignment: restricted sales import into themselves only;
  // assignee ids outside the org are stripped (never cross-org assign).
  const restricted = isRestrictedSalesRole(actor.role);
  let orgUserIds: Set<number> | null = null;
  let strippedAssignees = 0;
  const sanitizedRows = [];
  for (const raw of rows) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : raw;
    if (row && typeof row === 'object') {
      delete row.organizationId;
      delete row.organization_id;
      if (restricted) {
        row.assignedUserId = actor.userId;
        row.owner = actor.email;
      } else if (row.assignedUserId != null && row.assignedUserId !== '') {
        if (!orgUserIds) {
          orgUserIds = new Set((await listDbTeamUsers(organizationId)).map((u) => u.id));
        }
        if (!orgUserIds.has(Number(row.assignedUserId))) {
          delete row.assignedUserId;
          strippedAssignees += 1;
        }
      }
    }
    sanitizedRows.push(row);
  }

  const options = {
    allowPossible: Boolean(input?.allowPossible ?? input?.meta?.allowPossible),
    allowPossibleRowIndices: Array.isArray(input?.allowPossibleRowIndices)
      ? input.allowPossibleRowIndices.map((n: any) => Number(n)).filter(Number.isFinite)
      : [],
    verifyContacts: Boolean(input?.verifyContacts),
    enrich: Boolean(input?.enrich),
    ...(strippedAssignees ? { strippedForeignAssignees: strippedAssignees } : {}),
  };

  const run = await insertLeadImportRun({
    id: null,
    organizationId,
    status: 'queued',
    fileName,
    totalRows: sanitizedRows.length,
    processedRows: 0,
    insertedCount: 0,
    skippedCount: 0,
    mergedCount: 0,
    duplicateCount: 0,
    possibleDuplicateCount: 0,
    failedCount: 0,
    nextRowIndex: 0,
    rows: sanitizedRows,
    rowResults: [],
    options,
    jobId: null,
    idempotencyKey,
    error: null,
    createdByUserId: actor.userId,
    actorEmail: actor.email,
    actorRole: actor.role,
    startedAt: null,
    completedAt: null,
    createdAt: null,
    updatedAt: null,
  });
  if (!run) {
    // Idempotent retry of the same enqueue: return the existing run.
    const existing = (await listLeadImportRuns(organizationId)).find(
      (r) => r.idempotencyKey === idempotencyKey
    );
    if (existing) return { run: publicRun(existing), duplicate: true };
    throw new LeadManagementError('LEAD_IMPORT_CONFLICT', 409, 'Import run already exists');
  }

  try {
    const { job } = await getJobStore().enqueue({
      organizationId,
      jobType: 'lead_import',
      idempotencyKey: `lead-import:${run.id}`,
      payload: { importRunId: run.id },
      campaignId: `lead-import-${run.id}`,
      createdByUserId: actor.userId,
    });
    const updated = await updateLeadImportRun(organizationId, run.id!, { jobId: job.id });
    await audit(organizationId, actor, ctx, 'lead.import_enqueued', String(run.id), {
      fileName, totalRows: run.totalRows, jobId: job.id, options,
    });
    return { run: publicRun(updated ?? { ...run, jobId: job.id }), duplicate: false };
  } catch (err: any) {
    const message = `Import queue unavailable: ${String(err?.message || err).slice(0, 300)}`;
    await updateLeadImportRun(organizationId, run.id!, {
      status: 'failed', error: message, completedAt: new Date(),
    }).catch(() => null);
    await audit(organizationId, actor, ctx, 'lead.import_enqueue_failed', String(run.id),
      { error: message }, 'failed');
    throw new LeadManagementError('LEAD_IMPORT_QUEUE_UNAVAILABLE', 503, message, {
      importRunId: run.id,
    });
  }
}

export async function listLeadImports(organizationId: number, limit = 50) {
  try {
    const runs = await listLeadImportRuns(organizationId);
    return {
      runs: runs.slice(-Math.min(Math.max(limit, 1), 200)).reverse().map((r) => publicRun(r)),
      maxRowsPerRun: MAX_ASYNC_IMPORT_ROWS,
      storeAvailable: true,
    };
  } catch (err: any) {
    if (err?.code === 'LEAD_MANAGEMENT_STORE_UNAVAILABLE') {
      return { runs: [], maxRowsPerRun: MAX_ASYNC_IMPORT_ROWS, storeAvailable: false };
    }
    throw err;
  }
}

export async function getLeadImport(
  organizationId: number,
  runId: number,
  opts: { errorsOnly?: boolean; limit?: number; offset?: number } = {}
) {
  const run = await getLeadImportRun(organizationId, runId);
  if (!run) throw notFound();
  let results = run.rowResults ?? [];
  if (opts.errorsOnly) {
    results = results.filter((r: any) => r.status === 'error' || r.status === 'possible_duplicate');
  }
  const offset = Math.max(opts.offset ?? 0, 0);
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 5000);
  return {
    run: publicRun(run),
    rowResults: results.slice(offset, offset + limit),
    rowResultsTotal: results.length,
  };
}

export async function cancelLeadImport(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  runId: number
) {
  const run = await getLeadImportRun(organizationId, runId);
  if (!run) throw notFound();
  if (!['queued', 'running'].includes(run.status)) {
    throw new LeadManagementError(
      'LEAD_IMPORT_NOT_CANCELLABLE', 409,
      `Import run is ${run.status} and cannot be cancelled`
    );
  }
  if (run.jobId != null) {
    await getJobStore().cancelJob(organizationId, run.jobId).catch(() => false);
  }
  const updated = await updateLeadImportRun(organizationId, runId, {
    status: 'cancelled',
    completedAt: new Date(),
    // A running processor observes the cancel between chunks and clears
    // staged rows itself; a queued run can clear them now.
    ...(run.status === 'queued' ? { rows: [] } : {}),
  });
  await audit(organizationId, actor, ctx, 'lead.import_cancelled', String(runId), {
    processedRows: run.processedRows, totalRows: run.totalRows,
  });
  return { run: publicRun(updated ?? run) };
}

export async function retryLeadImport(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  runId: number
) {
  const run = await getLeadImportRun(organizationId, runId);
  if (!run) throw notFound();
  if (!['failed', 'blocked'].includes(run.status)) {
    throw new LeadManagementError(
      'LEAD_IMPORT_NOT_RETRYABLE', 409,
      `Import run is ${run.status}; only failed/blocked runs can be retried`
    );
  }
  if (!Array.isArray(run.rows) || run.rows.length === 0) {
    throw new LeadManagementError(
      'LEAD_IMPORT_ROWS_GONE', 409,
      'Staged rows are no longer available; re-upload the file'
    );
  }
  const { job } = await getJobStore().enqueue({
    organizationId,
    jobType: 'lead_import',
    idempotencyKey: `lead-import:${run.id}:retry:${crypto.randomUUID()}`,
    payload: { importRunId: run.id },
    campaignId: `lead-import-${run.id}`,
    createdByUserId: actor.userId,
  });
  const updated = await updateLeadImportRun(organizationId, runId, {
    status: 'queued', error: null, completedAt: null, jobId: job.id,
  });
  await audit(organizationId, actor, ctx, 'lead.import_retried', String(runId), {
    jobId: job.id, resumeFromRow: run.nextRowIndex,
  });
  return { run: publicRun(updated ?? run) };
}

/**
 * Process one import run to completion (or cancel/block). Throws on
 * unexpected failure so the job queue retries with backoff; progress
 * already persisted per chunk makes the retry resume, and deterministic
 * per-row lead ids make re-processing a chunk dedup-safe.
 */
export async function processLeadImportRun(
  organizationId: number,
  runId: number
): Promise<Record<string, unknown>> {
  let run = await getLeadImportRun(organizationId, runId);
  if (!run) throw new Error(`Lead import run ${runId} not found for org ${organizationId}`);
  if (['completed', 'completed_with_errors', 'cancelled'].includes(run.status)) {
    return { importRunId: runId, status: run.status, alreadyTerminal: true };
  }
  const actor: LeadManagementActor = {
    userId: run.createdByUserId ?? 0,
    email: run.actorEmail ?? '',
    role: run.actorRole ?? '',
  };
  const options: any = run.options ?? {};
  const allowPossibleSet = new Set<number>(
    Array.isArray(options.allowPossibleRowIndices) ? options.allowPossibleRowIndices : []
  );

  run = (await updateLeadImportRun(organizationId, runId, {
    status: 'running',
    startedAt: run.startedAt ?? new Date(),
    error: null,
  })) ?? run;

  const rows: any[] = Array.isArray(run.rows) ? run.rows : [];
  let {
    insertedCount, skippedCount, mergedCount, duplicateCount,
    possibleDuplicateCount, failedCount,
  } = run;
  const rowResults: any[] = [...(run.rowResults ?? [])];
  let cursor = run.nextRowIndex;

  while (cursor < rows.length) {
    // Honour cancellation between chunks.
    const fresh = await getLeadImportRun(organizationId, runId);
    if (fresh?.status === 'cancelled') {
      await updateLeadImportRun(organizationId, runId, { rows: [] });
      await audit(organizationId, actor, {}, 'lead.import_cancelled', String(runId), {
        processedRows: cursor, totalRows: rows.length, observedBy: 'processor',
      });
      return { importRunId: runId, status: 'cancelled', processedRows: cursor };
    }

    const chunkStart = cursor;
    const chunk = rows.slice(chunkStart, chunkStart + IMPORT_CHUNK_SIZE);
    // Snapshot so a cap-blocked chunk does not persist its validation
    // errors twice when the run is retried from the same cursor.
    const rowResultsBeforeChunk = rowResults.length;
    const failedBeforeChunk = failedCount;
    const valid: Array<{ rowIndex: number; row: any }> = [];
    for (let i = 0; i < chunk.length; i++) {
      const rowIndex = chunkStart + i;
      const errors = validateImportRow(chunk[i]);
      if (errors.length > 0) {
        failedCount += 1;
        rowResults.push({
          rowIndex, status: 'error',
          businessName: importRowBusinessName(chunk[i]) || null, errors,
        });
      } else {
        // Deterministic lead id (when the row has none) so per-row
        // outcomes map back exactly and chunk replays dedup by lead_id.
        const row = { ...chunk[i] };
        if (!row.lead_id && !row.leadId) row.lead_id = `IMP-${runId}-${rowIndex}`;
        valid.push({ rowIndex, row });
      }
    }

    if (valid.length > 0) {
      const cap = await checkUsageCap({
        organizationId,
        metric: USAGE_METRICS.CONTACT_CREATED,
        units: valid.length,
        actor: { userId: actor.userId, actorEmail: actor.email, actorRole: actor.role },
      });
      if (!cap.allowed) {
        rowResults.length = rowResultsBeforeChunk;
        failedCount = failedBeforeChunk;
        const updated = await updateLeadImportRun(organizationId, runId, {
          status: 'blocked',
          error: cap.reason,
          processedRows: chunkStart,
          nextRowIndex: chunkStart,
          insertedCount, skippedCount, mergedCount, duplicateCount,
          possibleDuplicateCount, failedCount, rowResults,
          completedAt: new Date(),
        });
        await audit(organizationId, actor, {}, 'lead.import_blocked', String(runId), {
          code: cap.code, processedRows: chunkStart, totalRows: rows.length,
        }, 'denied');
        return {
          importRunId: runId, status: 'blocked', code: cap.code,
          processedRows: updated?.processedRows ?? chunkStart,
        };
      }

      const localAllow = valid
        .map((v, localIdx) => (allowPossibleSet.has(v.rowIndex) ? localIdx : -1))
        .filter((n) => n >= 0);
      const result: any = await batchImportDbLeads(
        valid.map((v) => v.row),
        {
          fileName: run.fileName,
          importedBy: actor.email || undefined,
          allowPossible: Boolean(options.allowPossible),
          allowPossibleRowIndices: localAllow.length ? localAllow : undefined,
          organizationId,
        }
      );

      const byLeadId = new Map<string, any>();
      for (const lead of result.leads ?? []) byLeadId.set(String(lead.leadId), lead);
      const mergedByLocal = new Map<number, any>(
        (result.mergedLeads ?? []).map((m: any) => [m.rowIndex, m])
      );
      const skippedByLocal = new Map<number, any>(
        (result.skippedDuplicates ?? []).map((m: any) => [m.rowIndex, m])
      );
      const skippedOptOutByLocal = new Map<number, any>(
        (result.skippedOptOuts ?? []).map((m: any) => [m.rowIndex, m])
      );
      const possibleByLocal = new Map<number, any>(
        (result.possibleDuplicates ?? []).map((m: any) => [m.rowIndex, m])
      );
      const failedByLeadId = new Map<string, any>(
        (result.failures ?? []).map((f: any) => [String(f.lead_id), f])
      );

      const insertedLeadIds: number[] = [];
      for (let localIdx = 0; localIdx < valid.length; localIdx++) {
        const { rowIndex, row } = valid[localIdx];
        const leadIdKey = String(row.lead_id || row.leadId);
        const businessName = importRowBusinessName(row);
        if (byLeadId.has(leadIdKey)) {
          const lead = byLeadId.get(leadIdKey);
          insertedLeadIds.push(Number(lead.id));
          const entry: any = {
            rowIndex, status: 'inserted', businessName, leadId: Number(lead.id),
          };
          if (options.verifyContacts || options.enrich) {
            try {
              if (options.verifyContacts) {
                const v = await runLeadVerification(
                  organizationId, actor, {}, Number(lead.id), { skipAudit: true }
                );
                entry.verification = Object.fromEntries(
                  v.verifications.map((x: any) => [x.channel, x.status])
                );
              }
              if (options.enrich) {
                const e = await runLeadEnrichment(
                  organizationId, actor, {}, Number(lead.id), { skipAudit: true }
                );
                entry.enrichment = e.enrichment?.status ?? 'unavailable';
              }
            } catch (err: any) {
              entry.verificationError = String(err?.message || err).slice(0, 200);
            }
          }
          rowResults.push(entry);
        } else if (mergedByLocal.has(localIdx)) {
          const m = mergedByLocal.get(localIdx);
          rowResults.push({
            rowIndex, status: 'merged', businessName,
            existingLeadId: m.serialNo ?? null, reason: m.reason ?? null,
            mergedFields: m.mergedFields ?? [],
          });
        } else if (possibleByLocal.has(localIdx)) {
          const m = possibleByLocal.get(localIdx);
          rowResults.push({
            rowIndex, status: 'possible_duplicate', businessName,
            existingLeadId: m.serialNo ?? null, reason: m.reason ?? null,
            matchedFields: m.matchedFields ?? [],
          });
        } else if (skippedOptOutByLocal.has(localIdx)) {
          const m = skippedOptOutByLocal.get(localIdx);
          rowResults.push({
            rowIndex, status: 'skipped_opt_out', businessName,
            reason: m.reason ?? 'Phone number is suppressed in sms_opt_outs',
          });
        } else if (skippedByLocal.has(localIdx)) {
          const m = skippedByLocal.get(localIdx);
          rowResults.push({
            rowIndex, status: 'skipped_duplicate', businessName,
            existingLeadId: m.serialNo ?? null, reason: m.reason ?? null,
            matchedFields: m.matchedFields ?? [],
          });
        } else if (failedByLeadId.has(leadIdKey)) {
          rowResults.push({
            rowIndex, status: 'error', businessName,
            errors: [String(failedByLeadId.get(leadIdKey).error || 'Insert failed')],
          });
        } else {
          rowResults.push({
            rowIndex, status: 'error', businessName,
            errors: ['Row was not imported and no reason was returned by the importer'],
          });
        }
      }

      insertedCount += result.insertedCount ?? 0;
      skippedCount += result.skippedCount ?? 0;
      mergedCount += result.mergedCount ?? 0;
      duplicateCount += result.duplicatesCount ?? 0;
      possibleDuplicateCount += result.possibleDuplicatesCount ?? 0;
      failedCount += result.failedCount ?? 0;

      if (insertedLeadIds.length > 0) {
        await meterContactsCreated({
          organizationId,
          leadIds: insertedLeadIds,
          actor: { userId: actor.userId, actorEmail: actor.email, actorRole: actor.role },
        });
      }
    }

    cursor = chunkStart + chunk.length;
    rowResults.sort((a, b) => a.rowIndex - b.rowIndex);
    await updateLeadImportRun(organizationId, runId, {
      processedRows: cursor,
      nextRowIndex: cursor,
      insertedCount, skippedCount, mergedCount, duplicateCount,
      possibleDuplicateCount, failedCount, rowResults,
    });
  }

  const freshFinal = await getLeadImportRun(organizationId, runId);
  if (freshFinal?.status === 'cancelled') {
    await updateLeadImportRun(organizationId, runId, { rows: [] });
    return { importRunId: runId, status: 'cancelled', processedRows: cursor };
  }
  const finalStatus = failedCount > 0 ? 'completed_with_errors' : 'completed';
  await updateLeadImportRun(organizationId, runId, {
    status: finalStatus,
    processedRows: rows.length,
    nextRowIndex: rows.length,
    insertedCount, skippedCount, mergedCount, duplicateCount,
    possibleDuplicateCount, failedCount, rowResults,
    rows: [],
    completedAt: new Date(),
  });
  await audit(organizationId, actor, {}, 'lead.import_completed', String(runId), {
    status: finalStatus, totalRows: rows.length, insertedCount,
    skippedCount, mergedCount, possibleDuplicateCount, failedCount,
  });
  return {
    importRunId: runId, status: finalStatus, totalRows: rows.length,
    insertedCount, skippedCount, mergedCount, possibleDuplicateCount, failedCount,
  };
}

/** Durable-queue handler for job_type 'lead_import' (cron drain). */
export async function leadImportJobHandler(job: OutboundJob) {
  const runId = Number((job.payload as any)?.importRunId);
  if (!Number.isFinite(runId)) {
    const err: any = new Error('lead_import job payload is missing importRunId');
    err.terminal = true;
    throw err;
  }
  try {
    const result = await processLeadImportRun(job.organizationId, runId);
    return { result };
  } catch (err: any) {
    // Keep the run state honest across queue retries: queued while a
    // retry remains, failed (rows retained for manual retry) at the end.
    const exhausted = job.attempts >= job.maxAttempts;
    await updateLeadImportRun(job.organizationId, runId, {
      status: exhausted ? 'failed' : 'queued',
      error: String(err?.message || err).slice(0, 500),
      ...(exhausted ? { completedAt: new Date() } : {}),
    }).catch(() => null);
    throw err;
  }
}
