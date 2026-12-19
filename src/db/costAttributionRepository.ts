/**
 * AI cost ledger / budgets / model routing / PII redaction policy /
 * attribution report repositories (Sprint 6 batch A, MCA-044/051).
 *
 * Same pattern as callingRepository / leadManagementRepository: every
 * query is organisation-scoped (organization_id in every WHERE /
 * INSERT); migration 0014 (Batch D) adds FORCE RLS as the backstop.
 * In-memory mirrors keep tests/dev (no DB) on identical semantics.
 * Pre-migration (0014 not applied) DB access fails with a coded 503 —
 * never fabricated state; the service layer decides which reads
 * degrade to empty (storeAvailable=false) and mutations fail closed.
 *
 * Money columns are numeric in Postgres and plain numbers here;
 * NULL cost means "rate not configured" — never an estimate.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import { isMissingTableOrColumnError } from './sprint2Repository.js';

export class CostAttributionStoreUnavailableError extends Error {
  code = 'COST_ATTRIBUTION_STORE_UNAVAILABLE';
  httpStatus = 503;
  constructor(
    message = 'AI cost / attribution storage is not available yet (database migration 0014 not applied)'
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface AiCostEntry {
  id: number | null;
  organizationId: number;
  periodKey: string; // YYYY-MM (UTC), matches usage_records.period_key
  metric: string; // usage metric: sms_segment | ai_call_minute | ai_tokens | email_sent
  /** Provider/model/agent as reported in usage metadata; NULL = unreported, never guessed. */
  provider: string | null;
  model: string | null;
  agentKey: string | null;
  quantity: number;
  unit: string; // segments | minutes | tokens | emails
  /** Operator-configured unit rate (env COST_PER_*_USD); NULL = unconfigured. */
  unitRateUsd: number | null;
  /** quantity × unitRateUsd; NULL when the rate is unconfigured. */
  costUsd: number | null;
  currency: string; // 'USD'
  /** Source usage_records.id this entry was derived from (traceability). */
  usageRecordId: number | null;
  sourceType: string | null;
  sourceId: string | null;
  idempotencyKey: string | null;
  /** Where the rate came from, e.g. 'env:COST_PER_AI_TOKEN_USD' or 'unconfigured'. */
  rateSource: string;
  metadata: Record<string, unknown> | null;
  occurredAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type AiBudgetEnforcement = 'block_ai' | 'alert_only';

