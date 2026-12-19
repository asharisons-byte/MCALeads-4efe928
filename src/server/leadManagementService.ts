/**
 * Lead management service (Sprint 4 batch A: MCA-031 + MCA-032).
 *
 * Org-scoped throughout; cross-org ids answer 404. Counts are computed
 * live from the leads visible to the actor (restricted sales roles only
 * see their own leads, matching canUserAccessLead) — never stored, so
 * they cannot drift. Mutations are audited; routes add requirePermission
 * + plan-gate checks.
 *
 * Existing stage behaviour is preserved: the default pipeline's stages
 * mirror the pre-Sprint-4 lead_status names, moving a lead inside the
 * default pipeline syncs leads.lead_status, and a lead with no pipeline
 * assignment row is implicitly in the default pipeline at its
 * lead_status stage. Non-default pipelines never rewrite lead_status.
 *
 * Honest limits: SLA escalation sets flags + audit entries only (no
 * email/notification is sent — there is no notification handler wired);
 * segment counts page through at most MAX_LEADS_SCANNED visible leads
 * and report `truncated` if that ceiling is hit.
 */
import {
  getDbLeadById,
  getDbLeads,
  listDbTeamUsers,
  updateDbLead,
} from '../db/repository.js';
import { canUserAccessLead } from '../db/repositoryShared.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import {
  LeadManagementStoreUnavailableError,
  deleteAssignmentRule,
  deleteCustomFieldDefinition,
  deleteLeadCustomFieldValue,
  deleteLeadPipelineAssignment,
  deleteLeadSavedView,
  deleteLeadSegment,
  deleteLeadTag,
  deleteLeadTagAssignment,
  deletePipeline,
  deletePipelineStage,
  getAssignmentRule,
  getCustomFieldDefinition,
  getLeadPipelineAssignment,
  getLeadSavedView,
  getLeadSegment,
  getLeadTag,
  getPipeline,
  getPipelineStage,
  insertAssignmentRule,
  insertCustomFieldDefinition,
  insertLeadSavedView,
  insertLeadSegment,
  insertLeadTag,
  insertLeadTagAssignment,
  insertPipeline,
  insertPipelineStage,
  listAssignmentRules,
  listCustomFieldDefinitions,
  listLeadCustomFieldValues,
  listLeadCustomFieldValuesForLead,
  listLeadPipelineAssignments,
  listLeadSavedViews,
  listLeadSegments,
  listLeadTagAssignments,
  listLeadTags,
  listPipelineStages,
  listPipelines,
  updateAssignmentRule,
  updateCustomFieldDefinition,
  updateLeadPipelineAssignment,
  updateLeadSavedView,
  updateLeadSegment,
  updateLeadTag,
  updatePipeline,
  updatePipelineStage,
  upsertLeadCustomFieldValue,
  upsertLeadPipelineAssignment,
  type AssignmentMatchCriteria,
  type AssignmentRule,
  type CustomFieldDefinition,
  type CustomFieldType,
  type LeadPipelineAssignment,
  type LeadSavedView,
  type LeadSegment,
  type LeadTag,
  type Pipeline,
  type PipelineStage,
  type SegmentRule,
} from '../db/leadManagementRepository.js';
import { recordAudit, type AuditEntry } from './auditLog.js';

export class LeadManagementError extends Error {
  code: string;
  httpStatus: number;
  details?: Record<string, unknown>;
  constructor(code: string, httpStatus: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface LeadManagementActor {
  userId: number;
  email: string;
  role: string;
}
export interface LeadManagementCtx {
  ip?: string | null;
  userAgent?: string | null;
}

const bad = (msg: string, code = 'LEAD_MANAGEMENT_BAD_REQUEST') =>
  new LeadManagementError(code, 400, msg);
const notFound = (what: string) =>
  new LeadManagementError('NOT_FOUND', 404, `${what} not found in this organisation`);
const conflict = (msg: string, code = 'LEAD_MANAGEMENT_CONFLICT') =>
  new LeadManagementError(code, 409, msg);

function audit(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  entry: Omit<AuditEntry, 'organizationId' | 'userId' | 'actorEmail' | 'actorRole' | 'ip' | 'userAgent'>
) {
  return recordAudit(getAuditStore(), {
    organizationId,
    userId: actor.userId,
    actorEmail: actor.email,
    actorRole: actor.role,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    ...entry,
  });
}

export const MAX_LEADS_SCANNED = 100_000;
const PAGE = 5_000;

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export function slugify(value: string, separator: '-' | '_' = '-'): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, separator)
    .replace(new RegExp(`^\\${separator}+|\\${separator}+$`, 'g'), '')
    .slice(0, 64);
}

export const CUSTOM_FIELD_TYPES: CustomFieldType[] = [
  'text', 'number', 'boolean', 'date', 'select', 'multi_select',
];

/** Validate + normalise a custom-field value; null clears (unless required). */
export function validateCustomFieldValue(
  def: Pick<CustomFieldDefinition, 'fieldType' | 'options' | 'isRequired' | 'label'>,
  raw: unknown
): unknown {
  if (raw === null || raw === undefined || raw === '') {
    if (def.isRequired) throw bad(`"${def.label}" is required and cannot be cleared`);
    return null;
  }
  switch (def.fieldType) {
    case 'text': {
      const v = String(raw).trim();
      if (v.length > 2000) throw bad(`"${def.label}" is too long (max 2000 characters)`);
      return v;
    }
    case 'number': {
      const v = Number(raw);
      if (!Number.isFinite(v)) throw bad(`"${def.label}" must be a number`);
      return v;
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return raw;
      if (raw === 'true') return true;
      if (raw === 'false') return false;
      throw bad(`"${def.label}" must be true or false`);
    }
    case 'date': {
      const v = String(raw).trim();
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
      if (!m) throw bad(`"${def.label}" must be a date (YYYY-MM-DD)`);
      const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
      if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== `${m[1]}-${m[2]}-${m[3]}`) {
        throw bad(`"${def.label}" is not a real calendar date`);
      }
      return `${m[1]}-${m[2]}-${m[3]}`;
    }
    case 'select': {
      const v = String(raw).trim();
      if (!def.options.includes(v)) {
        throw bad(`"${def.label}" must be one of: ${def.options.join(', ')}`);
      }
      return v;
    }
    case 'multi_select': {
      if (!Array.isArray(raw)) throw bad(`"${def.label}" must be a list of options`);
      const values = [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
      const invalid = values.filter((v) => !def.options.includes(v));
      if (invalid.length) {
        throw bad(`"${def.label}" has values outside its options: ${invalid.join(', ')}`);
      }
      if (def.isRequired && values.length === 0) {
        throw bad(`"${def.label}" is required and cannot be cleared`);
      }
      return values;
    }
    default:
      throw bad(`Unknown field type "${def.fieldType}"`);
  }
}

export const SEGMENT_CORE_FIELDS = [
  'business_name', 'contact_name', 'city', 'state', 'niche', 'industry',
  'service_category', 'lead_source', 'pipeline_stage', 'assigned_user_id',
  'lead_score', 'estimated_retainer', 'estimated_value', 'is_hot_target',
  'do_not_contact', 'has_website', 'has_email', 'has_phone',
  'created_at', 'updated_at',
] as const;

export const SEGMENT_OPERATORS = [
  'eq', 'neq', 'contains', 'not_contains', 'in', 'not_in',
  'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty', 'has', 'not_has',
] as const;

export function validateSegmentRules(raw: unknown): SegmentRule[] {
  if (!Array.isArray(raw)) throw bad('Segment rules must be a list');
  if (raw.length > 25) throw bad('A segment may have at most 25 rules');
  return raw.map((r: any, i: number) => {
    const field = String(r?.field || '').trim();
    const operator = String(r?.operator || '').trim();
    if (!field) throw bad(`Rule ${i + 1}: field is required`);
    if (!(SEGMENT_OPERATORS as readonly string[]).includes(operator)) {
      throw bad(`Rule ${i + 1}: unknown operator "${operator}"`);
    }
    const isTag = field === 'tag';
    const isCustom = field.startsWith('custom:');
    if (!isTag && !isCustom && !(SEGMENT_CORE_FIELDS as readonly string[]).includes(field)) {
      throw bad(
        `Rule ${i + 1}: unknown field "${field}". Use a core field, "tag", or "custom:<field_key>"`
      );
    }
    if (isCustom && !/^[a-z][a-z0-9_]{0,63}$/.test(field.slice('custom:'.length))) {
      throw bad(`Rule ${i + 1}: invalid custom field key in "${field}"`);
    }
    if (isTag && !['has', 'not_has'].includes(operator)) {
      throw bad(`Rule ${i + 1}: tag rules use "has" / "not_has"`);
    }
    if (!isTag && ['has', 'not_has'].includes(operator)) {
      throw bad(`Rule ${i + 1}: "has" / "not_has" only apply to tag rules`);
    }
    if (['in', 'not_in'].includes(operator) && !Array.isArray(r?.value)) {
      throw bad(`Rule ${i + 1}: "${operator}" needs a list value`);
    }
    if (!['is_empty', 'is_not_empty'].includes(operator) && (r?.value === undefined || r?.value === null || r?.value === '')) {
      throw bad(`Rule ${i + 1}: value is required for "${operator}"`);
    }
    return { field, operator, value: r?.value };
  });
}

export interface NormalizedLead {
  id: number;
  leadId: string | null;
  organizationId: number;
  businessName: string | null;
  contactName: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  niche: string | null;
  industry: string | null;
  serviceCategory: string | null;
  leadSource: string | null;
  pipelineStage: string | null;
  assignedUserId: number | null;
  assignedTo: string | null;
  leadScore: number | null;
  estimatedRetainer: number | null;
  estimatedValue: number | null;
  isHotTarget: boolean;
  doNotContact: boolean;
  hasWebsite: boolean;
  hasEmail: boolean;
  hasPhone: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
  raw: any;
}

export function normalizeLead(row: any): NormalizedLead {
  const date = (v: any) => (v ? new Date(v) : null);
  return {
    id: Number(row.id),
    leadId: row.leadId ?? row.lead_id ?? null,
    organizationId: Number(row.organizationId ?? 1),
    businessName: row.businessName ?? null,
    contactName: row.contactName ?? null,
    city: row.city ?? null,
    state: row.stateRegion ?? row.state ?? null,
    postalCode: row.postalCode ?? null,
    niche: row.niche ?? null,
    industry: row.industry ?? null,
    serviceCategory: row.serviceCategory ?? null,
    leadSource: row.leadSource ?? null,
    pipelineStage: row.leadStatus ?? row.pipeline_stage ?? null,
    assignedUserId: row.assignedUserId != null ? Number(row.assignedUserId) : null,
    assignedTo: row.assignedTo ?? null,
    leadScore: row.leadScore != null ? Number(row.leadScore) : null,
    estimatedRetainer: row.estimatedRetainer != null ? Number(row.estimatedRetainer) : null,
    estimatedValue: row.estimatedValue != null ? Number(row.estimatedValue) : null,
    isHotTarget: Boolean(row.isHotTarget),
    // Honor opt-out flags carried in raw_payload too (in-memory lead
    // creation does not map do_not_contact onto the row flag).
    doNotContact: Boolean(
      row.doNotContact ||
        row.rawPayload?.do_not_contact === true ||
        row.rawPayload?.sms_opt_out === true
    ),
    hasWebsite: Boolean(String(row.website || '').trim()),
    hasEmail: Boolean(String(row.email || '').trim()),
    hasPhone: Boolean(String(row.phone || row.phoneE164 || '').trim()),
    createdAt: date(row.createdAt),
    updatedAt: date(row.updatedAt),
    raw: row,
  };
}

