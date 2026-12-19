/**
 * Usage metering repositories (Sprint 3, MCA-028).
 *
 * usage_records: one row per metered event (SMS segments, AI call
 * minutes, AI tokens, emails sent, contacts created). Recording is
 * idempotent when the source carries a stable id (provider message id,
 * call control id, lead id, job id): the unique index on
 * (organization_id, metric, idempotency_key) makes retries/duplicate
 * callbacks collapse into one row instead of double-counting. A later
 * report for the same key may only RAISE the quantity (e.g. an AI call
 * first seen at start with 0 known minutes, then completed with a real
 * duration) — it never lowers it, so an out-of-order stale callback
 * cannot erase usage.
 *
 * usage_alerts: one row per (org, metric, period, threshold) the first
 * time usage crosses 80% / 100% of the plan cap. Alerts are records +
 * audit entries + API flags only; no email is sent (there is no email
 * send handler in the app yet).
 *
 * Every tenant query is organisation-scoped; in-memory mirrors keep
 * tests/dev (no DB) on identical semantics, matching Sprint 2/3
 * patterns. RLS: authenticated routes run under the org context set by
 * requireActiveUser; the voice-agent webhook runs under service
 * context and resolves the organisation from the lead before metering.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';

export const USAGE_METRICS = {
  SMS_SEGMENT: 'sms_segment',
  AI_CALL_MINUTE: 'ai_call_minute',
  AI_TOKENS: 'ai_tokens',
  EMAIL_SENT: 'email_sent',
  CONTACT_CREATED: 'contact_created',
} as const;

export type UsageMetric = (typeof USAGE_METRICS)[keyof typeof USAGE_METRICS];

export const ALL_USAGE_METRICS: UsageMetric[] = Object.values(USAGE_METRICS);

export interface UsageRecord {
  id: number;
  organizationId: number;
  metric: UsageMetric;
  /** Segments / minutes / tokens / emails / contacts, per metric. */
  quantity: number;
  periodKey: string; // YYYY-MM (UTC calendar month)
  sourceType: string | null;
  sourceId: string | null;
  idempotencyKey: string | null;
  metadata: unknown;
  occurredAt: Date;
  createdAt: Date;
}

export interface UsageAlertRecord {
  id: number;
  organizationId: number;
  metric: UsageMetric;
  periodKey: string;
  thresholdPercent: number; // 80 | 100
  used: number;
  cap: number;
  createdAt: Date;
}

export interface MetricTotals {
  /** Sum of quantity (segments, minutes, tokens, emails, contacts). */
  quantity: number;
  /** Number of metered events (messages, calls, ...). */
  eventCount: number;
}

function toDate(value: any): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function mapUsageRecord(r: any): UsageRecord {
  return {
    id: Number(r.id),
    organizationId: Number(r.organization_id),
    metric: r.metric,
    quantity: Number(r.quantity),
    periodKey: r.period_key,
    sourceType: r.source_type ?? null,
    sourceId: r.source_id ?? null,
    idempotencyKey: r.idempotency_key ?? null,
    metadata: r.metadata ?? null,
    occurredAt: toDate(r.occurred_at) || new Date(),
    createdAt: toDate(r.created_at) || new Date(),
  };
}

function mapUsageAlert(r: any): UsageAlertRecord {
  return {
    id: Number(r.id),
    organizationId: Number(r.organization_id),
    metric: r.metric,
    periodKey: r.period_key,
    thresholdPercent: Number(r.threshold_percent),
    used: Number(r.used),
    cap: Number(r.cap),
    createdAt: toDate(r.created_at) || new Date(),
  };
}

// ---------- In-memory mirrors ----------

const memoryUsageRecords: UsageRecord[] = [];
const memoryUsageAlerts: UsageAlertRecord[] = [];
let memoryUsageSeq = 1;
let memoryUsageAlertSeq = 1;

export function __resetMemoryUsageForTest() {
  memoryUsageRecords.length = 0;
  memoryUsageAlerts.length = 0;
  memoryUsageSeq = 1;
  memoryUsageAlertSeq = 1;
}

