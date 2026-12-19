/**
 * Duplicate candidate detection + manual merge (Sprint 4 batch B,
 * MCA-034).
 *
 * Candidates are scored with the existing dedup evaluator (exact
 * phone/email/website/place-id/name+city etc.) over the org's leads and
 * are for review only: `autoMerge` is always false and a merge happens
 * only when a manager explicitly confirms a pair (confirm: true) with
 * field-survivorship choices. Cross-org pairs are impossible: both
 * leads must belong to the actor's organisation (otherwise 404, the
 * same answer as a missing lead).
 *
 * A merge reuses mergeDbDuplicatePair for the standard child tables
 * (messages, activities, notes, calls, tasks, audits, clients, …) and
 * its reversible dedup backup, then moves the Sprint 4 batch A/B state
 * the older path does not know about: tag assignments, custom field
 * values, pipeline assignment, contact verifications and enrichments.
 * Survivorship defaults are non-destructive (survivor value wins, gaps
 * fill from the merged lead); doNotContact is forced on if either lead
 * had it — an opt-out is never merged away. The merge record snapshot
 * plus the dedup backup make the whole merge undoable; undo restores
 * both leads and every moved row. If a step fails after the pair merge,
 * the record is 'failed_partial' and undo remains available.
 */
import {
  dismissDbPossibleDuplicatePair,
  generateDbDuplicateReport,
  getDbLeadById,
  getDbLeads,
  listDbTeamUsers,
  mergeDbDuplicatePair,
  restoreDbDuplicateCleanup,
  updateDbLead,
} from '../db/repository.js';
import { canUserAccessLead } from '../db/repositoryShared.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import {
  deleteLeadContactVerification,
  deleteLeadCustomFieldValue,
  deleteLeadEnrichment,
  deleteLeadPipelineAssignment,
  deleteLeadTagAssignment,
  getLeadMergeRecord,
  getLeadPipelineAssignment,
  insertLeadMergeRecord,
  insertLeadTagAssignment,
  listCustomFieldDefinitions,
  listLeadContactVerificationsForLead,
  listLeadCustomFieldValuesForLead,
  listLeadEnrichmentsForLead,
  listLeadMergeRecords,
  listLeadTagAssignments,
  listLeadTags,
  updateLeadMergeRecord,
  upsertLeadContactVerification,
  upsertLeadEnrichment,
  upsertLeadCustomFieldValue,
  upsertLeadPipelineAssignment,
  type LeadMergeRecord,
} from '../db/leadManagementRepository.js';
import {
  evaluateLeadDuplicatePair,
  scoreLeadCompleteness,
} from '../utils/leadDeduplication.js';
import { recordAudit } from './auditLog.js';
import {
  LeadManagementError,
  type LeadManagementActor,
  type LeadManagementCtx,
} from './leadManagementService.js';

const bad = (msg: string, code = 'DUPLICATE_MERGE_BAD_REQUEST') =>
  new LeadManagementError(code, 400, msg);
const notFound = (what = 'Lead') =>
  new LeadManagementError('NOT_FOUND', 404, `${what} not found in this organisation`);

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
    resourceType: 'lead_merge',
    resourceId,
    ...(outcome ? { outcome } : {}),
    ...(newData !== undefined ? { newData } : {}),
  });
}

async function requireOrgLead(
  organizationId: number,
  actor: LeadManagementActor,
  leadId: unknown
): Promise<any> {
  const id = Number(leadId);
  if (!Number.isInteger(id) || id <= 0) throw bad('A numeric lead id is required');
  const row = await getDbLeadById(id);
  if (
    !row ||
    row.deletedAt ||
    Number(row.organizationId ?? 1) !== organizationId ||
    !canUserAccessLead(
      { id: actor.userId, role: actor.role, organizationId },
      { assignedUserId: row.assignedUserId, organizationId: row.organizationId, deletedAt: row.deletedAt }
    )
  ) {
    throw notFound();
  }
  return row;
}

function leadSummary(lead: any) {
  return {
    id: Number(lead.id),
    leadId: lead.leadId ?? null,
    businessName: lead.businessName ?? null,
    contactName: lead.contactName ?? null,
    phone: lead.phone ?? lead.phoneE164 ?? null,
    email: lead.email ?? null,
    website: lead.website ?? null,
    city: lead.city ?? null,
    state: lead.stateRegion ?? lead.state ?? null,
    pipelineStage: lead.leadStatus ?? null,
    assignedTo: lead.assignedTo ?? null,
    assignedUserId: lead.assignedUserId ?? null,
    leadScore: lead.leadScore ?? null,
    doNotContact: Boolean(lead.doNotContact),
    createdAt: lead.createdAt ? new Date(lead.createdAt).toISOString() : null,
  };
}