function coreFieldValue(lead: NormalizedLead, field: string): unknown {
  switch (field) {
    case 'business_name': return lead.businessName;
    case 'contact_name': return lead.contactName;
    case 'city': return lead.city;
    case 'state': return lead.state;
    case 'niche': return lead.niche;
    case 'industry': return lead.industry;
    case 'service_category': return lead.serviceCategory;
    case 'lead_source': return lead.leadSource;
    case 'pipeline_stage': return lead.pipelineStage;
    case 'assigned_user_id': return lead.assignedUserId;
    case 'lead_score': return lead.leadScore;
    case 'estimated_retainer': return lead.estimatedRetainer;
    case 'estimated_value': return lead.estimatedValue;
    case 'is_hot_target': return lead.isHotTarget;
    case 'do_not_contact': return lead.doNotContact;
    case 'has_website': return lead.hasWebsite;
    case 'has_email': return lead.hasEmail;
    case 'has_phone': return lead.hasPhone;
    case 'created_at': return lead.createdAt?.toISOString() ?? null;
    case 'updated_at': return lead.updatedAt?.toISOString() ?? null;
    default: return null;
  }
}

const isEmptyValue = (v: unknown) =>
  v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

function compareValues(actual: unknown, operator: string, expected: unknown): boolean {
  if (operator === 'is_empty') return isEmptyValue(actual);
  if (operator === 'is_not_empty') return !isEmptyValue(actual);
  if (isEmptyValue(actual)) return operator === 'neq' || operator === 'not_in' || operator === 'not_contains';
  // Array actual (multi_select custom field): membership semantics.
  if (Array.isArray(actual)) {
    const set = actual.map((x) => String(x).toLowerCase());
    if (operator === 'contains' || operator === 'eq') return set.includes(String(expected).toLowerCase());
    if (operator === 'not_contains' || operator === 'neq') return !set.includes(String(expected).toLowerCase());
    if (operator === 'in') return (expected as unknown[]).some((e) => set.includes(String(e).toLowerCase()));
    if (operator === 'not_in') return !(expected as unknown[]).some((e) => set.includes(String(e).toLowerCase()));
    return false;
  }
  const aNum = Number(actual);
  const eNum = Number(expected);
  const numeric = Number.isFinite(aNum) && Number.isFinite(eNum) &&
    String(actual).trim() !== '' && typeof actual !== 'boolean' && typeof expected !== 'boolean';
  const a = String(actual).toLowerCase();
  const e = String(expected).toLowerCase();
  switch (operator) {
    case 'eq': return numeric ? aNum === eNum : a === e;
    case 'neq': return numeric ? aNum !== eNum : a !== e;
    case 'contains': return a.includes(e);
    case 'not_contains': return !a.includes(e);
    case 'in': return (expected as unknown[]).some((x) => String(x).toLowerCase() === a || (numeric && Number(x) === aNum));
    case 'not_in': return !(expected as unknown[]).some((x) => String(x).toLowerCase() === a || (numeric && Number(x) === aNum));
    case 'gt': return numeric ? aNum > eNum : a > e;
    case 'gte': return numeric ? aNum >= eNum : a >= e;
    case 'lt': return numeric ? aNum < eNum : a < e;
    case 'lte': return numeric ? aNum <= eNum : a <= e;
    default: return false;
  }
}

export interface SegmentLeadContext {
  /** Tag ids + slugs + names (lowercased) assigned to this lead. */
  tagKeys: Set<string>;
  /** Custom field key -> value for this lead. */
  customValues: Map<string, unknown>;
}

export function leadMatchesSegment(
  lead: NormalizedLead,
  rules: SegmentRule[],
  matchType: 'all' | 'any',
  ctx: SegmentLeadContext
): boolean {
  if (rules.length === 0) return true;
  const results = rules.map((rule) => {
    if (rule.field === 'tag') {
      const wanted = String(rule.value).trim().toLowerCase();
      const has = ctx.tagKeys.has(wanted);
      return rule.operator === 'has' ? has : !has;
    }
    if (rule.field.startsWith('custom:')) {
      const key = rule.field.slice('custom:'.length);
      return compareValues(ctx.customValues.get(key) ?? null, rule.operator, rule.value);
    }
    return compareValues(coreFieldValue(lead, rule.field), rule.operator, rule.value);
  });
  return matchType === 'any' ? results.some(Boolean) : results.every(Boolean);
}

export function matchAssignmentCriteria(
  lead: NormalizedLead,
  criteria: AssignmentMatchCriteria | null | undefined
): boolean {
  const c = criteria || {};
  const anyOf = (values: string[] | undefined, actual: string | null, prefix = false) => {
    if (!values?.length) return true;
    if (!actual) return false;
    const a = actual.trim().toLowerCase();
    return values.some((v) => {
      const wanted = String(v).trim().toLowerCase();
      return prefix ? a.startsWith(wanted) : a === wanted;
    });
  };
  return (
    anyOf(c.states, lead.state) &&
    anyOf(c.cities, lead.city) &&
    anyOf(c.postalPrefixes, lead.postalCode, true) &&
    anyOf(c.industries, lead.industry) &&
    anyOf(c.niches, lead.niche) &&
    anyOf(c.sources, lead.leadSource)
  );
}

/** Next assignee after the cursor among eligible ids (wrap-around). */
export function pickRoundRobin(
  assigneeUserIds: number[],
  eligibleUserIds: Set<number>,
  lastAssignedUserId: number | null
): number | null {
  const eligible = assigneeUserIds.filter((id) => eligibleUserIds.has(id));
  if (eligible.length === 0) return null;
  if (lastAssignedUserId == null) return eligible[0];
  const idx = assigneeUserIds.indexOf(lastAssignedUserId);
  if (idx < 0) return eligible[0];
  for (let step = 1; step <= assigneeUserIds.length; step++) {
    const candidate = assigneeUserIds[(idx + step) % assigneeUserIds.length];
    if (eligibleUserIds.has(candidate)) return candidate;
  }
  return null;
}

export type SlaState = 'none' | 'on_track' | 'due_soon' | 'breached' | 'escalated';

export function slaStateFor(
  assignment: Pick<LeadPipelineAssignment, 'slaDueAt' | 'escalatedAt'>,
  stage: Pick<PipelineStage, 'slaHours' | 'isTerminal'> | null,
  now: Date = new Date()
): { state: SlaState; dueAt: string | null; hoursRemaining: number | null } {
  if (!assignment.slaDueAt || stage?.isTerminal) {
    return { state: 'none', dueAt: null, hoursRemaining: null };
  }
  const due = new Date(assignment.slaDueAt);
  const hoursRemaining = (due.getTime() - now.getTime()) / 3_600_000;
  if (hoursRemaining < 0) {
    return {
      state: assignment.escalatedAt ? 'escalated' : 'breached',
      dueAt: due.toISOString(),
      hoursRemaining,
    };
  }
  const dueSoonWindow = Math.max(4, (stage?.slaHours ?? 0) * 0.2);
  return {
    state: hoursRemaining <= dueSoonWindow ? 'due_soon' : 'on_track',
    dueAt: due.toISOString(),
    hoursRemaining,
  };
}

export function slaDueAtFor(
  stage: Pick<PipelineStage, 'slaHours' | 'isTerminal'>,
  enteredAt: Date
): Date | null {
  if (stage.isTerminal || !stage.slaHours || stage.slaHours <= 0) return null;
  return new Date(enteredAt.getTime() + stage.slaHours * 3_600_000);
}

/** Default pipeline stages mirror the pre-Sprint-4 lead_status names. */
export const DEFAULT_PIPELINE_STAGES: Array<{
  name: string; slaHours: number | null; probability: number;
  isWon?: boolean; isLost?: boolean; isTerminal?: boolean;
}> = [
  { name: 'New Lead', slaHours: 48, probability: 10 },
  { name: 'Contacted', slaHours: 72, probability: 25 },
  { name: 'Audit Sent', slaHours: 120, probability: 45 },
  { name: 'Proposal Sent', slaHours: 168, probability: 65 },
  { name: 'Won', slaHours: null, probability: 100, isWon: true, isTerminal: true },
  { name: 'Retainer', slaHours: null, probability: 100, isWon: true, isTerminal: true },
  { name: 'Fail SMS', slaHours: null, probability: 0, isLost: true, isTerminal: true },
  { name: 'Archived', slaHours: null, probability: 0, isTerminal: true },
];

// ---------------------------------------------------------------------------
// Lead loading / visibility
// ---------------------------------------------------------------------------

async function loadVisibleLeads(
  organizationId: number,
  actor: LeadManagementActor
): Promise<{ leads: NormalizedLead[]; truncated: boolean }> {
  const leads: NormalizedLead[] = [];
  let offset = 0;
  let truncated = false;
  for (;;) {
    const rows = await getDbLeads({ organizationId, limit: PAGE, offset });
    for (const row of rows) {
      const lead = normalizeLead(row);
      if (
        canUserAccessLead(
          { id: actor.userId, role: actor.role, organizationId },
          { assignedUserId: lead.assignedUserId, organizationId: lead.organizationId, deletedAt: row.deletedAt }
        )
      ) {
        leads.push(lead);
      }
    }
    offset += rows.length;
    if (rows.length < PAGE) break;
    if (offset >= MAX_LEADS_SCANNED) {
      truncated = true;
      break;
    }
  }
  return { leads, truncated };
}

async function requireVisibleLead(
  organizationId: number,
  actor: LeadManagementActor,
  leadIdentifier: string | number
): Promise<NormalizedLead> {
  const row = await getDbLeadById(leadIdentifier);
  if (!row || row.deletedAt) throw notFound('Lead');
  const lead = normalizeLead(row);
  if (
    !canUserAccessLead(
      { id: actor.userId, role: actor.role, organizationId },
      { assignedUserId: lead.assignedUserId, organizationId: lead.organizationId, deletedAt: row.deletedAt }
    )
  ) {
    throw notFound('Lead');
  }
  return lead;
}

function leadSummary(lead: NormalizedLead) {
  return {
    id: lead.id,
    leadId: lead.leadId,
    businessName: lead.businessName,
    city: lead.city,
    state: lead.state,
    pipelineStage: lead.pipelineStage,
    assignedUserId: lead.assignedUserId,
    assignedTo: lead.assignedTo,
    leadScore: lead.leadScore,
    estimatedRetainer: lead.estimatedRetainer,
  };
}

const isStoreDown = (err: any) => err instanceof LeadManagementStoreUnavailableError;