export function __listMemoryUsageForTest(organizationId?: number): UsageRecord[] {
  return memoryUsageRecords
    .filter((r) => organizationId == null || r.organizationId === organizationId)
    .map((r) => ({ ...r }));
}

// ---------- Recording ----------

export interface RecordUsageParams {
  organizationId: number;
  metric: UsageMetric;
  quantity: number;
  periodKey: string;
  sourceType?: string | null;
  sourceId?: string | null;
  /** Stable per-source key; when set, recording is idempotent. */
  idempotencyKey?: string | null;
  metadata?: unknown;
  occurredAt?: Date;
}

export interface RecordUsageResult {
  record: UsageRecord;
  /** True when the idempotency key already existed (no new row). */
  duplicate: boolean;
  /** True when a duplicate report raised the stored quantity. */
  quantityRaised: boolean;
}

export async function recordUsage(params: RecordUsageParams): Promise<RecordUsageResult> {
  const quantity = Number(params.quantity);
  if (!Number.isFinite(quantity) || quantity < 0) {
    throw new Error(`Invalid usage quantity for ${params.metric}: ${params.quantity}`);
  }
  const occurredAt = params.occurredAt ?? new Date();
  const idempotencyKey = params.idempotencyKey?.trim() ? params.idempotencyKey.trim() : null;

  if (isDbConfigured && db) {
    if (idempotencyKey) {
      const res: any = await db.execute(sql`
        WITH prev AS (
          SELECT quantity FROM usage_records
          WHERE organization_id = ${params.organizationId}
            AND metric = ${params.metric}
            AND idempotency_key = ${idempotencyKey}
        ), upsert AS (
          INSERT INTO usage_records
            (organization_id, metric, quantity, period_key, source_type,
             source_id, idempotency_key, metadata, occurred_at)
          VALUES (${params.organizationId}, ${params.metric}, ${quantity},
                  ${params.periodKey}, ${params.sourceType ?? null},
                  ${params.sourceId ?? null}, ${idempotencyKey},
                  ${JSON.stringify(params.metadata ?? null)}::jsonb, ${occurredAt})
          ON CONFLICT (organization_id, metric, idempotency_key)
            WHERE idempotency_key IS NOT NULL
          DO UPDATE SET
            quantity = GREATEST(usage_records.quantity, EXCLUDED.quantity),
            metadata = COALESCE(EXCLUDED.metadata, usage_records.metadata)
          RETURNING *, (xmax = 0) AS inserted
        )
        SELECT upsert.*, (SELECT quantity FROM prev) AS prev_quantity FROM upsert`);
      const row = (res.rows || res)[0];
      const record = mapUsageRecord(row);
      return {
        record,
        duplicate: !row.inserted,
        quantityRaised:
          !row.inserted && row.prev_quantity != null && quantity > Number(row.prev_quantity),
      };
    }
    const res: any = await db.execute(sql`
      INSERT INTO usage_records
        (organization_id, metric, quantity, period_key, source_type,
         source_id, idempotency_key, metadata, occurred_at)
      VALUES (${params.organizationId}, ${params.metric}, ${quantity},
              ${params.periodKey}, ${params.sourceType ?? null},
              ${params.sourceId ?? null}, NULL,
              ${JSON.stringify(params.metadata ?? null)}::jsonb, ${occurredAt})
      RETURNING *`);
    return { record: mapUsageRecord((res.rows || res)[0]), duplicate: false, quantityRaised: false };
  }

  // No await between check and set: atomic within the event loop.
  if (idempotencyKey) {
    const existing = memoryUsageRecords.find(
      (r) =>
        r.organizationId === params.organizationId &&
        r.metric === params.metric &&
        r.idempotencyKey === idempotencyKey
    );
    if (existing) {
      const raised = quantity > existing.quantity;
      if (raised) existing.quantity = quantity;
      if (params.metadata != null) existing.metadata = params.metadata;
      return { record: { ...existing }, duplicate: true, quantityRaised: raised };
    }
  }
  const record: UsageRecord = {
    id: memoryUsageSeq++,
    organizationId: params.organizationId,
    metric: params.metric,
    quantity,
    periodKey: params.periodKey,
    sourceType: params.sourceType ?? null,
    sourceId: params.sourceId ?? null,
    idempotencyKey,
    metadata: params.metadata ?? null,
    occurredAt,
    createdAt: new Date(),
  };
  memoryUsageRecords.push(record);
  return { record: { ...record }, duplicate: false, quantityRaised: false };
}