// ---------------------------------------------------------------------------
// Candidates (scored, review only — never auto-merged)
// ---------------------------------------------------------------------------

export async function listDuplicateCandidates(
  organizationId: number,
  actor: LeadManagementActor,
  opts: { limit?: number } = {}
) {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const report: any = await generateDbDuplicateReport(organizationId);

  // Visibility filter: a candidate pair is shown only when the actor can
  // access both leads (managers/directors see the whole org).
  const visibleIds = new Set<number>();
  let offset = 0;
  for (;;) {
    const rows = await getDbLeads({ organizationId, limit: 5000, offset });
    for (const row of rows) {
      if (
        canUserAccessLead(
          { id: actor.userId, role: actor.role, organizationId },
          { assignedUserId: row.assignedUserId, organizationId: row.organizationId, deletedAt: row.deletedAt }
        )
      ) {
        visibleIds.add(Number(row.id));
      }
    }
    offset += rows.length;
    if (rows.length < 5000 || offset >= 100_000) break;
  }
  const visible = (snap: any) => visibleIds.has(Number(snap?.id));

  const pairs: any[] = [];
  for (const group of report.confirmedDuplicateGroups ?? []) {
    if (!visible(group.primaryLead)) continue;
    for (const dup of group.duplicateLeads ?? []) {
      if (!visible(dup)) continue;
      const evaluation = evaluateLeadDuplicatePair(dup.rawRecord ?? dup, group.primaryLead.rawRecord ?? group.primaryLead);
      pairs.push({
        pairKey: `${Math.min(Number(group.primaryLead.id), Number(dup.id))}:${Math.max(Number(group.primaryLead.id), Number(dup.id))}`,
        classification: 'confirmed',
        score: evaluation.classification === 'confirmed' ? evaluation.confidence : 90,
        reasons: [dup.matchReason || evaluation.reason || 'Confirmed duplicate record'],
        matchedFields: dup.matchedFields ?? evaluation.matchedFields ?? [],
        leadA: leadSummary(group.primaryLead.rawRecord ?? group.primaryLead),
        leadB: leadSummary(dup.rawRecord ?? dup),
        suggestedSurvivorId: Number(group.primaryLead.id),
        autoMerge: false,
      });
    }
  }
  for (const pair of report.possibleDuplicatesForReview ?? []) {
    if (!visible(pair.leadA) || !visible(pair.leadB)) continue;
    const a = pair.leadA.rawRecord ?? pair.leadA;
    const b = pair.leadB.rawRecord ?? pair.leadB;
    pairs.push({
      pairKey: pair.pairKey,
      classification: 'possible',
      score: pair.confidence,
      reasons: [pair.reason],
      matchedFields: pair.matchedFields ?? [],
      conflictKind: pair.conflictKind ?? null,
      leadA: leadSummary(a),
      leadB: leadSummary(b),
      suggestedSurvivorId:
        scoreLeadCompleteness(a) >= scoreLeadCompleteness(b) ? Number(a.id) : Number(b.id),
      autoMerge: false,
    });
  }
  pairs.sort((x, y) => y.score - x.score);
  return {
    candidates: pairs.slice(0, limit),
    totalCandidates: pairs.length,
    totalLeadsScanned: report.totalLeadsScanned,
    confirmedGroupCount: report.confirmedDuplicateGroupCount,
    possibleCount: report.possibleDuplicatesCount,
    autoMerge: false,
    note:
      'Candidates are scored for manual review only. Nothing is merged ' +
      'automatically; a manager must confirm each pair with survivorship choices. ' +
      'Dismissed pairs stay hidden.',
  };
}

export async function dismissDuplicateCandidate(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  input: any
) {
  const leadA = await requireOrgLead(organizationId, actor, input?.leadAId);
  const leadB = await requireOrgLead(organizationId, actor, input?.leadBId);
  if (Number(leadA.id) === Number(leadB.id)) throw bad('leadAId and leadBId must differ');
  const result: any = await dismissDbPossibleDuplicatePair({
    leadAId: Number(leadA.id),
    leadBId: Number(leadB.id),
    reason: typeof input?.reason === 'string' ? input.reason.slice(0, 500) : undefined,
    dismissedBy: actor.email,
    organizationId,
  });
  if (!result?.success) {
    throw new LeadManagementError(
      'DUPLICATE_DISMISS_FAILED', result?.status ?? 400,
      result?.error || 'Could not dismiss this pair'
    );
  }
  await audit(organizationId, actor, ctx, 'lead.duplicate_dismissed', result.pairKey, {
    leadAId: Number(leadA.id), leadBId: Number(leadB.id),
  });
  return { dismissed: true, pairKey: result.pairKey };
}