/** Reads degrade pre-migration; mutations never call this. */
async function readDegrading<T>(fn: () => Promise<T>, fallback: T): Promise<{ data: T; storeAvailable: boolean }> {
  try {
    return { data: await fn(), storeAvailable: true };
  } catch (err: any) {
    if (isStoreDown(err)) return { data: fallback, storeAvailable: false };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// MCA-031: custom fields
// ---------------------------------------------------------------------------

function publicField(def: CustomFieldDefinition, valueCount: number | null) {
  return {
    id: def.id, key: def.key, label: def.label, fieldType: def.fieldType,
    options: def.options ?? [], isRequired: def.isRequired, helpText: def.helpText,
    sortOrder: def.sortOrder, archived: Boolean(def.archivedAt),
    archivedAt: def.archivedAt?.toISOString() ?? null, valueCount,
    createdAt: def.createdAt?.toISOString() ?? null,
    updatedAt: def.updatedAt?.toISOString() ?? null,
  };
}

export async function listCustomFields(
  organizationId: number,
  actor: LeadManagementActor,
  includeArchived = false
) {
  const { data, storeAvailable } = await readDegrading(async () => {
    const [defs, values, visible] = await Promise.all([
      listCustomFieldDefinitions(organizationId),
      listLeadCustomFieldValues(organizationId),
      loadVisibleLeads(organizationId, actor),
    ]);
    const visibleIds = new Set(visible.leads.map((l) => l.id));
    const counts = new Map<number, number>();
    for (const v of values) {
      if (visibleIds.has(v.leadId) && !isEmptyValue(v.value)) {
        counts.set(v.fieldDefinitionId, (counts.get(v.fieldDefinitionId) ?? 0) + 1);
      }
    }
    return defs
      .filter((d) => includeArchived || !d.archivedAt)
      .sort((a, b) => a.sortOrder - b.sortOrder || (a.id ?? 0) - (b.id ?? 0))
      .map((d) => publicField(d, counts.get(d.id!) ?? 0));
  }, [] as ReturnType<typeof publicField>[]);
  return { fields: data, storeAvailable, countScope: 'leads_visible_to_actor' as const };
}

function parseFieldInput(input: any, existing?: CustomFieldDefinition) {
  const label = String(input?.label ?? existing?.label ?? '').trim();
  if (!label || label.length > 120) throw bad('Field label is required (max 120 characters)');
  const fieldType = String(input?.fieldType ?? existing?.fieldType ?? 'text') as CustomFieldType;
  if (!CUSTOM_FIELD_TYPES.includes(fieldType)) {
    throw bad(`fieldType must be one of: ${CUSTOM_FIELD_TYPES.join(', ')}`);
  }
  let options: string[] = existing?.options ?? [];
  if (input?.options !== undefined) {
    if (!Array.isArray(input.options)) throw bad('options must be a list of strings');
    options = [...new Set<string>(input.options.map((o: any) => String(o).trim()).filter(Boolean))];
    if (options.length > 100) throw bad('A field may have at most 100 options');
    if (options.some((o) => o.length > 120)) throw bad('Options are max 120 characters each');
  }
  if ((fieldType === 'select' || fieldType === 'multi_select') && options.length === 0) {
    throw bad(`A ${fieldType} field needs at least one option`);
  }
  if (fieldType !== 'select' && fieldType !== 'multi_select') options = [];
  return {
    label,
    fieldType,
    options,
    isRequired: input?.isRequired !== undefined ? Boolean(input.isRequired) : existing?.isRequired ?? false,
    helpText: input?.helpText !== undefined ? (String(input.helpText).trim() || null) : existing?.helpText ?? null,
    sortOrder: input?.sortOrder !== undefined ? Number(input.sortOrder) || 0 : existing?.sortOrder ?? 0,
  };
}

export async function createCustomField(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, input: any
) {
  const parsed = parseFieldInput(input);
  const key = slugify(String(input?.key || parsed.label), '_');
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) {
    throw bad('Field key must start with a letter and use lowercase letters, digits and underscores');
  }
  if (key === 'tag') throw bad('Field key "tag" is reserved for tag segment rules');
  const created = await insertCustomFieldDefinition({
    id: null, organizationId, key, ...parsed,
    createdByUserId: actor.userId, archivedAt: null, createdAt: null, updatedAt: null,
  });
  if (!created) throw conflict(`A custom field with key "${key}" already exists in this organisation`, 'CUSTOM_FIELD_KEY_EXISTS');
  await audit(organizationId, actor, ctx, {
    action: 'lead.custom_field.create', resourceType: 'custom_field',
    resourceId: String(created.id), newData: { key, label: parsed.label, fieldType: parsed.fieldType },
  });
  return { field: publicField(created, 0) };
}

export async function updateCustomField(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number, input: any
) {
  const existing = await getCustomFieldDefinition(organizationId, id);
  if (!existing) throw notFound('Custom field');
  if (input?.key !== undefined && String(input.key) !== existing.key) {
    throw bad('Field key cannot be changed after creation (segment rules reference it); archive and recreate instead');
  }
  const parsed = parseFieldInput(input, existing);
  if (parsed.fieldType !== existing.fieldType) {
    const values = await listLeadCustomFieldValues(organizationId);
    if (values.some((v) => v.fieldDefinitionId === id && !isEmptyValue(v.value))) {
      throw conflict('Field type cannot change while values exist; archive and recreate instead', 'CUSTOM_FIELD_HAS_VALUES');
    }
  }
  const patch: Partial<CustomFieldDefinition> = { ...parsed };
  if (input?.archived !== undefined) patch.archivedAt = input.archived ? new Date() : null;
  const updated = await updateCustomFieldDefinition(organizationId, id, patch);
  if (!updated) throw notFound('Custom field');
  await audit(organizationId, actor, ctx, {
    action: 'lead.custom_field.update', resourceType: 'custom_field', resourceId: String(id),
    previousData: { label: existing.label, archived: Boolean(existing.archivedAt) },
    newData: { label: updated.label, archived: Boolean(updated.archivedAt) },
  });
  return { field: publicField(updated, null) };
}

export async function deleteCustomField(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number, hard = false
) {
  const existing = await getCustomFieldDefinition(organizationId, id);
  if (!existing) throw notFound('Custom field');
  if (!hard) {
    const updated = await updateCustomFieldDefinition(organizationId, id, { archivedAt: new Date() });
    await audit(organizationId, actor, ctx, {
      action: 'lead.custom_field.archive', resourceType: 'custom_field', resourceId: String(id),
    });
    return { field: publicField(updated!, null), archived: true, deleted: false };
  }
  const values = await listLeadCustomFieldValues(organizationId);
  const inUse = values.filter((v) => v.fieldDefinitionId === id && !isEmptyValue(v.value)).length;
  if (inUse > 0) {
    throw conflict(`Field has ${inUse} value(s); archive it instead of deleting`, 'CUSTOM_FIELD_HAS_VALUES');
  }
  await deleteCustomFieldDefinition(organizationId, id);
  await audit(organizationId, actor, ctx, {
    action: 'lead.custom_field.delete', resourceType: 'custom_field', resourceId: String(id),
    previousData: { key: existing.key, label: existing.label },
  });
  return { archived: false, deleted: true };
}

export async function getLeadCustomValues(
  organizationId: number, actor: LeadManagementActor, leadIdentifier: string | number
) {
  const lead = await requireVisibleLead(organizationId, actor, leadIdentifier);
  const { data, storeAvailable } = await readDegrading(async () => {
    const [defs, values] = await Promise.all([
      listCustomFieldDefinitions(organizationId),
      listLeadCustomFieldValuesForLead(organizationId, lead.id),
    ]);
    const byField = new Map(values.map((v) => [v.fieldDefinitionId, v.value]));
    return defs
      .filter((d) => !d.archivedAt)
      .sort((a, b) => a.sortOrder - b.sortOrder || (a.id ?? 0) - (b.id ?? 0))
      .map((d) => ({
        ...publicField(d, null),
        value: byField.get(d.id!) ?? null,
        missingRequired: d.isRequired && isEmptyValue(byField.get(d.id!)),
      }));
  }, [] as any[]);
  return { lead: leadSummary(lead), fields: data, storeAvailable };
}

/** values: { <fieldKeyOrId>: value|null } — null clears (unless required). */
export async function setLeadCustomValues(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  leadIdentifier: string | number, values: Record<string, unknown>
) {
  const lead = await requireVisibleLead(organizationId, actor, leadIdentifier);
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw bad('values must be an object keyed by field key or id');
  }
  const defs = await listCustomFieldDefinitions(organizationId);
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const byId = new Map(defs.map((d) => [String(d.id), d]));
  // Validate everything before writing anything.
  const planned: Array<{ def: CustomFieldDefinition; value: unknown }> = [];
  for (const [k, raw] of Object.entries(values)) {
    const def = byKey.get(k) || byId.get(k);
    if (!def) throw bad(`Unknown custom field "${k}" in this organisation`);
    if (def.archivedAt) throw bad(`Custom field "${def.key}" is archived`);
    planned.push({ def, value: validateCustomFieldValue(def, raw) });
  }
  for (const { def, value } of planned) {
    if (value === null) {
      await deleteLeadCustomFieldValue(organizationId, lead.id, def.id!);
    } else {
      await upsertLeadCustomFieldValue({
        id: null, organizationId, leadId: lead.id, fieldDefinitionId: def.id!,
        value, updatedByUserId: actor.userId, createdAt: null, updatedAt: null,
      });
    }
  }
  await audit(organizationId, actor, ctx, {
    action: 'lead.custom_field.values.update', resourceType: 'lead', resourceId: String(lead.id),
    newData: { fields: planned.map((p) => p.def.key) },
  });
  return getLeadCustomValues(organizationId, actor, lead.id);
}

// ---------------------------------------------------------------------------
// MCA-031: tags
// ---------------------------------------------------------------------------

function publicTag(tag: LeadTag, leadCount: number | null) {
  return {
    id: tag.id, name: tag.name, slug: tag.slug, color: tag.color,
    description: tag.description, archived: Boolean(tag.archivedAt),
    archivedAt: tag.archivedAt?.toISOString() ?? null, leadCount,
    createdAt: tag.createdAt?.toISOString() ?? null,
    updatedAt: tag.updatedAt?.toISOString() ?? null,
  };
}

export async function listTags(
  organizationId: number, actor: LeadManagementActor, includeArchived = false
) {
  const { data, storeAvailable } = await readDegrading(async () => {
    const [tags, assignments, visible] = await Promise.all([
      listLeadTags(organizationId),
      listLeadTagAssignments(organizationId),
      loadVisibleLeads(organizationId, actor),
    ]);
    const visibleIds = new Set(visible.leads.map((l) => l.id));
    const counts = new Map<number, number>();
    for (const a of assignments) {
      if (visibleIds.has(a.leadId)) counts.set(a.tagId, (counts.get(a.tagId) ?? 0) + 1);
    }
    return tags
      .filter((t) => includeArchived || !t.archivedAt)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => publicTag(t, counts.get(t.id!) ?? 0));
  }, [] as ReturnType<typeof publicTag>[]);
  return { tags: data, storeAvailable, countScope: 'leads_visible_to_actor' as const };
}

export async function createTag(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, input: any
) {
  const name = String(input?.name || '').trim();
  if (!name || name.length > 80) throw bad('Tag name is required (max 80 characters)');
  const slug = slugify(String(input?.slug || name));
  if (!slug) throw bad('Tag name must contain letters or digits');
  const created = await insertLeadTag({
    id: null, organizationId, name, slug,
    color: input?.color ? String(input.color).trim().slice(0, 32) : null,
    description: input?.description ? String(input.description).trim().slice(0, 500) : null,
    createdByUserId: actor.userId, archivedAt: null, createdAt: null, updatedAt: null,
  });
  if (!created) throw conflict(`A tag with slug "${slug}" already exists in this organisation`, 'TAG_EXISTS');
  await audit(organizationId, actor, ctx, {
    action: 'lead.tag.create', resourceType: 'lead_tag', resourceId: String(created.id),
    newData: { name, slug },
  });
  return { tag: publicTag(created, 0) };
}

export async function updateTag(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number, input: any
) {
  const existing = await getLeadTag(organizationId, id);
  if (!existing) throw notFound('Tag');
  const patch: Partial<LeadTag> = {};
  if (input?.name !== undefined) {
    const name = String(input.name).trim();
    if (!name || name.length > 80) throw bad('Tag name is required (max 80 characters)');
    patch.name = name; // slug stays stable: segment rules may reference it
  }
  if (input?.color !== undefined) patch.color = input.color ? String(input.color).trim().slice(0, 32) : null;
  if (input?.description !== undefined) {
    patch.description = input.description ? String(input.description).trim().slice(0, 500) : null;
  }
  if (input?.archived !== undefined) patch.archivedAt = input.archived ? new Date() : null;
  const updated = await updateLeadTag(organizationId, id, patch);
  if (!updated) throw notFound('Tag');
  await audit(organizationId, actor, ctx, {
    action: 'lead.tag.update', resourceType: 'lead_tag', resourceId: String(id),
    previousData: { name: existing.name, archived: Boolean(existing.archivedAt) },
    newData: { name: updated.name, archived: Boolean(updated.archivedAt) },
  });
  return { tag: publicTag(updated, null) };
}

export async function deleteTag(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number, hard = false
) {
  const existing = await getLeadTag(organizationId, id);
  if (!existing) throw notFound('Tag');
  if (!hard) {
    const updated = await updateLeadTag(organizationId, id, { archivedAt: new Date() });
    await audit(organizationId, actor, ctx, {
      action: 'lead.tag.archive', resourceType: 'lead_tag', resourceId: String(id),
    });
    return { tag: publicTag(updated!, null), archived: true, deleted: false };
  }
  const assignments = await listLeadTagAssignments(organizationId);
  const removedAssignments = assignments.filter((a) => a.tagId === id).length;
  await deleteLeadTag(organizationId, id); // assignments cascade
  await audit(organizationId, actor, ctx, {
    action: 'lead.tag.delete', resourceType: 'lead_tag', resourceId: String(id),
    previousData: { name: existing.name, slug: existing.slug, removedAssignments },
  });
  return { archived: false, deleted: true, removedAssignments };
}