/** Per-metric totals for one org + period; absent metrics read as zero. */
export async function getUsageTotals(
  organizationId: number,
  periodKey: string
): Promise<Record<UsageMetric, MetricTotals>> {
  const totals = Object.fromEntries(
    ALL_USAGE_METRICS.map((m) => [m, { quantity: 0, eventCount: 0 }])
  ) as Record<UsageMetric, MetricTotals>;

  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT metric, COALESCE(SUM(quantity), 0) AS quantity, COUNT(*) AS event_count
      FROM usage_records
      WHERE organization_id = ${organizationId} AND period_key = ${periodKey}
      GROUP BY metric`);
    for (const row of res.rows || res) {
      if (totals[row.metric as UsageMetric]) {
        totals[row.metric as UsageMetric] = {
          quantity: Number(row.quantity),
          eventCount: Number(row.event_count),
        };
      }
    }
    return totals;
  }
  for (const record of memoryUsageRecords) {
    if (record.organizationId !== organizationId || record.periodKey !== periodKey) continue;
    totals[record.metric].quantity += record.quantity;
    totals[record.metric].eventCount += 1;
  }
  return totals;
}

// ---------- Threshold alerts ----------

/** Insert the alert row if absent; returns it only when newly created. */
export async function recordUsageAlertIfAbsent(params: {
  organizationId: number;
  metric: UsageMetric;
  periodKey: string;
  thresholdPercent: number;
  used: number;
  cap: number;
}): Promise<UsageAlertRecord | null> {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      INSERT INTO usage_alerts
        (organization_id, metric, period_key, threshold_percent, used, cap)
      VALUES (${params.organizationId}, ${params.metric}, ${params.periodKey},
              ${params.thresholdPercent}, ${params.used}, ${params.cap})
      ON CONFLICT (organization_id, metric, period_key, threshold_percent)
      DO NOTHING
      RETURNING *`);
    const row = (res.rows || res)[0];
    return row ? mapUsageAlert(row) : null;
  }
  const existing = memoryUsageAlerts.find(
    (a) =>
      a.organizationId === params.organizationId &&
      a.metric === params.metric &&
      a.periodKey === params.periodKey &&
      a.thresholdPercent === params.thresholdPercent
  );
  if (existing) return null;
  const alert: UsageAlertRecord = {
    id: memoryUsageAlertSeq++,
    organizationId: params.organizationId,
    metric: params.metric,
    periodKey: params.periodKey,
    thresholdPercent: params.thresholdPercent,
    used: params.used,
    cap: params.cap,
    createdAt: new Date(),
  };
  memoryUsageAlerts.push(alert);
  return { ...alert };
}

export async function listUsageAlerts(
  organizationId: number,
  periodKey: string
): Promise<UsageAlertRecord[]> {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT * FROM usage_alerts
      WHERE organization_id = ${organizationId} AND period_key = ${periodKey}
      ORDER BY metric, threshold_percent`);
    return (res.rows || res).map(mapUsageAlert);
  }
  return memoryUsageAlerts
    .filter((a) => a.organizationId === organizationId && a.periodKey === periodKey)
    .map((a) => ({ ...a }));
}

/** Org-scoped usage records for a period (MCA-042 cost reporting). */
export async function listUsageRecords(
  organizationId: number,
  periodKey: string,
  limit = 10000
): Promise<UsageRecord[]> {
  const capped = Math.min(Math.max(limit, 1), 50000);
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT * FROM usage_records
      WHERE organization_id = ${organizationId} AND period_key = ${periodKey}
      ORDER BY id ASC LIMIT ${capped}`);
    return (res.rows || res).map(mapUsageRecord);
  }
  return memoryUsageRecords
    .filter((r) => r.organizationId === organizationId && r.periodKey === periodKey)
    .slice(0, capped)
    .map((r) => ({ ...r }));
}