export interface AiBudget {
  id: number | null;
  organizationId: number;
  name: string;
  periodType: 'monthly';
  monthlyLimitUsd: number;
  /** Alert when spend reaches this percent of the limit (1..100). */
  alertThresholdPercent: number;
  /** block_ai pauses AI-spend actions at/over the limit; alert_only never blocks. */
  enforcement: AiBudgetEnforcement;
  isActive: boolean;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AiBudgetAlert {
  id: number | null;
  organizationId: number;
  budgetId: number;
  periodKey: string;
  thresholdPercent: number;
  spentUsd: number;
  limitUsd: number;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AiModelRoutingPolicy {
  id: number | null;
  organizationId: number;
  taskType: string; // sms_draft | sophia_eval | ai_call | summarise | other operator label
  preferredProvider: string | null;
  preferredModel: string | null;
  fallbackModel: string | null;
  isActive: boolean;
  updatedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type PiiField = 'phone' | 'email' | 'contact_name' | 'business_name' | 'address';
export type PiiMaskStyle = 'full' | 'partial';

export interface PiiRedactionPolicy {
  id: number | null;
  organizationId: number;
  /** Fields redacted when the matching applyTo* switch is on. */
  fields: PiiField[];
  applyToLogs: boolean;
  applyToExports: boolean;
  applyToPrompts: boolean;
  maskStyle: PiiMaskStyle;
  isActive: boolean;
  updatedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AttributionReportDefinition {
  id: number | null;
  organizationId: number;
  name: string;
  periodType: 'monthly';
  /** Stored schedule intent (cron text). Batch A generates on demand only;
   *  no scheduler/email send is wired — snapshots are labelled not_sent. */
  scheduleCron: string | null;
  recipients: string[];
  isActive: boolean;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AttributionReportSnapshot {
  id: number | null;
  organizationId: number;
  definitionId: number | null;
  periodKey: string;
  payload: Record<string, unknown>;
  /** 'not_sent' in batch A — email only via the existing gated email path. */
  deliveryStatus: string;
  deliveryNote: string | null;
  generatedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Generic spec-driven store (mirrors callingRepository)
// ---------------------------------------------------------------------------

interface TableSpec {
  table: string;
  columns: Record<string, string>;
  jsonFields: Set<string>;
  dateFields: Set<string>;
  boolFields: Set<string>;
  numericFields: Set<string>;
}

const snake = (field: string) =>
  field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

function spec(
  table: string,
  fields: string[],
  opts: { json?: string[]; dates?: string[]; bools?: string[]; numeric?: string[] } = {}
): TableSpec {
  const columns: Record<string, string> = {
    id: 'id',
    organizationId: 'organization_id',
  };
  for (const f of fields) columns[f] = snake(f);
  columns.createdAt = 'created_at';
  columns.updatedAt = 'updated_at';
  return {
    table,
    columns,
    jsonFields: new Set(opts.json ?? []),
    dateFields: new Set(['createdAt', 'updatedAt', ...(opts.dates ?? [])]),
    boolFields: new Set(opts.bools ?? []),
    numericFields: new Set(opts.numeric ?? []),
  };
}

const SPECS = {
  aiCostEntries: spec('ai_cost_entries',
    ['periodKey', 'metric', 'provider', 'model', 'agentKey', 'quantity', 'unit',
     'unitRateUsd', 'costUsd', 'currency', 'usageRecordId', 'sourceType',
     'sourceId', 'idempotencyKey', 'rateSource', 'metadata', 'occurredAt'],
    { json: ['metadata'], dates: ['occurredAt'],
      numeric: ['quantity', 'unitRateUsd', 'costUsd'] }),
  aiBudgets: spec('ai_budgets',
    ['name', 'periodType', 'monthlyLimitUsd', 'alertThresholdPercent',
     'enforcement', 'isActive', 'createdByUserId', 'archivedAt'],
    { dates: ['archivedAt'], bools: ['isActive'], numeric: ['monthlyLimitUsd'] }),
  aiBudgetAlerts: spec('ai_budget_alerts',
    ['budgetId', 'periodKey', 'thresholdPercent', 'spentUsd', 'limitUsd'],
    { numeric: ['spentUsd', 'limitUsd'] }),
  aiModelRoutingPolicies: spec('ai_model_routing_policies',
    ['taskType', 'preferredProvider', 'preferredModel', 'fallbackModel',
     'isActive', 'updatedByUserId'],
    { bools: ['isActive'] }),
  piiRedactionPolicies: spec('pii_redaction_policies',
    ['fields', 'applyToLogs', 'applyToExports', 'applyToPrompts', 'maskStyle',
     'isActive', 'updatedByUserId'],
    { json: ['fields'], bools: ['applyToLogs', 'applyToExports', 'applyToPrompts', 'isActive'] }),
  attributionReportDefinitions: spec('attribution_report_definitions',
    ['name', 'periodType', 'scheduleCron', 'recipients', 'isActive',
     'createdByUserId', 'archivedAt'],
    { json: ['recipients'], dates: ['archivedAt'], bools: ['isActive'] }),
  attributionReportSnapshots: spec('attribution_report_snapshots',
    ['definitionId', 'periodKey', 'payload', 'deliveryStatus', 'deliveryNote',
     'generatedByUserId'],
    { json: ['payload'] }),
} as const;

type TableName = keyof typeof SPECS;

const memory: Record<TableName, any[]> = {
  aiCostEntries: [], aiBudgets: [], aiBudgetAlerts: [],
  aiModelRoutingPolicies: [], piiRedactionPolicies: [],
  attributionReportDefinitions: [], attributionReportSnapshots: [],
};
const memorySeq: Record<TableName, number> = {
  aiCostEntries: 1, aiBudgets: 1, aiBudgetAlerts: 1,
  aiModelRoutingPolicies: 1, piiRedactionPolicies: 1,
  attributionReportDefinitions: 1, attributionReportSnapshots: 1,
};

export function __resetMemoryCostAttributionForTest() {
  for (const table of Object.keys(memory) as TableName[]) {
    memory[table] = [];
    memorySeq[table] = 1;
  }
}

function rethrow(err: any): never {
  if (isMissingTableOrColumnError(err)) {
    throw new CostAttributionStoreUnavailableError();
  }
  throw err;
}

function mapRow(table: TableName, row: any): any {
  const s = SPECS[table];
  const out: any = {};
  for (const [field, column] of Object.entries(s.columns)) {
    let v = row[column];
    if (v === undefined) v = null;
    if (s.dateFields.has(field)) v = v ? new Date(v) : null;
    else if (field === 'id' || field === 'organizationId') v = v == null ? null : Number(v);
    else if (s.numericFields.has(field)) v = v == null ? null : Number(v);
    else if (s.boolFields.has(field)) v = Boolean(v);
    else if (typeof v === 'string' && /^-?\d+$/.test(v) && column.endsWith('_id')) v = Number(v);
    out[field] = v;
  }
  return out;
}

function param(table: TableName, field: string, value: unknown) {
  const s = SPECS[table];
  if (value === undefined) value = null;
  if (s.jsonFields.has(field)) {
    return value === null ? sql`NULL` : sql`${JSON.stringify(value)}::jsonb`;
  }
  return sql`${value as any}`;
}

function clone<T>(v: T): T {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}
function memoryClone(row: any): any {
  const out: any = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? new Date(v) : clone(v);
  }
  return out;
}

async function listRows<T>(
  table: TableName,
  organizationId: number,
  where: Record<string, unknown> = {}
): Promise<T[]> {
  const s = SPECS[table];
  if (isDbConfigured && db) {
    try {
      const clauses: any[] = [sql`"organization_id" = ${organizationId}`];
      for (const [field, value] of Object.entries(where)) {
        clauses.push(sql`${sql.raw(`"${s.columns[field]}"`)} = ${param(table, field, value)}`);
      }
      const res: any = await db.execute(
        sql`SELECT * FROM ${sql.raw(`"${s.table}"`)} WHERE ${sql.join(clauses, sql` AND `)} ORDER BY "id" ASC`
      );
      return (res.rows || res).map((r: any) => mapRow(table, r));
    } catch (err: any) {
      rethrow(err);
    }
  }
  return memory[table]
    .filter(
      (r) =>
        r.organizationId === organizationId &&
        Object.entries(where).every(([f, v]) => r[f] === v)
    )
    .sort((a, b) => a.id - b.id)
    .map(memoryClone);
}

async function getRow<T>(table: TableName, organizationId: number, id: number): Promise<T | null> {
  const rows = await listRows<T>(table, organizationId, { id });
  return rows[0] ?? null;
}

async function insertRow<T extends { id: number | null; organizationId: number }>(
  table: TableName,
  record: T,
  opts: { conflictFields?: string[]; conflictMode?: 'nothing' | 'update' } = {}
): Promise<T | null> {
  const s = SPECS[table];
  const now = new Date();
  const normalized: any = { ...record, createdAt: (record as any).createdAt ?? now, updatedAt: now };
  const fields = Object.keys(s.columns).filter(
    (f) => f !== 'id' && normalized[f] !== undefined
  );

  if (isDbConfigured && db) {
    try {
      const cols = fields.map((f) => sql.raw(`"${s.columns[f]}"`));
      const vals = fields.map((f) => param(table, f, normalized[f]));
      let conflict = sql``;
      if (opts.conflictFields?.length) {
        const target = opts.conflictFields.map((f) => sql.raw(`"${s.columns[f]}"`));
        if (opts.conflictMode === 'update') {
          const sets = fields
            .filter((f) => !opts.conflictFields!.includes(f) && f !== 'createdAt')
            .map((f) => sql`${sql.raw(`"${s.columns[f]}"`)} = EXCLUDED.${sql.raw(`"${s.columns[f]}"`)}`);
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO UPDATE SET ${sql.join(sets, sql`, `)}`;
        } else {
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO NOTHING`;
        }
      }
      const res: any = await db.execute(
        sql`INSERT INTO ${sql.raw(`"${s.table}"`)} (${sql.join(cols, sql`, `)})
            VALUES (${sql.join(vals, sql`, `)})${conflict} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }

  if (opts.conflictFields?.length) {
    const existing = memory[table].find((r) =>
      opts.conflictFields!.every((f) => r[f] === normalized[f])
    );
    if (existing) {
      if (opts.conflictMode !== 'update') return null;
      for (const f of fields) {
        if (!opts.conflictFields.includes(f) && f !== 'createdAt') {
          existing[f] = normalized[f] instanceof Date ? new Date(normalized[f]) : clone(normalized[f]);
        }
      }
      return memoryClone(existing);
    }
  }
  const saved = { ...normalized, id: normalized.id ?? memorySeq[table]++ };
  memory[table].push(saved);
  return memoryClone(saved);
}

async function updateRow<T>(
  table: TableName,
  organizationId: number,
  id: number,
  patch: Record<string, unknown>
): Promise<T | null> {
  const s = SPECS[table];
  const fields = Object.keys(patch).filter(
    (f) => f !== 'id' && f !== 'organizationId' && s.columns[f]
  );
  if (isDbConfigured && db) {
    try {
      const sets = fields.map(
        (f) => sql`${sql.raw(`"${s.columns[f]}"`)} = ${param(table, f, patch[f])}`
      );
      sets.push(sql`"updated_at" = now()`);
      const res: any = await db.execute(
        sql`UPDATE ${sql.raw(`"${s.table}"`)} SET ${sql.join(sets, sql`, `)}
            WHERE "id" = ${id} AND "organization_id" = ${organizationId} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }
  const row = memory[table].find((r) => r.id === id && r.organizationId === organizationId);
  if (!row) return null;
  for (const f of fields) {
    row[f] = patch[f] instanceof Date ? new Date(patch[f] as Date) : clone(patch[f]);
  }
  row.updatedAt = new Date();
  return memoryClone(row);
}

// ---------------------------------------------------------------------------
// Typed accessors (all org-scoped)
// ---------------------------------------------------------------------------

export const listAiCostEntries = (org: number, periodKey?: string) =>
  listRows<AiCostEntry>('aiCostEntries', org, periodKey ? { periodKey } : {});
/** Idempotent per source usage record: re-sync updates quantity/cost in place. */
export const upsertAiCostEntry = (r: AiCostEntry) =>
  insertRow('aiCostEntries', r, {
    conflictFields: ['organizationId', 'usageRecordId'],
    conflictMode: 'update',
  });

export const listAiBudgets = (org: number) => listRows<AiBudget>('aiBudgets', org);
export const getAiBudget = (org: number, id: number) => getRow<AiBudget>('aiBudgets', org, id);
export const insertAiBudget = (r: AiBudget) => insertRow('aiBudgets', r);
export const updateAiBudget = (org: number, id: number, patch: Partial<AiBudget>) =>
  updateRow<AiBudget>('aiBudgets', org, id, patch as any);

export const listAiBudgetAlerts = (org: number, periodKey?: string) =>
  listRows<AiBudgetAlert>('aiBudgetAlerts', org, periodKey ? { periodKey } : {});
export const insertAiBudgetAlertIfAbsent = (r: AiBudgetAlert) =>
  insertRow('aiBudgetAlerts', r, {
    conflictFields: ['organizationId', 'budgetId', 'periodKey', 'thresholdPercent'],
    conflictMode: 'nothing',
  });

export const listAiModelRoutingPolicies = (org: number) =>
  listRows<AiModelRoutingPolicy>('aiModelRoutingPolicies', org);
export const upsertAiModelRoutingPolicy = (r: AiModelRoutingPolicy) =>
  insertRow('aiModelRoutingPolicies', r, {
    conflictFields: ['organizationId', 'taskType'],
    conflictMode: 'update',
  });

export const listPiiRedactionPolicies = (org: number) =>
  listRows<PiiRedactionPolicy>('piiRedactionPolicies', org);
/** One policy row per org (unique organization_id). */
export const upsertPiiRedactionPolicy = (r: PiiRedactionPolicy) =>
  insertRow('piiRedactionPolicies', r, {
    conflictFields: ['organizationId'],
    conflictMode: 'update',
  });

export const listAttributionReportDefinitions = (org: number) =>
  listRows<AttributionReportDefinition>('attributionReportDefinitions', org);
export const getAttributionReportDefinition = (org: number, id: number) =>
  getRow<AttributionReportDefinition>('attributionReportDefinitions', org, id);
export const insertAttributionReportDefinition = (r: AttributionReportDefinition) =>
  insertRow('attributionReportDefinitions', r);
export const updateAttributionReportDefinition = (
  org: number, id: number, patch: Partial<AttributionReportDefinition>
) => updateRow<AttributionReportDefinition>('attributionReportDefinitions', org, id, patch as any);

export const listAttributionReportSnapshots = (org: number) =>
  listRows<AttributionReportSnapshot>('attributionReportSnapshots', org);
export const getAttributionReportSnapshot = (org: number, id: number) =>
  getRow<AttributionReportSnapshot>('attributionReportSnapshots', org, id);
export const insertAttributionReportSnapshot = (r: AttributionReportSnapshot) =>
  insertRow('attributionReportSnapshots', r);