export async function getLeadTags(
  organizationId: number, actor: LeadManagementActor, leadIdentifier: string | number
) {
  const lead = await requireVisibleLead(organizationId, actor, leadIdentifier);
  const { data, storeAvailable } = await readDegrading(async () => {
    const [tags, assignments] = await Promise.all([
      listLeadTags(organizationId),
      listLeadTagAssignments(organizationId),
    ]);
    const mine = new Set(assignments.filter((a) => a.leadId === lead.id).map((a) => a.tagId));
    return tags.filter((t) => mine.has(t.id!)).map((t) => publicTag(t, null));
  }, [] as ReturnType<typeof publicTag>[]);
  return { lead: leadSummary(lead), tags: data, storeAvailable };
}

/** Add/remove tags on one or many leads (all must be visible to actor). */
export async function assignTags(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  input: { leadIds?: unknown; tagIds?: unknown; action?: unknown }
) {
  const leadIds = Array.isArray(input.leadIds) ? input.leadIds : [];
  const tagIds = Array.isArray(input.tagIds) ? input.tagIds.map(Number) : [];
  const action = input.action === 'remove' ? 'remove' : 'add';
  if (leadIds.length === 0 || leadIds.length > 500) throw bad('leadIds must list 1-500 leads');
  if (tagIds.length === 0 || tagIds.length > 50 || tagIds.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw bad('tagIds must list 1-50 tag ids');
  }
  const tags: LeadTag[] = [];
  for (const tagId of tagIds) {
    const tag = await getLeadTag(organizationId, tagId);
    if (!tag) throw notFound(`Tag ${tagId}`);
    if (action === 'add' && tag.archivedAt) throw bad(`Tag "${tag.name}" is archived`);
    tags.push(tag);
  }
  let changed = 0;
  const leadSummaries: any[] = [];
  for (const leadIdentifier of leadIds) {
    const lead = await requireVisibleLead(organizationId, actor, leadIdentifier as any);
    leadSummaries.push(leadSummary(lead));
    for (const tag of tags) {
      if (action === 'add') {
        const inserted = await insertLeadTagAssignment({
          id: null, organizationId, leadId: lead.id, tagId: tag.id!,
          assignedByUserId: actor.userId, createdAt: null,
        });
        if (inserted) changed++;
      } else {
        changed += await deleteLeadTagAssignment(organizationId, lead.id, tag.id!);
      }
    }
  }
  await audit(organizationId, actor, ctx, {
    action: action === 'add' ? 'lead.tag.assign' : 'lead.tag.unassign',
    resourceType: 'lead_tag', resourceId: tagIds.join(','),
    newData: { leadIds: leadSummaries.map((l) => l.id), changed },
  });
  return { action, changed, leads: leadSummaries, tags: tags.map((t) => publicTag(t, null)) };
}

// ---------------------------------------------------------------------------
// MCA-031: segments (smart lists) + saved views
// ---------------------------------------------------------------------------

interface SegmentContextData {
  tagsByLead: Map<number, Set<string>>;
  customByLead: Map<number, Map<string, unknown>>;
}

async function loadSegmentContext(organizationId: number): Promise<SegmentContextData> {
  const [tags, assignments, defs, values] = await Promise.all([
    listLeadTags(organizationId),
    listLeadTagAssignments(organizationId),
    listCustomFieldDefinitions(organizationId),
    listLeadCustomFieldValues(organizationId),
  ]);
  const tagById = new Map(tags.map((t) => [t.id!, t]));
  const tagsByLead = new Map<number, Set<string>>();
  for (const a of assignments) {
    const tag = tagById.get(a.tagId);
    if (!tag) continue;
    if (!tagsByLead.has(a.leadId)) tagsByLead.set(a.leadId, new Set());
    const set = tagsByLead.get(a.leadId)!;
    set.add(String(tag.id));
    set.add(tag.slug.toLowerCase());
    set.add(tag.name.toLowerCase());
  }
  const keyByFieldId = new Map(defs.map((d) => [d.id!, d.key]));
  const customByLead = new Map<number, Map<string, unknown>>();
  for (const v of values) {
    const key = keyByFieldId.get(v.fieldDefinitionId);
    if (!key) continue;
    if (!customByLead.has(v.leadId)) customByLead.set(v.leadId, new Map());
    customByLead.get(v.leadId)!.set(key, v.value);
  }
  return { tagsByLead, customByLead };
}

function evaluateOverLeads(
  leads: NormalizedLead[],
  rules: SegmentRule[],
  matchType: 'all' | 'any',
  ctxData: SegmentContextData
): NormalizedLead[] {
  return leads.filter((lead) =>
    leadMatchesSegment(lead, rules, matchType, {
      tagKeys: ctxData.tagsByLead.get(lead.id) ?? new Set(),
      customValues: ctxData.customByLead.get(lead.id) ?? new Map(),
    })
  );
}

/**
 * Full segment audience for campaign launch (MCA-039): every matching
 * lead visible to the actor, uncapped by the evaluation page limit.
 * The caller applies its own recipient ceiling and reports truncation.
 */
export async function resolveSegmentAudience(
  organizationId: number,
  actor: LeadManagementActor,
  segmentId: number
): Promise<{ segment: LeadSegment; leads: NormalizedLead[]; truncated: boolean }> {
  const segment = await getLeadSegment(organizationId, Number(segmentId));
  if (!segment) throw notFound('Segment');
  if (segment.archivedAt) {
    throw conflict('Segment is archived; unarchive it before using it as a campaign audience', 'SEGMENT_ARCHIVED');
  }
  const [visible, ctxData] = await Promise.all([
    loadVisibleLeads(organizationId, actor),
    loadSegmentContext(organizationId),
  ]);
  return {
    segment,
    leads: evaluateOverLeads(visible.leads, segment.rules ?? [], segment.matchType, ctxData),
    truncated: visible.truncated,
  };
}

/** Load specific leads visible to the actor (campaign lead_ids audience). */
export async function resolveLeadAudience(
  organizationId: number,
  actor: LeadManagementActor,
  leadIds: Array<string | number>
): Promise<{ leads: NormalizedLead[]; missingIds: string[] }> {
  const leads: NormalizedLead[] = [];
  const missingIds: string[] = [];
  const seen = new Set<number>();
  for (const ref of leadIds) {
    try {
      const lead = await requireVisibleLead(organizationId, actor, ref);
      if (!seen.has(lead.id)) {
        seen.add(lead.id);
        leads.push(lead);
      }
    } catch {
      missingIds.push(String(ref));
    }
  }
  return { leads, missingIds };
}

function publicSegment(segment: LeadSegment, count: number | null) {
  return {
    id: segment.id, name: segment.name, description: segment.description,
    matchType: segment.matchType, rules: segment.rules ?? [],
    archived: Boolean(segment.archivedAt),
    archivedAt: segment.archivedAt?.toISOString() ?? null,
    count, isSmartList: true,
    createdAt: segment.createdAt?.toISOString() ?? null,
    updatedAt: segment.updatedAt?.toISOString() ?? null,
  };
}

export async function listSegments(
  organizationId: number, actor: LeadManagementActor, includeArchived = false
) {
  const { data, storeAvailable } = await readDegrading(async () => {
    const [segments, visible, ctxData] = await Promise.all([
      listLeadSegments(organizationId),
      loadVisibleLeads(organizationId, actor),
      loadSegmentContext(organizationId),
    ]);
    return {
      segments: segments
        .filter((s) => includeArchived || !s.archivedAt)
        .map((s) =>
          publicSegment(
            s,
            evaluateOverLeads(visible.leads, s.rules ?? [], s.matchType, ctxData).length
          )
        ),
      truncated: visible.truncated,
      scannedLeads: visible.leads.length,
    };
  }, { segments: [] as ReturnType<typeof publicSegment>[], truncated: false, scannedLeads: 0 });
  return { ...data, storeAvailable, countScope: 'leads_visible_to_actor' as const };
}

function parseSegmentInput(input: any, existing?: LeadSegment) {
  const name = String(input?.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 120) throw bad('Segment name is required (max 120 characters)');
  const matchType = String(input?.matchType ?? existing?.matchType ?? 'all');
  if (matchType !== 'all' && matchType !== 'any') throw bad('matchType must be "all" or "any"');
  const rules = input?.rules !== undefined
    ? validateSegmentRules(input.rules)
    : existing?.rules ?? [];
  return {
    name,
    description: input?.description !== undefined
      ? (String(input.description).trim().slice(0, 500) || null)
      : existing?.description ?? null,
    matchType: matchType as 'all' | 'any',
    rules,
  };
}

export async function createSegment(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, input: any
) {
  const parsed = parseSegmentInput(input);
  const created = await insertLeadSegment({
    id: null, organizationId, ...parsed,
    createdByUserId: actor.userId, archivedAt: null, createdAt: null, updatedAt: null,
  });
  await audit(organizationId, actor, ctx, {
    action: 'lead.segment.create', resourceType: 'lead_segment', resourceId: String(created!.id),
    newData: { name: parsed.name, matchType: parsed.matchType, ruleCount: parsed.rules.length },
  });
  const evaluated = await evaluateSegment(organizationId, actor, { segmentId: created!.id!, limit: 0 });
  return { segment: publicSegment(created!, evaluated.count), truncated: evaluated.truncated };
}

export async function updateSegment(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number, input: any
) {
  const existing = await getLeadSegment(organizationId, id);
  if (!existing) throw notFound('Segment');
  const parsed = parseSegmentInput(input, existing);
  const patch: Partial<LeadSegment> = { ...parsed };
  if (input?.archived !== undefined) patch.archivedAt = input.archived ? new Date() : null;
  const updated = await updateLeadSegment(organizationId, id, patch);
  if (!updated) throw notFound('Segment');
  await audit(organizationId, actor, ctx, {
    action: 'lead.segment.update', resourceType: 'lead_segment', resourceId: String(id),
    previousData: { name: existing.name, ruleCount: (existing.rules ?? []).length },
    newData: { name: updated.name, ruleCount: (updated.rules ?? []).length, archived: Boolean(updated.archivedAt) },
  });
  const evaluated = await evaluateSegment(organizationId, actor, { segmentId: id, limit: 0 });
  return { segment: publicSegment(updated, evaluated.count), truncated: evaluated.truncated };
}

export async function deleteSegment(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number, hard = false
) {
  const existing = await getLeadSegment(organizationId, id);
  if (!existing) throw notFound('Segment');
  if (!hard) {
    const updated = await updateLeadSegment(organizationId, id, { archivedAt: new Date() });
    await audit(organizationId, actor, ctx, {
      action: 'lead.segment.archive', resourceType: 'lead_segment', resourceId: String(id),
    });
    return { segment: publicSegment(updated!, null), archived: true, deleted: false };
  }
  await deleteLeadSegment(organizationId, id); // saved views keep row, segment_id -> null
  await audit(organizationId, actor, ctx, {
    action: 'lead.segment.delete', resourceType: 'lead_segment', resourceId: String(id),
    previousData: { name: existing.name },
  });
  return { archived: false, deleted: true };
}

/** Evaluate a saved segment or ad-hoc rules; count is always the full match count. */
export async function evaluateSegment(
  organizationId: number,
  actor: LeadManagementActor,
  input: { segmentId?: number; rules?: unknown; matchType?: unknown; limit?: number; offset?: number }
) {
  let rules: SegmentRule[];
  let matchType: 'all' | 'any' = input.matchType === 'any' ? 'any' : 'all';
  let segment: LeadSegment | null = null;
  if (input.segmentId != null) {
    segment = await getLeadSegment(organizationId, Number(input.segmentId));
    if (!segment) throw notFound('Segment');
    rules = segment.rules ?? [];
    matchType = segment.matchType;
  } else {
    rules = validateSegmentRules(input.rules ?? []);
  }
  const [visible, ctxData] = await Promise.all([
    loadVisibleLeads(organizationId, actor),
    loadSegmentContext(organizationId),
  ]);
  const matched = evaluateOverLeads(visible.leads, rules, matchType, ctxData);
  const limit = Math.min(Math.max(Number(input.limit ?? 100) || 0, 0), 1000);
  const offset = Math.max(Number(input.offset ?? 0) || 0, 0);
  return {
    segment: segment ? publicSegment(segment, matched.length) : null,
    matchType,
    rules,
    count: matched.length,
    scannedLeads: visible.leads.length,
    truncated: visible.truncated,
    countScope: 'leads_visible_to_actor' as const,
    leads: matched.slice(offset, offset + limit).map(leadSummary),
    limit,
    offset,
  };
}