// ---------------------------------------------------------------------------
// Survivorship preview
// ---------------------------------------------------------------------------

export const SURVIVORSHIP_FIELDS: Array<{ field: string; label: string }> = [
  { field: 'businessName', label: 'Business name' },
  { field: 'contactName', label: 'Contact name' },
  { field: 'phone', label: 'Phone' },
  { field: 'phoneE164', label: 'Phone (E.164)' },
  { field: 'email', label: 'Email' },
  { field: 'website', label: 'Website' },
  { field: 'yelpUrl', label: 'Yelp URL' },
  { field: 'address', label: 'Address' },
  { field: 'city', label: 'City' },
  { field: 'stateRegion', label: 'State' },
  { field: 'postalCode', label: 'Postal code' },
  { field: 'county', label: 'County' },
  { field: 'country', label: 'Country' },
  { field: 'niche', label: 'Niche' },
  { field: 'industry', label: 'Industry' },
  { field: 'serviceCategory', label: 'Service category' },
  { field: 'leadSource', label: 'Lead source' },
  { field: 'leadStatus', label: 'Pipeline stage' },
  { field: 'leadScore', label: 'Lead score' },
  { field: 'estimatedRetainer', label: 'Estimated retainer' },
  { field: 'estimatedValue', label: 'Estimated value' },
  { field: 'googleMapsUrl', label: 'Google Maps URL' },
  { field: 'googlePlaceId', label: 'Google Place ID' },
  { field: 'ccbLicenseNumber', label: 'Licence number' },
  { field: 'isHotTarget', label: 'Hot target' },
  { field: 'opportunityAngle', label: 'Opportunity angle' },
  { field: 'recommendedService', label: 'Recommended service' },
];

const meaningful = (v: unknown) =>
  v !== null && v !== undefined && v !== '' && v !== 0 && v !== false;

function defaultChoice(survivorValue: unknown, mergedValue: unknown): 'survivor' | 'merged' {
  return meaningful(survivorValue) || !meaningful(mergedValue) ? 'survivor' : 'merged';
}

async function leadSideState(organizationId: number, leadId: number) {
  const [tagAssignments, customValues, pipeline, verifications, enrichments] =
    await Promise.all([
      listLeadTagAssignments(organizationId),
      listLeadCustomFieldValuesForLead(organizationId, leadId),
      getLeadPipelineAssignment(organizationId, leadId),
      listLeadContactVerificationsForLead(organizationId, leadId),
      listLeadEnrichmentsForLead(organizationId, leadId),
    ]);
  return {
    tagIds: tagAssignments.filter((a) => a.leadId === leadId).map((a) => a.tagId),
    customValues,
    pipeline,
    verifications,
    enrichments,
  };
}