function publicView(view: LeadSavedView, count: number | null, actor: LeadManagementActor) {
  return {
    id: view.id, name: view.name, visibility: view.visibility,
    ownerUserId: view.ownerUserId, isOwner: view.ownerUserId === actor.userId,
    segmentId: view.segmentId, filters: view.filters ?? {},
    columns: view.columns ?? [], sort: view.sort ?? {},
    isDefault: view.isDefault, isSmartList: view.segmentId != null, count,
    createdAt: view.createdAt?.toISOString() ?? null,
    updatedAt: view.updatedAt?.toISOString() ?? null,
  };
}

const viewVisibleTo = (view: LeadSavedView, actor: LeadManagementActor) =>
  view.visibility === 'org' || view.ownerUserId === actor.userId;

export async function listSavedViews(organizationId: number, actor: LeadManagementActor) {
  const { data, storeAvailable } = await readDegrading(async () => {
    const [views, segments, visible, ctxData] = await Promise.all([
      listLeadSavedViews(organizationId),
      listLeadSegments(organizationId),
      loadVisibleLeads(organizationId, actor),
      loadSegmentContext(organizationId),
    ]);
    const segmentById = new Map(segments.map((s) => [s.id!, s]));
    return views
      .filter((v) => viewVisibleTo(v, actor))
      .map((v) => {
        const segment = v.segmentId != null ? segmentById.get(v.segmentId) : undefined;
        const count = segment
          ? evaluateOverLeads(visible.leads, segment.rules ?? [], segment.matchType, ctxData).length
          : null;
        return publicView(v, count, actor);
      });
  }, [] as ReturnType<typeof publicView>[]);
  return { views: data, storeAvailable, countScope: 'leads_visible_to_actor' as const };
}

async function parseViewInput(
  organizationId: number, input: any, existing?: LeadSavedView
): Promise<Omit<LeadSavedView, 'id' | 'organizationId' | 'ownerUserId' | 'createdAt' | 'updatedAt'>> {
  const name = String(input?.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 120) throw bad('View name is required (max 120 characters)');
  const visibility = String(input?.visibility ?? existing?.visibility ?? 'private');
  if (visibility !== 'private' && visibility !== 'org') {
    throw bad('visibility must be "private" or "org"');
  }
  let segmentId: number | null = existing?.segmentId ?? null;
  if (input?.segmentId !== undefined) {
    segmentId = input.segmentId === null ? null : Number(input.segmentId);
    if (segmentId !== null) {
      if (!Number.isInteger(segmentId) || segmentId <= 0) throw bad('segmentId must be a positive id or null');
      const segment = await getLeadSegment(organizationId, segmentId);
      if (!segment) throw notFound('Segment');
    }
  }
  const plainObject = (value: unknown, fallback: any, label: string) => {
    if (value === undefined) return fallback;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad(`${label} must be an object`);
    return value;
  };
  let columns: string[] = existing?.columns ?? [];
  if (input?.columns !== undefined) {
    if (!Array.isArray(input.columns) || input.columns.some((c: any) => typeof c !== 'string')) {
      throw bad('columns must be a list of column names');
    }
    columns = (input.columns as string[]).slice(0, 50);
  }
  return {
    name,
    visibility: visibility as 'private' | 'org',
    segmentId,
    filters: plainObject(input?.filters, existing?.filters ?? {}, 'filters'),
    columns,
    sort: plainObject(input?.sort, existing?.sort ?? {}, 'sort'),
    isDefault: input?.isDefault !== undefined ? Boolean(input.isDefault) : existing?.isDefault ?? false,
  };
}

export async function createSavedView(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, input: any
) {
  const parsed = await parseViewInput(organizationId, input);
  const created = await insertLeadSavedView({
    id: null, organizationId, ownerUserId: actor.userId, ...parsed,
    createdAt: null, updatedAt: null,
  });
  await audit(organizationId, actor, ctx, {
    action: 'lead.saved_view.create', resourceType: 'lead_saved_view',
    resourceId: String(created!.id),
    newData: { name: parsed.name, visibility: parsed.visibility, segmentId: parsed.segmentId },
  });
  return { view: publicView(created!, null, actor) };
}

async function requireEditableView(
  organizationId: number, actor: LeadManagementActor, id: number, canManage: boolean
) {
  const view = await getLeadSavedView(organizationId, id);
  if (!view || !viewVisibleTo(view, actor)) throw notFound('Saved view');
  if (view.ownerUserId !== actor.userId && !canManage) {
    throw new LeadManagementError('PERMISSION_DENIED', 403, 'Only the view owner or a lead manager can change this view');
  }
  return view;
}

export async function updateSavedView(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  id: number, input: any, canManage: boolean
) {
  const existing = await requireEditableView(organizationId, actor, id, canManage);
  const parsed = await parseViewInput(organizationId, input, existing);
  const updated = await updateLeadSavedView(organizationId, id, parsed);
  if (!updated) throw notFound('Saved view');
  await audit(organizationId, actor, ctx, {
    action: 'lead.saved_view.update', resourceType: 'lead_saved_view', resourceId: String(id),
    newData: { name: updated.name, visibility: updated.visibility, segmentId: updated.segmentId },
  });
  return { view: publicView(updated, null, actor) };
}

export async function deleteSavedView(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  id: number, canManage: boolean
) {
  const existing = await requireEditableView(organizationId, actor, id, canManage);
  await deleteLeadSavedView(organizationId, id);
  await audit(organizationId, actor, ctx, {
    action: 'lead.saved_view.delete', resourceType: 'lead_saved_view', resourceId: String(id),
    previousData: { name: existing.name },
  });
  return { deleted: true };
}

export async function getSavedViewLeads(
  organizationId: number, actor: LeadManagementActor, id: number,
  opts: { limit?: number; offset?: number } = {}
) {
  const view = await getLeadSavedView(organizationId, id);
  if (!view || !viewVisibleTo(view, actor)) throw notFound('Saved view');
  if (view.segmentId == null) {
    // A plain saved view carries filters for the leads table; it has no
    // server-side lead set of its own. Say so instead of inventing one.
    return {
      view: publicView(view, null, actor),
      count: null,
      leads: [],
      note: 'This saved view has no segment, so it has no server-side lead set; apply its filters in the leads table.',
    };
  }
  const evaluated = await evaluateSegment(organizationId, actor, {
    segmentId: view.segmentId, limit: opts.limit, offset: opts.offset,
  });
  return { view: publicView(view, evaluated.count, actor), ...evaluated };
}

// ---------------------------------------------------------------------------
// MCA-032: pipelines + stages
// ---------------------------------------------------------------------------

function publicStage(stage: PipelineStage, leadCount: number | null) {
  return {
    id: stage.id, pipelineId: stage.pipelineId, name: stage.name,
    stageKey: stage.stageKey, sortOrder: stage.sortOrder, color: stage.color,
    probability: stage.probability, isWon: stage.isWon, isLost: stage.isLost,
    isTerminal: stage.isTerminal, slaHours: stage.slaHours,
    legacyStageName: stage.legacyStageName, archived: Boolean(stage.archivedAt),
    leadCount,
  };
}

function publicPipeline(
  pipeline: Pipeline,
  stages: ReturnType<typeof publicStage>[],
  persisted = true
) {
  return {
    id: pipeline.id, name: pipeline.name, slug: pipeline.slug,
    description: pipeline.description, isDefault: pipeline.isDefault,
    sortOrder: pipeline.sortOrder, archived: Boolean(pipeline.archivedAt),
    persisted, stages,
    totalLeads: stages.reduce((sum, s) => sum + (s.leadCount ?? 0), 0),
  };
}

/** Virtual default pipeline for pre-migration reads (not persisted). */
function virtualDefaultPipeline(leads: NormalizedLead[]) {
  const pipeline: Pipeline = {
    id: null, organizationId: 0, name: 'Default Pipeline', slug: 'default',
    description: 'Existing lead stages (migration 0012 not applied yet, so this pipeline is not persisted).',
    isDefault: true, sortOrder: 0, createdByUserId: null, archivedAt: null,
    createdAt: null, updatedAt: null,
  };
  const stages = DEFAULT_PIPELINE_STAGES.map((s, i) => {
    const stage: PipelineStage = {
      id: null, organizationId: 0, pipelineId: 0, name: s.name,
      stageKey: slugify(s.name, '_'), sortOrder: i, color: null,
      probability: s.probability, isWon: Boolean(s.isWon), isLost: Boolean(s.isLost),
      isTerminal: Boolean(s.isTerminal), slaHours: s.slaHours,
      legacyStageName: s.name, archivedAt: null, createdAt: null, updatedAt: null,
    };
    return publicStage(stage, leads.filter((l) => l.pipelineStage === s.name).length);
  });
  return publicPipeline(pipeline, stages, false);
}

/**
 * Lazily seed the org's default pipeline (stages mirror lead_status).
 * Idempotent: slug/stage-key conflicts return the existing rows.
 * Throws LeadManagementStoreUnavailableError pre-migration.
 */
export async function ensureDefaultPipeline(organizationId: number): Promise<Pipeline> {
  const pipelines = await listPipelines(organizationId);
  let def = pipelines.find((p) => p.isDefault && !p.archivedAt);
  if (!def) {
    def = (await insertPipeline({
      id: null, organizationId, name: 'Default Pipeline', slug: 'default',
      description: 'Existing lead stages; moving a lead here syncs its lead status.',
      isDefault: true, sortOrder: 0, createdByUserId: null, archivedAt: null,
      createdAt: null, updatedAt: null,
    })) ?? undefined;
    if (!def) {
      // Slug existed but was not the live default (archived/renamed):
      // revive it as the default rather than failing every read.
      const existing = (await listPipelines(organizationId)).find((p) => p.slug === 'default');
      if (!existing) throw conflict('Could not create the default pipeline', 'PIPELINE_SEED_FAILED');
      def = (await updatePipeline(organizationId, existing.id!, {
        isDefault: true, archivedAt: null,
      })) ?? existing;
    }
  }
  const stages = await listPipelineStages(organizationId);
  const mine = stages.filter((s) => s.pipelineId === def!.id);
  for (const [i, s] of DEFAULT_PIPELINE_STAGES.entries()) {
    const key = slugify(s.name, '_');
    if (mine.some((stage) => stage.stageKey === key)) continue;
    await insertPipelineStage({
      id: null, organizationId, pipelineId: def.id!, name: s.name, stageKey: key,
      sortOrder: i, color: null, probability: s.probability,
      isWon: Boolean(s.isWon), isLost: Boolean(s.isLost),
      isTerminal: Boolean(s.isTerminal), slaHours: s.slaHours,
      legacyStageName: s.name, archivedAt: null, createdAt: null, updatedAt: null,
    });
  }
  return def;
}

async function pipelineCounts(
  organizationId: number,
  actor: LeadManagementActor,
  pipelines: Pipeline[],
  stages: PipelineStage[]
) {
  const [assignments, visible] = await Promise.all([
    listLeadPipelineAssignments(organizationId),
    loadVisibleLeads(organizationId, actor),
  ]);
  const visibleIds = new Set(visible.leads.map((l) => l.id));
  const assignmentByLead = new Map(
    assignments.filter((a) => visibleIds.has(a.leadId)).map((a) => [a.leadId, a])
  );
  const stageCounts = new Map<number, number>();
  const def = pipelines.find((p) => p.isDefault && !p.archivedAt);
  const defaultStages = def ? stages.filter((s) => s.pipelineId === def.id && !s.archivedAt) : [];
  let implicitDefault = 0;
  let unmappedStage = 0;
  for (const lead of visible.leads) {
    const assignment = assignmentByLead.get(lead.id);
    if (assignment) {
      stageCounts.set(assignment.stageId, (stageCounts.get(assignment.stageId) ?? 0) + 1);
    } else if (def) {
      // Implicit default-pipeline membership via lead_status.
      const stage = defaultStages.find(
        (s) => (s.legacyStageName || s.name) === lead.pipelineStage
      );
      if (stage) {
        stageCounts.set(stage.id!, (stageCounts.get(stage.id!) ?? 0) + 1);
        implicitDefault++;
      } else {
        unmappedStage++;
      }
    }
  }
  return { stageCounts, visible, implicitDefault, unmappedStage };
}

export async function listPipelinesWithStages(
  organizationId: number, actor: LeadManagementActor, includeArchived = false
) {
  try {
    await ensureDefaultPipeline(organizationId);
  } catch (err: any) {
    if (isStoreDown(err)) {
      const visible = await loadVisibleLeads(organizationId, actor);
      return {
        pipelines: [virtualDefaultPipeline(visible.leads)],
        storeAvailable: false,
        countScope: 'leads_visible_to_actor' as const,
        implicitDefaultLeads: visible.leads.length,
        unmappedStageLeads: visible.leads.filter(
          (l) => !DEFAULT_PIPELINE_STAGES.some((s) => s.name === l.pipelineStage)
        ).length,
        truncated: visible.truncated,
      };
    }
    throw err;
  }
  const [pipelines, stages] = await Promise.all([
    listPipelines(organizationId),
    listPipelineStages(organizationId),
  ]);
  const counts = await pipelineCounts(organizationId, actor, pipelines, stages);
  return {
    pipelines: pipelines
      .filter((p) => includeArchived || !p.archivedAt)
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.sortOrder - b.sortOrder || (a.id ?? 0) - (b.id ?? 0))
      .map((p) =>
        publicPipeline(
          p,
          stages
            .filter((s) => s.pipelineId === p.id && (includeArchived || !s.archivedAt))
            .sort((a, b) => a.sortOrder - b.sortOrder || (a.id ?? 0) - (b.id ?? 0))
            .map((s) => publicStage(s, counts.stageCounts.get(s.id!) ?? 0))
        )
      ),
    storeAvailable: true,
    countScope: 'leads_visible_to_actor' as const,
    implicitDefaultLeads: counts.implicitDefault,
    unmappedStageLeads: counts.unmappedStage,
    truncated: counts.visible.truncated,
  };
}

function parseStageInput(input: any, existing?: PipelineStage) {
  const name = String(input?.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 80) throw bad('Stage name is required (max 80 characters)');
  const probability = input?.probability !== undefined
    ? (input.probability === null ? null : Number(input.probability))
    : existing?.probability ?? null;
  if (probability !== null && (!Number.isInteger(probability) || probability < 0 || probability > 100)) {
    throw bad('probability must be an integer 0-100 or null');
  }
  const slaHours = input?.slaHours !== undefined
    ? (input.slaHours === null ? null : Number(input.slaHours))
    : existing?.slaHours ?? null;
  if (slaHours !== null && (!Number.isInteger(slaHours) || slaHours <= 0 || slaHours > 24 * 365)) {
    throw bad('slaHours must be a positive integer (hours) or null for no SLA');
  }
  const isTerminal = input?.isTerminal !== undefined ? Boolean(input.isTerminal) : existing?.isTerminal ?? false;
  return {
    name,
    sortOrder: input?.sortOrder !== undefined ? Number(input.sortOrder) || 0 : existing?.sortOrder ?? 0,
    color: input?.color !== undefined ? (input.color ? String(input.color).trim().slice(0, 32) : null) : existing?.color ?? null,
    probability,
    isWon: input?.isWon !== undefined ? Boolean(input.isWon) : existing?.isWon ?? false,
    isLost: input?.isLost !== undefined ? Boolean(input.isLost) : existing?.isLost ?? false,
    isTerminal,
    slaHours: isTerminal ? null : slaHours,
    legacyStageName: existing?.legacyStageName ?? null,
  };
}

export async function createPipeline(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, input: any
) {
  await ensureDefaultPipeline(organizationId);
  const name = String(input?.name || '').trim();
  if (!name || name.length > 120) throw bad('Pipeline name is required (max 120 characters)');
  const slug = slugify(String(input?.slug || name));
  if (!slug) throw bad('Pipeline name must contain letters or digits');
  const stageInputs: any[] = Array.isArray(input?.stages) ? input.stages : [];
  if (stageInputs.length > 50) throw bad('A pipeline may have at most 50 stages');
  const parsedStages = stageInputs.map((s, i) => ({
    ...parseStageInput({ sortOrder: i, ...s }),
    stageKey: slugify(String(s?.stageKey || s?.name || ''), '_'),
  }));
  if (parsedStages.some((s) => !s.stageKey)) throw bad('Every stage needs a name with letters or digits');
  if (new Set(parsedStages.map((s) => s.stageKey)).size !== parsedStages.length) {
    throw bad('Stage names/keys must be unique within a pipeline');
  }
  const created = await insertPipeline({
    id: null, organizationId, name, slug,
    description: input?.description ? String(input.description).trim().slice(0, 500) : null,
    isDefault: false,
    sortOrder: Number(input?.sortOrder) || 0,
    createdByUserId: actor.userId, archivedAt: null, createdAt: null, updatedAt: null,
  });
  if (!created) throw conflict(`A pipeline with slug "${slug}" already exists in this organisation`, 'PIPELINE_EXISTS');
  const stages: PipelineStage[] = [];
  for (const s of parsedStages) {
    const stage = await insertPipelineStage({
      id: null, organizationId, pipelineId: created.id!, ...s,
      legacyStageName: null, archivedAt: null, createdAt: null, updatedAt: null,
    });
    if (stage) stages.push(stage);
  }
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline.create', resourceType: 'pipeline', resourceId: String(created.id),
    newData: { name, slug, stageCount: stages.length },
  });
  return { pipeline: publicPipeline(created, stages.map((s) => publicStage(s, 0))) };
}

export async function updatePipelineById(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number, input: any
) {
  const existing = await getPipeline(organizationId, id);
  if (!existing) throw notFound('Pipeline');
  const patch: Partial<Pipeline> = {};
  if (input?.name !== undefined) {
    const name = String(input.name).trim();
    if (!name || name.length > 120) throw bad('Pipeline name is required (max 120 characters)');
    patch.name = name;
  }
  if (input?.description !== undefined) {
    patch.description = input.description ? String(input.description).trim().slice(0, 500) : null;
  }
  if (input?.sortOrder !== undefined) patch.sortOrder = Number(input.sortOrder) || 0;
  if (input?.archived !== undefined) {
    if (input.archived && existing.isDefault) {
      throw conflict('The default pipeline cannot be archived; make another pipeline default first', 'PIPELINE_IS_DEFAULT');
    }
    patch.archivedAt = input.archived ? new Date() : null;
  }
  if (input?.isDefault !== undefined) {
    if (!input.isDefault && existing.isDefault) {
      throw conflict('Make another pipeline default instead of unsetting this one', 'PIPELINE_IS_DEFAULT');
    }
    if (input.isDefault && !existing.isDefault) {
      if (existing.archivedAt || patch.archivedAt) throw bad('An archived pipeline cannot become the default');
      // Clear the previous default first (partial unique index).
      const pipelines = await listPipelines(organizationId);
      for (const p of pipelines.filter((x) => x.isDefault && !x.archivedAt && x.id !== id)) {
        await updatePipeline(organizationId, p.id!, { isDefault: false });
      }
      patch.isDefault = true;
    }
  }
  const updated = await updatePipeline(organizationId, id, patch);
  if (!updated) throw notFound('Pipeline');
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline.update', resourceType: 'pipeline', resourceId: String(id),
    previousData: { name: existing.name, isDefault: existing.isDefault, archived: Boolean(existing.archivedAt) },
    newData: { name: updated.name, isDefault: updated.isDefault, archived: Boolean(updated.archivedAt) },
  });
  const stages = (await listPipelineStages(organizationId))
    .filter((s) => s.pipelineId === id && !s.archivedAt)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  return { pipeline: publicPipeline(updated, stages.map((s) => publicStage(s, null))) };
}

export async function deletePipelineById(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number
) {
  const existing = await getPipeline(organizationId, id);
  if (!existing) throw notFound('Pipeline');
  if (existing.isDefault) {
    throw conflict('The default pipeline cannot be deleted', 'PIPELINE_IS_DEFAULT');
  }
  const assignments = await listLeadPipelineAssignments(organizationId);
  const inUse = assignments.filter((a) => a.pipelineId === id).length;
  if (inUse > 0) {
    throw conflict(
      `Pipeline has ${inUse} lead assignment(s); archive it instead of deleting`,
      'PIPELINE_IN_USE'
    );
  }
  await deletePipeline(organizationId, id); // stages cascade
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline.delete', resourceType: 'pipeline', resourceId: String(id),
    previousData: { name: existing.name, slug: existing.slug },
  });
  return { deleted: true };
}

export async function createStage(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  pipelineId: number, input: any
) {
  const pipeline = await getPipeline(organizationId, pipelineId);
  if (!pipeline) throw notFound('Pipeline');
  if (pipeline.archivedAt) throw bad('Pipeline is archived');
  const parsed = parseStageInput(input);
  const stageKey = slugify(String(input?.stageKey || parsed.name), '_');
  if (!stageKey) throw bad('Stage name must contain letters or digits');
  const stages = (await listPipelineStages(organizationId)).filter((s) => s.pipelineId === pipelineId);
  const created = await insertPipelineStage({
    id: null, organizationId, pipelineId, ...parsed, stageKey,
    sortOrder: input?.sortOrder !== undefined ? parsed.sortOrder : stages.length,
    legacyStageName: null, archivedAt: null, createdAt: null, updatedAt: null,
  });
  if (!created) throw conflict(`Stage key "${stageKey}" already exists in this pipeline`, 'STAGE_EXISTS');
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline_stage.create', resourceType: 'pipeline_stage',
    resourceId: String(created.id), newData: { pipelineId, name: parsed.name, stageKey },
  });
  return { stage: publicStage(created, 0) };
}

export async function updateStage(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  pipelineId: number, stageId: number, input: any
) {
  const stage = await getPipelineStage(organizationId, stageId);
  if (!stage || stage.pipelineId !== pipelineId) throw notFound('Pipeline stage');
  const parsed = parseStageInput(input, stage);
  const patch: Partial<PipelineStage> = { ...parsed, legacyStageName: stage.legacyStageName };
  if (input?.archived !== undefined) patch.archivedAt = input.archived ? new Date() : null;
  const updated = await updatePipelineStage(organizationId, stageId, patch);
  if (!updated) throw notFound('Pipeline stage');
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline_stage.update', resourceType: 'pipeline_stage',
    resourceId: String(stageId),
    previousData: { name: stage.name, slaHours: stage.slaHours, archived: Boolean(stage.archivedAt) },
    newData: { name: updated.name, slaHours: updated.slaHours, archived: Boolean(updated.archivedAt) },
  });
  return { stage: publicStage(updated, null) };
}

export async function reorderStages(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  pipelineId: number, stageIds: unknown
) {
  const pipeline = await getPipeline(organizationId, pipelineId);
  if (!pipeline) throw notFound('Pipeline');
  if (!Array.isArray(stageIds) || stageIds.some((n) => !Number.isInteger(Number(n)))) {
    throw bad('stageIds must be a list of stage ids in the new order');
  }
  const stages = (await listPipelineStages(organizationId))
    .filter((s) => s.pipelineId === pipelineId && !s.archivedAt);
  const wanted = stageIds.map(Number);
  if (wanted.length !== stages.length || new Set(wanted).size !== wanted.length ||
      wanted.some((id) => !stages.some((s) => s.id === id))) {
    throw bad('stageIds must list every live stage of this pipeline exactly once');
  }
  for (const [i, id] of wanted.entries()) {
    await updatePipelineStage(organizationId, id, { sortOrder: i });
  }
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline_stage.reorder', resourceType: 'pipeline',
    resourceId: String(pipelineId), newData: { stageIds: wanted },
  });
  const fresh = (await listPipelineStages(organizationId))
    .filter((s) => s.pipelineId === pipelineId && !s.archivedAt)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  return { stages: fresh.map((s) => publicStage(s, null)) };
}