export async function previewDuplicateMerge(
  organizationId: number,
  actor: LeadManagementActor,
  input: any
) {
  const survivor = await requireOrgLead(organizationId, actor, input?.survivorId);
  const merged = await requireOrgLead(organizationId, actor, input?.mergedId);
  if (Number(survivor.id) === Number(merged.id)) {
    throw bad('survivorId and mergedId must be different leads');
  }
  const evaluation = evaluateLeadDuplicatePair(merged, survivor);
  const [survivorState, mergedState, fieldDefs, tags] = await Promise.all([
    leadSideState(organizationId, Number(survivor.id)),
    leadSideState(organizationId, Number(merged.id)),
    listCustomFieldDefinitions(organizationId),
    listLeadTags(organizationId),
  ]);
  const tagName = (id: number) => tags.find((t) => t.id === id)?.name ?? `tag ${id}`;

  const fields = SURVIVORSHIP_FIELDS.map(({ field, label }) => {
    const survivorValue = survivor[field] ?? null;
    const mergedValue = merged[field] ?? null;
    return {
      field, label, survivorValue, mergedValue,
      differs: String(survivorValue ?? '') !== String(mergedValue ?? ''),
      defaultChoice: defaultChoice(survivorValue, mergedValue),
    };
  });
  const customFields = fieldDefs
    .filter((def) => !def.archivedAt)
    .map((def) => {
      const s = survivorState.customValues.find((v) => v.fieldDefinitionId === def.id);
      const m = mergedState.customValues.find((v) => v.fieldDefinitionId === def.id);
      if (!s && !m) return null;
      return {
        choiceKey: `customField:${def.id}`,
        fieldDefinitionId: def.id,
        key: def.key,
        label: def.label,
        survivorValue: s?.value ?? null,
        mergedValue: m?.value ?? null,
        differs: JSON.stringify(s?.value ?? null) !== JSON.stringify(m?.value ?? null),
        defaultChoice: s && meaningful(s.value) ? 'survivor' : 'merged',
      };
    })
    .filter(Boolean);

  return {
    survivor: leadSummary(survivor),
    merged: leadSummary(merged),
    evaluation: {
      classification: evaluation.classification,
      score: evaluation.confidence,
      reason: evaluation.reason || null,
      matchedFields: evaluation.matchedFields,
    },
    fields,
    owner: {
      choiceKey: 'assignedOwner',
      survivorValue: survivor.assignedTo ?? null,
      mergedValue: merged.assignedTo ?? null,
      differs: String(survivor.assignedTo ?? '') !== String(merged.assignedTo ?? ''),
      defaultChoice: 'survivor' as const,
    },
    doNotContact: {
      survivorValue: Boolean(survivor.doNotContact),
      mergedValue: Boolean(merged.doNotContact),
      result: Boolean(survivor.doNotContact || merged.doNotContact),
      locked: true,
      note: 'Do-not-contact is always kept if either lead had it; it cannot be merged away.',
    },
    customFields,
    tags: {
      survivor: survivorState.tagIds.map((id) => ({ id, name: tagName(id) })),
      merged: mergedState.tagIds.map((id) => ({ id, name: tagName(id) })),
      note: 'All tags from both leads end up on the survivor.',
    },
    pipelineAssignment: {
      choiceKey: 'pipelineAssignment',
      survivor: survivorState.pipeline
        ? { pipelineId: survivorState.pipeline.pipelineId, stageId: survivorState.pipeline.stageId }
        : null,
      merged: mergedState.pipeline
        ? { pipelineId: mergedState.pipeline.pipelineId, stageId: mergedState.pipeline.stageId }
        : null,
      defaultChoice: survivorState.pipeline ? 'survivor' : 'merged',
    },
    verifications: {
      survivor: survivorState.verifications.map((v) => ({ channel: v.channel, status: v.status })),
      merged: mergedState.verifications.map((v) => ({ channel: v.channel, status: v.status })),
    },
    enrichments: {
      survivor: survivorState.enrichments.map((e) => ({ provider: e.provider, status: e.status })),
      merged: mergedState.enrichments.map((e) => ({ provider: e.provider, status: e.status })),
    },
    historyNote:
      'Messages, activities, notes, calls, tasks and other history move to the ' +
      'survivor; the merged lead is archived (not hard-deleted) and the merge can be undone.',
    autoMerge: false,
  };
}

// ---------------------------------------------------------------------------
// Merge + undo
// ---------------------------------------------------------------------------

function parseChoices(raw: any): Record<string, 'survivor' | 'merged'> {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('fieldChoices must be an object');
  const allowed = new Set([
    ...SURVIVORSHIP_FIELDS.map((f) => f.field),
    'assignedOwner', 'pipelineAssignment',
  ]);
  const out: Record<string, 'survivor' | 'merged'> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== 'survivor' && value !== 'merged') {
      throw bad(`fieldChoices.${key} must be "survivor" or "merged"`);
    }
    if (
      !allowed.has(key) &&
      !/^customField:\d+$/.test(key) &&
      !/^verification:(phone|email)$/.test(key) &&
      !/^enrichment:.+$/.test(key)
    ) {
      throw bad(`Unknown survivorship field "${key}"`);
    }
    out[key] = value;
  }
  return out;
}

const clone = (v: any) => (v == null ? v : JSON.parse(JSON.stringify(v)));

function publicMergeRecord(record: LeadMergeRecord) {
  return {
    id: record.id,
    survivorLeadId: record.survivorLeadId,
    mergedLeadId: record.mergedLeadId,
    status: record.status,
    dedupBatchId: record.dedupBatchId,
    fieldChoices: record.fieldChoices ?? {},
    movedCounts: record.movedCounts ?? {},
    note: record.note,
    error: record.error,
    createdByUserId: record.createdByUserId,
    undoneByUserId: record.undoneByUserId,
    undoneAt: record.undoneAt ? new Date(record.undoneAt).toISOString() : null,
    createdAt: record.createdAt ? new Date(record.createdAt).toISOString() : null,
  };
}

export async function listDuplicateMerges(organizationId: number, limit = 50) {
  try {
    const records = await listLeadMergeRecords(organizationId);
    return {
      merges: records.slice(-Math.min(Math.max(limit, 1), 200)).reverse().map(publicMergeRecord),
      storeAvailable: true,
    };
  } catch (err: any) {
    if (err?.code === 'LEAD_MANAGEMENT_STORE_UNAVAILABLE') {
      return { merges: [], storeAvailable: false };
    }
    throw err;
  }
}