export async function deleteStage(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  pipelineId: number, stageId: number, reassignToStageId?: number | null
) {
  const stage = await getPipelineStage(organizationId, stageId);
  if (!stage || stage.pipelineId !== pipelineId) throw notFound('Pipeline stage');
  const assignments = (await listLeadPipelineAssignments(organizationId))
    .filter((a) => a.stageId === stageId);
  let reassigned = 0;
  if (assignments.length > 0) {
    if (!reassignToStageId) {
      throw conflict(
        `Stage has ${assignments.length} lead(s); pass reassignToStageId to move them first`,
        'STAGE_IN_USE'
      );
    }
    const target = await getPipelineStage(organizationId, reassignToStageId);
    if (!target || target.pipelineId !== pipelineId || target.id === stageId || target.archivedAt) {
      throw bad('reassignToStageId must be another live stage of the same pipeline');
    }
    const now = new Date();
    for (const a of assignments) {
      await updateLeadPipelineAssignment(organizationId, a.id!, {
        stageId: target.id!, enteredStageAt: now,
        slaDueAt: slaDueAtFor(target, now), slaBreachedAt: null,
        escalatedAt: null, escalationLevel: 0,
      });
      reassigned++;
    }
  }
  await deletePipelineStage(organizationId, stageId);
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline_stage.delete', resourceType: 'pipeline_stage',
    resourceId: String(stageId),
    previousData: { pipelineId, name: stage.name, reassigned },
  });
  return { deleted: true, reassigned };
}

// ---------------------------------------------------------------------------
// MCA-032: lead pipeline assignment + SLA
// ---------------------------------------------------------------------------

function publicAssignment(
  assignment: LeadPipelineAssignment,
  pipeline: Pipeline | null,
  stage: PipelineStage | null,
  implicit = false,
  now = new Date()
) {
  const sla = slaStateFor(assignment, stage, now);
  return {
    id: assignment.id, leadId: assignment.leadId,
    pipelineId: assignment.pipelineId, pipelineName: pipeline?.name ?? null,
    isDefaultPipeline: Boolean(pipeline?.isDefault),
    stageId: assignment.stageId, stageName: stage?.name ?? null,
    stageKey: stage?.stageKey ?? null,
    enteredStageAt: assignment.enteredStageAt?.toISOString() ?? null,
    sla: {
      state: sla.state, dueAt: sla.dueAt,
      hoursRemaining: sla.hoursRemaining == null ? null : Math.round(sla.hoursRemaining * 10) / 10,
      slaHours: stage?.slaHours ?? null,
      breachedAt: assignment.slaBreachedAt?.toISOString() ?? null,
      escalatedAt: assignment.escalatedAt?.toISOString() ?? null,
      escalationLevel: assignment.escalationLevel,
    },
    implicit,
    persisted: !implicit,
  };
}

export async function getLeadPipeline(
  organizationId: number, actor: LeadManagementActor, leadIdentifier: string | number
) {
  const lead = await requireVisibleLead(organizationId, actor, leadIdentifier);
  const { data, storeAvailable } = await readDegrading(async () => {
    const def = await ensureDefaultPipeline(organizationId);
    const [assignment, pipelines, stages] = await Promise.all([
      getLeadPipelineAssignment(organizationId, lead.id),
      listPipelines(organizationId),
      listPipelineStages(organizationId),
    ]);
    if (assignment) {
      return publicAssignment(
        assignment,
        pipelines.find((p) => p.id === assignment.pipelineId) ?? null,
        stages.find((s) => s.id === assignment.stageId) ?? null
      );
    }
    const stage = stages.find(
      (s) => s.pipelineId === def.id && !s.archivedAt &&
        (s.legacyStageName || s.name) === lead.pipelineStage
    ) ?? null;
    return publicAssignment(
      {
        id: null, organizationId, leadId: lead.id, pipelineId: def.id!,
        stageId: stage?.id ?? 0, enteredStageAt: lead.updatedAt ?? new Date(),
        slaDueAt: null, slaBreachedAt: null, escalatedAt: null, escalationLevel: 0,
        assignedByUserId: null, createdAt: null, updatedAt: null,
      },
      def, stage, true
    );
  }, null as ReturnType<typeof publicAssignment> | null);
  return {
    lead: leadSummary(lead),
    assignment: data,
    storeAvailable,
    note: storeAvailable
      ? undefined
      : 'Migration 0012 not applied: lead is in the existing stage flow only; no pipeline assignment is persisted.',
  };
}

export async function assignLeadToPipeline(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  leadIdentifier: string | number, input: { pipelineId?: unknown; stageId?: unknown }
) {
  const lead = await requireVisibleLead(organizationId, actor, leadIdentifier);
  await ensureDefaultPipeline(organizationId);
  const pipelineId = Number(input.pipelineId);
  const stageId = Number(input.stageId);
  if (!Number.isInteger(pipelineId) || !Number.isInteger(stageId)) {
    throw bad('pipelineId and stageId are required');
  }
  const pipeline = await getPipeline(organizationId, pipelineId);
  if (!pipeline) throw notFound('Pipeline');
  if (pipeline.archivedAt) throw bad('Pipeline is archived');
  const stage = await getPipelineStage(organizationId, stageId);
  if (!stage || stage.pipelineId !== pipelineId) throw notFound('Pipeline stage');
  if (stage.archivedAt) throw bad('Stage is archived');

  const previous = await getLeadPipelineAssignment(organizationId, lead.id);
  const now = new Date();
  const saved = await upsertLeadPipelineAssignment({
    id: previous?.id ?? null, organizationId, leadId: lead.id,
    pipelineId, stageId, enteredStageAt: now,
    slaDueAt: slaDueAtFor(stage, now),
    slaBreachedAt: null, escalatedAt: null, escalationLevel: 0,
    assignedByUserId: actor.userId,
    createdAt: previous?.createdAt ?? null, updatedAt: null,
  });
  // Default pipeline syncs the legacy stage of record; other pipelines
  // deliberately leave leads.lead_status untouched.
  let legacyStageSynced: string | null = null;
  if (pipeline.isDefault && stage.legacyStageName && stage.legacyStageName !== lead.pipelineStage) {
    await updateDbLead(lead.id, { pipeline_stage: stage.legacyStageName });
    legacyStageSynced = stage.legacyStageName;
  }
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline.assign', resourceType: 'lead', resourceId: String(lead.id),
    previousData: previous
      ? { pipelineId: previous.pipelineId, stageId: previous.stageId }
      : { implicitDefaultStage: lead.pipelineStage },
    newData: { pipelineId, stageId, stageName: stage.name, legacyStageSynced },
  });
  return {
    lead: leadSummary(lead),
    assignment: publicAssignment(saved!, pipeline, stage, false, now),
    legacyStageSynced,
  };
}

export async function removeLeadPipelineAssignment(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  leadIdentifier: string | number
) {
  const lead = await requireVisibleLead(organizationId, actor, leadIdentifier);
  const removed = await deleteLeadPipelineAssignment(organizationId, lead.id);
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline.unassign', resourceType: 'lead', resourceId: String(lead.id),
    newData: { removed, fallsBackTo: 'implicit default pipeline via lead_status' },
  });
  return { removed: removed > 0, ...(await getLeadPipeline(organizationId, actor, lead.id)) };
}

/** Board: stage counts + lead summaries for one pipeline. */
export async function pipelineBoard(
  organizationId: number, actor: LeadManagementActor, pipelineId: number, perStageLimit = 50
) {
  const listing = await listPipelinesWithStages(organizationId, actor);
  const pipeline = listing.pipelines.find((p) => p.id === pipelineId);
  if (!pipeline) throw notFound('Pipeline');
  const [assignments, visible] = await Promise.all([
    readDegrading(() => listLeadPipelineAssignments(organizationId), [] as LeadPipelineAssignment[]),
    loadVisibleLeads(organizationId, actor),
  ]);
  const leadById = new Map(visible.leads.map((l) => [l.id, l]));
  const assignmentByLead = new Map(assignments.data.map((a) => [a.leadId, a]));
  const limit = Math.min(Math.max(perStageLimit || 50, 0), 500);
  const columns = pipeline.stages.map((stage) => {
    const leadsInStage = visible.leads.filter((lead) => {
      const a = assignmentByLead.get(lead.id);
      if (a) return a.pipelineId === pipelineId && a.stageId === stage.id;
      return pipeline.isDefault &&
        (stage.legacyStageName || stage.name) === lead.pipelineStage;
    });
    return {
      stage,
      count: leadsInStage.length,
      leads: leadsInStage.slice(0, limit).map((lead) => ({
        ...leadSummary(lead),
        implicit: !assignmentByLead.has(lead.id),
      })),
      truncated: leadsInStage.length > limit,
    };
  });
  return {
    pipeline: { id: pipeline.id, name: pipeline.name, isDefault: pipeline.isDefault, persisted: pipeline.persisted },
    columns,
    totalLeads: columns.reduce((sum, c) => sum + c.count, 0),
    storeAvailable: listing.storeAvailable,
    countScope: 'leads_visible_to_actor' as const,
    truncated: visible.truncated,
    _leadCount: leadById.size,
  };
}

export async function listSlaAssignments(
  organizationId: number, actor: LeadManagementActor,
  opts: { state?: string; now?: Date } = {}
) {
  const now = opts.now ?? new Date();
  const { data, storeAvailable } = await readDegrading(async () => {
    const [assignments, pipelines, stages, visible] = await Promise.all([
      listLeadPipelineAssignments(organizationId),
      listPipelines(organizationId),
      listPipelineStages(organizationId),
      loadVisibleLeads(organizationId, actor),
    ]);
    const leadById = new Map(visible.leads.map((l) => [l.id, l]));
    return assignments
      .filter((a) => leadById.has(a.leadId))
      .map((a) => ({
        lead: leadSummary(leadById.get(a.leadId)!),
        assignment: publicAssignment(
          a,
          pipelines.find((p) => p.id === a.pipelineId) ?? null,
          stages.find((s) => s.id === a.stageId) ?? null,
          false, now
        ),
      }))
      .filter((row) => !opts.state || row.assignment.sla.state === opts.state)
      .sort((a, b) => (a.assignment.sla.hoursRemaining ?? 1e9) - (b.assignment.sla.hoursRemaining ?? 1e9));
  }, [] as any[]);
  const byState: Record<string, number> = {};
  for (const row of data) byState[row.assignment.sla.state] = (byState[row.assignment.sla.state] ?? 0) + 1;
  return {
    items: data, byState, storeAvailable,
    countScope: 'leads_visible_to_actor' as const,
    note: 'Only explicit pipeline assignments carry SLA timers; implicit default-pipeline leads have no timer until assigned.',
  };
}

/**
 * Escalation sweep: flag breached assignments (level +1, at most once
 * per 24h per lead). Flags + audit only — no notification is sent.
 */