export async function mergeDuplicateLeads(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  input: any
) {
  if (input?.confirm !== true) {
    throw bad(
      'Merging requires explicit confirmation (confirm: true) after reviewing the pair; duplicates are never auto-merged',
      'MERGE_CONFIRMATION_REQUIRED'
    );
  }
  const survivor = await requireOrgLead(organizationId, actor, input?.survivorId);
  const merged = await requireOrgLead(organizationId, actor, input?.mergedId);
  if (Number(survivor.id) === Number(merged.id)) {
    throw bad('survivorId and mergedId must be different leads');
  }
  const choices = parseChoices(input?.fieldChoices);
  const survivorId = Number(survivor.id);
  const mergedId = Number(merged.id);
  const [survivorState, mergedState] = await Promise.all([
    leadSideState(organizationId, survivorId),
    leadSideState(organizationId, mergedId),
  ]);

  const snapshot: any = {
    survivorBefore: clone(leadSummary(survivor)),
    mergedBefore: clone(leadSummary(merged)),
    survivorFieldsBefore: Object.fromEntries(
      SURVIVORSHIP_FIELDS.map(({ field }) => [field, clone(survivor[field] ?? null)])
    ),
    tags: {
      survivorTagIds: survivorState.tagIds,
      mergedTagIds: mergedState.tagIds,
      addedTagIds: [] as number[],
    },
    customValues: {
      survivor: clone(survivorState.customValues),
      merged: clone(mergedState.customValues),
      changes: [] as any[],
    },
    pipeline: {
      survivor: clone(survivorState.pipeline),
      merged: clone(mergedState.pipeline),
      action: 'none',
    },
    verifications: {
      survivor: clone(survivorState.verifications),
      merged: clone(mergedState.verifications),
      changedChannels: [] as string[],
    },
    enrichments: {
      survivor: clone(survivorState.enrichments),
      merged: clone(mergedState.enrichments),
      changedProviders: [] as string[],
    },
  };

  const record = await insertLeadMergeRecord({
    id: null,
    organizationId,
    survivorLeadId: survivorId,
    mergedLeadId: mergedId,
    status: 'merging',
    dedupBatchId: null,
    fieldChoices: choices,
    snapshot,
    movedCounts: {},
    note: typeof input?.note === 'string' ? input.note.slice(0, 500) : null,
    error: null,
    createdByUserId: actor.userId,
    undoneByUserId: null,
    undoneAt: null,
    createdAt: null,
    updatedAt: null,
  });
  if (!record?.id) throw new Error('Could not create merge record');
  const mergeId = record.id;

  const failPartial = async (err: any, dedupBatchId: string | null) => {
    const message = String(err?.message || err).slice(0, 500);
    await updateLeadMergeRecord(organizationId, mergeId, {
      status: dedupBatchId ? 'failed_partial' : 'failed',
      dedupBatchId,
      snapshot,
      error: message,
    }).catch(() => null);
    await audit(organizationId, actor, ctx, 'lead.merge_failed', String(mergeId), {
      survivorId, mergedId, dedupBatchId, error: message,
    }, 'failed');
    throw new LeadManagementError(
      'DUPLICATE_MERGE_FAILED', 500,
      dedupBatchId
        ? `Merge partially applied and recorded as merge ${mergeId}; undo it to restore both leads. Cause: ${message}`
        : `Merge failed before any change: ${message}`,
      { mergeId, dedupBatchId }
    );
  };

  // 1. Standard child tables + archive merged + non-destructive fill.
  let pairResult: any;
  try {
    pairResult = await mergeDbDuplicatePair({
      primaryId: survivorId,
      duplicateId: mergedId,
      executedBy: actor.email,
      organizationId,
    });
  } catch (err: any) {
    return failPartial(err, null);
  }
  if (!pairResult?.success) {
    return failPartial(
      new Error(pairResult?.error || 'Pair merge was refused'),
      null
    );
  }
  const dedupBatchId: string = pairResult.batchId;

  try {
    // 2. Survivorship choices on core fields.
    const updates: Record<string, unknown> = {};
    for (const { field } of SURVIVORSHIP_FIELDS) {
      const choice = choices[field] ?? defaultChoice(survivor[field], merged[field]);
      const value = choice === 'merged' ? merged[field] : survivor[field];
      if (String(value ?? '') !== String(survivor[field] ?? '')) {
        updates[field] = value ?? null;
      }
    }
    // Never blank out required identity/stage fields via survivorship.
    if ('businessName' in updates && !String(updates.businessName ?? '').trim()) delete updates.businessName;
    if ('leadStatus' in updates && !String(updates.leadStatus ?? '').trim()) delete updates.leadStatus;
    if ((choices.assignedOwner ?? 'survivor') === 'merged') {
      if (merged.assignedUserId != null) {
        const owner = (await listDbTeamUsers(organizationId)).find(
          (u) => u.id === Number(merged.assignedUserId)
        );
        if (owner) {
          updates.assigned_user = {
            id: owner.id,
            firstName: owner.firstName || owner.displayName,
            role: owner.role,
          };
        }
      } else {
        updates.assigned_user = { id: null, firstName: 'Sophia', role: 'AI_SALES_REP' };
      }
    }
    if (Object.keys(updates).length > 0) {
      await updateDbLead(survivorId, updates, { allowPossibleDuplicate: true });
    }

    // 3. Tags: union onto survivor; merged assignments removed (undoable).
    for (const tagId of mergedState.tagIds) {
      if (!survivorState.tagIds.includes(tagId)) {
        const inserted = await insertLeadTagAssignment({
          id: null, organizationId, leadId: survivorId, tagId,
          assignedByUserId: actor.userId, createdAt: null,
        });
        if (inserted) snapshot.tags.addedTagIds.push(tagId);
      }
      await deleteLeadTagAssignment(organizationId, mergedId, tagId);
    }

    // 4. Custom values: fill gaps; explicit choice wins on conflict.
    for (const mergedValue of mergedState.customValues) {
      const survivorValue = survivorState.customValues.find(
        (v) => v.fieldDefinitionId === mergedValue.fieldDefinitionId
      );
      const choice =
        choices[`customField:${mergedValue.fieldDefinitionId}`] ??
        (survivorValue && meaningful(survivorValue.value) ? 'survivor' : 'merged');
      if (choice === 'merged') {
        await upsertLeadCustomFieldValue({
          id: null, organizationId, leadId: survivorId,
          fieldDefinitionId: mergedValue.fieldDefinitionId,
          value: clone(mergedValue.value),
          updatedByUserId: actor.userId, createdAt: null, updatedAt: null,
        });
        snapshot.customValues.changes.push({
          fieldDefinitionId: mergedValue.fieldDefinitionId,
          before: survivorValue ? clone(survivorValue.value) : null,
          hadBefore: Boolean(survivorValue),
        });
      }
      await deleteLeadCustomFieldValue(
        organizationId, mergedId, mergedValue.fieldDefinitionId
      );
    }

    // 5. Pipeline assignment.
    if (mergedState.pipeline) {
      const choice =
        choices.pipelineAssignment ??
        (survivorState.pipeline ? 'survivor' : 'merged');
      if (choice === 'merged') {
        await upsertLeadPipelineAssignment({
          ...clone(mergedState.pipeline),
          id: null,
          organizationId,
          leadId: survivorId,
          enteredStageAt: new Date(mergedState.pipeline.enteredStageAt),
          slaDueAt: mergedState.pipeline.slaDueAt
            ? new Date(mergedState.pipeline.slaDueAt) : null,
          slaBreachedAt: mergedState.pipeline.slaBreachedAt
            ? new Date(mergedState.pipeline.slaBreachedAt) : null,
          escalatedAt: mergedState.pipeline.escalatedAt
            ? new Date(mergedState.pipeline.escalatedAt) : null,
          createdAt: null,
          updatedAt: null,
        });
        snapshot.pipeline.action = 'moved_to_survivor';
      } else {
        snapshot.pipeline.action = 'kept_survivor';
      }
      await deleteLeadPipelineAssignment(organizationId, mergedId);
    }

    // 6. Verifications + enrichments.
    for (const mergedVerification of mergedState.verifications) {
      const survivorVerification = survivorState.verifications.find(
        (v) => v.channel === mergedVerification.channel
      );
      const choice =
        choices[`verification:${mergedVerification.channel}`] ??
        (survivorVerification ? 'survivor' : 'merged');
      if (choice === 'merged') {
        await upsertLeadContactVerification({
          ...clone(mergedVerification),
          id: null, organizationId, leadId: survivorId,
          checkedAt: mergedVerification.checkedAt
            ? new Date(mergedVerification.checkedAt) : null,
          createdAt: null, updatedAt: null,
        });
        snapshot.verifications.changedChannels.push(mergedVerification.channel);
      }
      await deleteLeadContactVerification(
        organizationId, mergedId, mergedVerification.channel
      );
    }
    for (const mergedEnrichment of mergedState.enrichments) {
      const survivorEnrichment = survivorState.enrichments.find(
        (e) => e.provider === mergedEnrichment.provider
      );
      const choice =
        choices[`enrichment:${mergedEnrichment.provider}`] ??
        (survivorEnrichment ? 'survivor' : 'merged');
      if (choice === 'merged') {
        await upsertLeadEnrichment({
          ...clone(mergedEnrichment),
          id: null, organizationId, leadId: survivorId,
          checkedAt: mergedEnrichment.checkedAt
            ? new Date(mergedEnrichment.checkedAt) : null,
          createdAt: null, updatedAt: null,
        });
        snapshot.enrichments.changedProviders.push(mergedEnrichment.provider);
      }
      await deleteLeadEnrichment(organizationId, mergedId, mergedEnrichment.provider);
    }
  } catch (err: any) {
    return failPartial(err, dedupBatchId);
  }

  const movedCounts = {
    tagsAddedToSurvivor: snapshot.tags.addedTagIds.length,
    customValuesChanged: snapshot.customValues.changes.length,
    pipelineAssignment: snapshot.pipeline.action,
    verificationsChanged: snapshot.verifications.changedChannels.length,
    enrichmentsChanged: snapshot.enrichments.changedProviders.length,
    history: `messages/activities/notes/calls/tasks moved via dedup backup ${dedupBatchId}`,
  };
  const completed = await updateLeadMergeRecord(organizationId, mergeId, {
    status: 'completed',
    dedupBatchId,
    snapshot,
    movedCounts,
    error: null,
  });
  const survivorAfter = await getDbLeadById(survivorId);
  await audit(organizationId, actor, ctx, 'lead.merged', String(mergeId), {
    survivorId, mergedId, dedupBatchId, fieldChoices: choices, movedCounts,
  });
  return {
    merge: publicMergeRecord(completed ?? { ...record, status: 'completed', dedupBatchId, movedCounts }),
    survivor: survivorAfter ? leadSummary(survivorAfter) : leadSummary(survivor),
    mergedLeadId: mergedId,
    undoAvailable: true,
  };
}