export async function escalateSlaBreaches(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, now = new Date()
) {
  const [assignments, stages] = await Promise.all([
    listLeadPipelineAssignments(organizationId),
    listPipelineStages(organizationId),
  ]);
  const stageById = new Map(stages.map((s) => [s.id!, s]));
  const escalated: Array<{ leadId: number; stageId: number; escalationLevel: number; slaDueAt: string }> = [];
  let alreadyEscalated = 0;
  for (const a of assignments) {
    const stage = stageById.get(a.stageId) ?? null;
    const sla = slaStateFor(a, stage, now);
    if (sla.state !== 'breached' && sla.state !== 'escalated') continue;
    const lastEscalation = a.escalatedAt ? new Date(a.escalatedAt).getTime() : null;
    if (lastEscalation !== null && now.getTime() - lastEscalation < 24 * 3_600_000) {
      alreadyEscalated++;
      continue;
    }
    const level = (a.escalationLevel ?? 0) + 1;
    await updateLeadPipelineAssignment(organizationId, a.id!, {
      slaBreachedAt: a.slaBreachedAt ?? now,
      escalatedAt: now,
      escalationLevel: level,
    });
    escalated.push({
      leadId: a.leadId, stageId: a.stageId, escalationLevel: level,
      slaDueAt: new Date(a.slaDueAt!).toISOString(),
    });
  }
  await audit(organizationId, actor, ctx, {
    action: 'lead.pipeline.sla_escalate', resourceType: 'pipeline',
    resourceId: String(organizationId),
    newData: { escalatedCount: escalated.length, alreadyEscalated, leadIds: escalated.map((e) => e.leadId) },
  });
  return {
    escalated, escalatedCount: escalated.length, alreadyEscalated,
    notificationSent: false,
    note: 'Escalation flags + audit entries only; no email/notification handler is wired in this batch.',
  };
}

// ---------------------------------------------------------------------------
// MCA-032: assignment rules (round-robin + territory)
// ---------------------------------------------------------------------------

function publicRule(rule: AssignmentRule) {
  return {
    id: rule.id, name: rule.name, ruleType: rule.ruleType,
    priority: rule.priority, isActive: rule.isActive,
    matchCriteria: rule.matchCriteria ?? {},
    assigneeUserIds: rule.assigneeUserIds ?? [],
    lastAssignedUserId: rule.lastAssignedUserId,
    lastAssignedAt: rule.lastAssignedAt?.toISOString() ?? null,
    archived: Boolean(rule.archivedAt),
    createdAt: rule.createdAt?.toISOString() ?? null,
    updatedAt: rule.updatedAt?.toISOString() ?? null,
  };
}

export async function listRules(organizationId: number, includeArchived = false) {
  const { data, storeAvailable } = await readDegrading(async () => {
    const rules = await listAssignmentRules(organizationId);
    return rules
      .filter((r) => includeArchived || !r.archivedAt)
      .sort((a, b) => a.priority - b.priority || (a.id ?? 0) - (b.id ?? 0))
      .map(publicRule);
  }, [] as ReturnType<typeof publicRule>[]);
  return { rules: data, storeAvailable };
}

async function parseRuleInput(
  organizationId: number, input: any, existing?: AssignmentRule
) {
  const name = String(input?.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 120) throw bad('Rule name is required (max 120 characters)');
  const ruleType = String(input?.ruleType ?? existing?.ruleType ?? 'round_robin');
  if (ruleType !== 'round_robin' && ruleType !== 'territory') {
    throw bad('ruleType must be "round_robin" or "territory"');
  }
  const priority = input?.priority !== undefined ? Number(input.priority) : existing?.priority ?? 100;
  if (!Number.isInteger(priority) || priority < 0 || priority > 100_000) {
    throw bad('priority must be an integer >= 0 (lowest runs first)');
  }
  let matchCriteria: AssignmentMatchCriteria = existing?.matchCriteria ?? {};
  if (input?.matchCriteria !== undefined) {
    const raw = input.matchCriteria;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('matchCriteria must be an object');
    const allowed = ['states', 'cities', 'postalPrefixes', 'industries', 'niches', 'sources'] as const;
    matchCriteria = {};
    for (const key of allowed) {
      if (raw[key] === undefined) continue;
      if (!Array.isArray(raw[key]) || raw[key].some((v: any) => typeof v !== 'string')) {
        throw bad(`matchCriteria.${key} must be a list of strings`);
      }
      const values = [...new Set<string>(raw[key].map((v: string) => v.trim()).filter(Boolean))].slice(0, 100);
      if (values.length) matchCriteria[key] = values;
    }
    const unknown = Object.keys(raw).filter((k) => !(allowed as readonly string[]).includes(k));
    if (unknown.length) throw bad(`Unknown matchCriteria keys: ${unknown.join(', ')}`);
  }
  if (ruleType === 'territory' && Object.keys(matchCriteria).length === 0) {
    throw bad('A territory rule needs at least one match criterion (states, cities, postalPrefixes, industries, niches or sources)');
  }
  let assigneeUserIds: number[] = existing?.assigneeUserIds ?? [];
  if (input?.assigneeUserIds !== undefined) {
    if (!Array.isArray(input.assigneeUserIds)) throw bad('assigneeUserIds must be a list of user ids');
    assigneeUserIds = [...new Set<number>(input.assigneeUserIds.map(Number))];
    if (assigneeUserIds.some((n) => !Number.isInteger(n) || n <= 0)) {
      throw bad('assigneeUserIds must be positive user ids');
    }
  }
  if (assigneeUserIds.length === 0 || assigneeUserIds.length > 100) {
    throw bad('A rule needs 1-100 assignees');
  }
  const team = await listDbTeamUsers(organizationId);
  const byId = new Map(team.map((u) => [u.id, u]));
  const foreign = assigneeUserIds.filter((id) => !byId.has(id));
  if (foreign.length) throw bad(`Assignee user id(s) not in this organisation: ${foreign.join(', ')}`);
  const active = assigneeUserIds.filter(
    (id) => String(byId.get(id)!.status).trim().toLowerCase() === 'active'
  );
  if (active.length === 0) throw bad('At least one assignee must be an active member');
  return {
    name,
    ruleType: ruleType as 'round_robin' | 'territory',
    priority,
    isActive: input?.isActive !== undefined ? Boolean(input.isActive) : existing?.isActive ?? true,
    matchCriteria,
    assigneeUserIds,
  };
}

export async function createRule(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, input: any
) {
  const parsed = await parseRuleInput(organizationId, input);
  const created = await insertAssignmentRule({
    id: null, organizationId, ...parsed,
    lastAssignedUserId: null, lastAssignedAt: null,
    createdByUserId: actor.userId, archivedAt: null, createdAt: null, updatedAt: null,
  });
  await audit(organizationId, actor, ctx, {
    action: 'lead.assignment_rule.create', resourceType: 'assignment_rule',
    resourceId: String(created!.id),
    newData: { name: parsed.name, ruleType: parsed.ruleType, priority: parsed.priority, assigneeUserIds: parsed.assigneeUserIds },
  });
  return { rule: publicRule(created!) };
}

export async function updateRule(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number, input: any
) {
  const existing = await getAssignmentRule(organizationId, id);
  if (!existing) throw notFound('Assignment rule');
  const parsed = await parseRuleInput(organizationId, input, existing);
  const patch: Partial<AssignmentRule> = { ...parsed };
  if (input?.archived !== undefined) patch.archivedAt = input.archived ? new Date() : null;
  if (input?.resetCursor) {
    patch.lastAssignedUserId = null;
    patch.lastAssignedAt = null;
  }
  const updated = await updateAssignmentRule(organizationId, id, patch);
  if (!updated) throw notFound('Assignment rule');
  await audit(organizationId, actor, ctx, {
    action: 'lead.assignment_rule.update', resourceType: 'assignment_rule', resourceId: String(id),
    previousData: { name: existing.name, isActive: existing.isActive, archived: Boolean(existing.archivedAt) },
    newData: { name: updated.name, isActive: updated.isActive, archived: Boolean(updated.archivedAt) },
  });
  return { rule: publicRule(updated) };
}

export async function deleteRule(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number, hard = false
) {
  const existing = await getAssignmentRule(organizationId, id);
  if (!existing) throw notFound('Assignment rule');
  if (!hard) {
    const updated = await updateAssignmentRule(organizationId, id, { archivedAt: new Date(), isActive: false });
    await audit(organizationId, actor, ctx, {
      action: 'lead.assignment_rule.archive', resourceType: 'assignment_rule', resourceId: String(id),
    });
    return { rule: publicRule(updated!), archived: true, deleted: false };
  }
  await deleteAssignmentRule(organizationId, id);
  await audit(organizationId, actor, ctx, {
    action: 'lead.assignment_rule.delete', resourceType: 'assignment_rule', resourceId: String(id),
    previousData: { name: existing.name },
  });
  return { archived: false, deleted: true };
}

/**
 * Apply assignment rules to leads. First active matching rule (lowest
 * priority) wins; round-robin rotates from the persisted cursor,
 * territory rules rotate among their assignees the same way (a single
 * assignee is a fixed territory owner). Inactive/suspended assignees
 * are skipped. dryRun previews without persisting cursor or lead owner.
 */
export async function applyAssignmentRules(
  organizationId: number, actor: LeadManagementActor, ctx: LeadManagementCtx,
  input: { leadIds?: unknown; ruleId?: unknown; dryRun?: unknown }
) {
  const leadIds = Array.isArray(input.leadIds) ? input.leadIds : [];
  if (leadIds.length === 0 || leadIds.length > 500) throw bad('leadIds must list 1-500 leads');
  const dryRun = Boolean(input.dryRun);
  let rules = (await listAssignmentRules(organizationId))
    .filter((r) => r.isActive && !r.archivedAt)
    .sort((a, b) => a.priority - b.priority || (a.id ?? 0) - (b.id ?? 0));
  if (input.ruleId != null) {
    const forced = await getAssignmentRule(organizationId, Number(input.ruleId));
    if (!forced) throw notFound('Assignment rule');
    if (!forced.isActive || forced.archivedAt) throw bad('Assignment rule is inactive or archived');
    rules = [forced];
  }
  if (rules.length === 0) {
    throw conflict('No active assignment rules in this organisation', 'NO_ASSIGNMENT_RULES');
  }
  const team = await listDbTeamUsers(organizationId);
  const activeIds = new Set(
    team.filter((u) => String(u.status).trim().toLowerCase() === 'active').map((u) => u.id)
  );
  const userById = new Map(team.map((u) => [u.id, u]));
  // Working cursors so a batch rotates even in dry-run / before persist.
  const cursors = new Map(rules.map((r) => [r.id!, r.lastAssignedUserId]));

  const results: any[] = [];
  for (const leadIdentifier of leadIds) {
    const lead = await requireVisibleLead(organizationId, actor, leadIdentifier as any);
    const rule = rules.find((r) => matchAssignmentCriteria(lead, r.matchCriteria));
    if (!rule) {
      results.push({ lead: leadSummary(lead), assigned: false, reason: 'no_matching_rule' });
      continue;
    }
    const assigneeId = pickRoundRobin(rule.assigneeUserIds ?? [], activeIds, cursors.get(rule.id!) ?? null);
    if (assigneeId == null) {
      results.push({
        lead: leadSummary(lead), assigned: false, reason: 'no_active_assignee',
        ruleId: rule.id, ruleName: rule.name,
      });
      continue;
    }
    cursors.set(rule.id!, assigneeId);
    const assignee = userById.get(assigneeId)!;
    if (!dryRun) {
      await updateDbLead(lead.id, {
        assigned_user: {
          id: assignee.id,
          firstName: assignee.displayName || assignee.firstName || assignee.email,
          role: assignee.role,
        },
      });
      await updateAssignmentRule(organizationId, rule.id!, {
        lastAssignedUserId: assigneeId, lastAssignedAt: new Date(),
      });
    }
    results.push({
      lead: leadSummary(lead), assigned: true, dryRun,
      ruleId: rule.id, ruleName: rule.name, ruleType: rule.ruleType,
      previousAssignedUserId: lead.assignedUserId,
      assignedUserId: assigneeId,
      assignedTo: assignee.displayName || assignee.email,
    });
  }
  if (!dryRun) {
    await audit(organizationId, actor, ctx, {
      action: 'lead.assignment_rule.apply', resourceType: 'assignment_rule',
      resourceId: rules.map((r) => r.id).join(','),
      newData: {
        assigned: results.filter((r) => r.assigned).map((r) => ({ leadId: r.lead.id, userId: r.assignedUserId, ruleId: r.ruleId })),
        unassigned: results.filter((r) => !r.assigned).map((r) => r.lead.id),
      },
    });
  }
  return {
    dryRun,
    assignedCount: results.filter((r) => r.assigned).length,
    unassignedCount: results.filter((r) => !r.assigned).length,
    results,
  };
}