export async function undoDuplicateMerge(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  mergeId: number,
  input: any
) {
  if (input?.confirm !== true) {
    throw bad('Undoing a merge requires explicit confirmation (confirm: true)',
      'MERGE_CONFIRMATION_REQUIRED');
  }
  const record = await getLeadMergeRecord(organizationId, mergeId);
  if (!record) throw notFound('Merge record');
  if (!['completed', 'failed_partial'].includes(record.status)) {
    throw new LeadManagementError(
      'MERGE_NOT_UNDOABLE', 409,
      `Merge is ${record.status} and cannot be undone`
    );
  }
  const snapshot: any = record.snapshot ?? {};
  const survivorId = record.survivorLeadId;
  const mergedId = record.mergedLeadId;

  // 1. Restore survivor core fields while the merged lead is still
  //    archived (no duplicate conflict with it), then the dedup backup
  //    un-archives the merged lead and moves standard history back.
  const fieldsBefore: Record<string, unknown> = snapshot.survivorFieldsBefore ?? {};
  if (Object.keys(fieldsBefore).length > 0) {
    await updateDbLead(survivorId, { ...fieldsBefore }, { allowPossibleDuplicate: true });
  }
  const ownerBefore = snapshot.survivorBefore?.assignedUserId;
  if (ownerBefore != null) {
    const owner = (await listDbTeamUsers(organizationId)).find(
      (u) => u.id === Number(ownerBefore)
    );
    if (owner) {
      await updateDbLead(survivorId, {
        assigned_user: {
          id: owner.id,
          firstName: owner.firstName || owner.displayName,
          role: owner.role,
        },
      });
    }
  } else if (snapshot.survivorBefore) {
    await updateDbLead(survivorId, {
      assigned_user: { id: null, firstName: 'Sophia', role: 'AI_SALES_REP' },
    });
  }

  if (record.dedupBatchId) {
    const restored: any = await restoreDbDuplicateCleanup(record.dedupBatchId, organizationId);
    if (!restored?.success) {
      throw new LeadManagementError(
        'MERGE_UNDO_FAILED', restored?.status ?? 409,
        restored?.error || 'Could not restore the dedup backup for this merge',
        { mergeId }
      );
    }
  }

  // 2. Reverse Sprint 4 state moves from the snapshot.
  for (const tagId of snapshot.tags?.addedTagIds ?? []) {
    await deleteLeadTagAssignment(organizationId, survivorId, tagId);
  }
  for (const tagId of snapshot.tags?.mergedTagIds ?? []) {
    await insertLeadTagAssignment({
      id: null, organizationId, leadId: mergedId, tagId,
      assignedByUserId: actor.userId, createdAt: null,
    });
  }
  for (const change of snapshot.customValues?.changes ?? []) {
    if (change.hadBefore) {
      await upsertLeadCustomFieldValue({
        id: null, organizationId, leadId: survivorId,
        fieldDefinitionId: change.fieldDefinitionId,
        value: clone(change.before),
        updatedByUserId: actor.userId, createdAt: null, updatedAt: null,
      });
    } else {
      await deleteLeadCustomFieldValue(organizationId, survivorId, change.fieldDefinitionId);
    }
  }
  for (const mergedValue of snapshot.customValues?.merged ?? []) {
    await upsertLeadCustomFieldValue({
      id: null, organizationId, leadId: mergedId,
      fieldDefinitionId: mergedValue.fieldDefinitionId,
      value: clone(mergedValue.value),
      updatedByUserId: mergedValue.updatedByUserId ?? actor.userId,
      createdAt: null, updatedAt: null,
    });
  }
  if (snapshot.pipeline?.action === 'moved_to_survivor') {
    if (snapshot.pipeline.survivor) {
      const before = snapshot.pipeline.survivor;
      await upsertLeadPipelineAssignment({
        ...clone(before), id: null, organizationId, leadId: survivorId,
        enteredStageAt: new Date(before.enteredStageAt),
        slaDueAt: before.slaDueAt ? new Date(before.slaDueAt) : null,
        slaBreachedAt: before.slaBreachedAt ? new Date(before.slaBreachedAt) : null,
        escalatedAt: before.escalatedAt ? new Date(before.escalatedAt) : null,
        createdAt: null, updatedAt: null,
      });
    } else {
      await deleteLeadPipelineAssignment(organizationId, survivorId);
    }
  }
  if (snapshot.pipeline?.merged) {
    const before = snapshot.pipeline.merged;
    await upsertLeadPipelineAssignment({
      ...clone(before), id: null, organizationId, leadId: mergedId,
      enteredStageAt: new Date(before.enteredStageAt),
      slaDueAt: before.slaDueAt ? new Date(before.slaDueAt) : null,
      slaBreachedAt: before.slaBreachedAt ? new Date(before.slaBreachedAt) : null,
      escalatedAt: before.escalatedAt ? new Date(before.escalatedAt) : null,
      createdAt: null, updatedAt: null,
    });
  }
  for (const channel of snapshot.verifications?.changedChannels ?? []) {
    const before = (snapshot.verifications?.survivor ?? []).find(
      (v: any) => v.channel === channel
    );
    if (before) {
      await upsertLeadContactVerification({
        ...clone(before), id: null, organizationId, leadId: survivorId,
        checkedAt: before.checkedAt ? new Date(before.checkedAt) : null,
        createdAt: null, updatedAt: null,
      });
    } else {
      await deleteLeadContactVerification(organizationId, survivorId, channel);
    }
  }
  for (const mergedVerification of snapshot.verifications?.merged ?? []) {
    await upsertLeadContactVerification({
      ...clone(mergedVerification), id: null, organizationId, leadId: mergedId,
      checkedAt: mergedVerification.checkedAt
        ? new Date(mergedVerification.checkedAt) : null,
      createdAt: null, updatedAt: null,
    });
  }
  for (const provider of snapshot.enrichments?.changedProviders ?? []) {
    const before = (snapshot.enrichments?.survivor ?? []).find(
      (e: any) => e.provider === provider
    );
    if (before) {
      await upsertLeadEnrichment({
        ...clone(before), id: null, organizationId, leadId: survivorId,
        checkedAt: before.checkedAt ? new Date(before.checkedAt) : null,
        createdAt: null, updatedAt: null,
      });
    } else {
      await deleteLeadEnrichment(organizationId, survivorId, provider);
    }
  }
  for (const mergedEnrichment of snapshot.enrichments?.merged ?? []) {
    await upsertLeadEnrichment({
      ...clone(mergedEnrichment), id: null, organizationId, leadId: mergedId,
      checkedAt: mergedEnrichment.checkedAt
        ? new Date(mergedEnrichment.checkedAt) : null,
      createdAt: null, updatedAt: null,
    });
  }

  const updated = await updateLeadMergeRecord(organizationId, mergeId, {
    status: 'undone',
    undoneByUserId: actor.userId,
    undoneAt: new Date(),
  });
  await audit(organizationId, actor, ctx, 'lead.merge_undone', String(mergeId), {
    survivorId, mergedId, dedupBatchId: record.dedupBatchId,
  });
  const [survivorAfter, mergedAfter] = await Promise.all([
    getDbLeadById(survivorId),
    getDbLeadById(mergedId),
  ]);
  return {
    merge: publicMergeRecord(updated ?? record),
    survivor: survivorAfter ? leadSummary(survivorAfter) : null,
    restoredLead: mergedAfter ? leadSummary(mergedAfter) : null,
  };
}
