/**
 * Usage metering + plan-cap enforcement (Sprint 3, MCA-028).
 *
 * Period: the UTC calendar month. Usage resets at 00:00 UTC on the
 * 1st; there is no per-subscription anchor day (documented choice —
 * simple, predictable, and identical for trial and paid orgs).
 *
 * Metric -> plan cap mapping (caps from planCatalogue, null =
 * unlimited; the grandfathered `legacy` plan is unlimited):
 *   sms_segment     -> smsPerMonth     cap unit: segments
 *   ai_call_minute  -> aiCallsPerMonth cap unit: calls (distinct
 *                      metered call events); quantity = minutes, shown
 *                      alongside. A call is metered at confirmed start
 *                      with 0 minutes (duration not yet known — never
 *                      invented) and the same idempotent record is
 *                      raised to the real minutes on completion/status.
 *   ai_tokens       -> (no cap)        informational only; recorded
 *                      only when the provider reports token usage.
 *   email_sent      -> emailsPerMonth  cap unit: emails. MCA-046 wired
 *                      the real send handler (env-configured provider,
 *                      fail-closed unconfigured): it cap-checks before
 *                      dispatch and meters after a confirmed send. The
 *                      usage API/UI report whether a provider is
 *                      configured instead of implying sends happen.
 *   contact_created -> leads           cap unit: new contacts created
 *                      in the period (the catalogue cap is named
 *                      `leads`; enforcement is per-period creations,
 *                      matching the period-usage rule for every cap).
 *
 * Enforcement mode: BLOCK (no overage/billing-overage mode). The cap
 * check runs BEFORE the action (SMS dispatch, AI call start, lead
 * create/import); over cap = blocked with code USAGE_CAP_EXCEEDED and
 * an audited denial. Trial caps are enforced exactly like paid caps.
 * Subscription-state denials from the plan gate (expired trial,
 * past-due beyond grace, inactive/unknown plan) also block metered
 * actions — an expired trial cannot keep consuming under its old caps.
 *
 * Failure behaviour:
 * - Cap check for a capped (non-legacy) org whose usage store cannot
 *   be read fails CLOSED (USAGE_STORE_UNAVAILABLE): unverifiable caps
 *   are not waved through. Grandfathered legacy orgs never touch the
 *   store in the check, so shipping this before migration 0011 is
 *   applied cannot lock the existing production org out.
 * - Metering AFTER a successful action never blocks or fakes that
 *   action: a recording failure is logged + audited
 *   (usage.meter_failed) and the already-sent message/call/lead stands.
 *   The pre-action cap check is the enforcement point; a lost meter
 *   row can only under-count until the failure is fixed, which is why
 *   the audit row exists.
 * - Threshold alerts at 80% and 100% of cap: first crossing per
 *   org/metric/period writes a usage_alerts row + audit entry and the
 *   usage API flags it. No alert email is sent.
 */
import {
  ALL_USAGE_METRICS,
  USAGE_METRICS,
  getUsageTotals,
  listUsageAlerts,
  recordUsage,
  recordUsageAlertIfAbsent,
  type MetricTotals,
  type UsageAlertRecord,
  type UsageMetric,
} from '../db/usageRepository.js';
import { formatSmsPersistErrorForLog } from './smsPersist.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { recordAudit, type AuditEntry } from './auditLog.js';
import type { PlanUsageCaps } from './planCatalogue.js';
import {
  evaluatePlanGate,
  getEffectivePlan,
  type EffectivePlan,
} from './planGate.js';

export { USAGE_METRICS, type UsageMetric };

export const USAGE_ALERT_THRESHOLDS = [80, 100] as const;

// ---------- Period (UTC calendar month) ----------

export interface UsagePeriod {
  key: string; // YYYY-MM
  start: Date; // inclusive, UTC
  end: Date; // exclusive, UTC
}

export function usagePeriodFor(date: Date = new Date()): UsagePeriod {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  const key = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
  return { key, start, end };
}

// ---------- Metric definitions ----------

interface MetricDefinition {
  metric: UsageMetric;
  label: string;
  /** Unit the plan cap counts in. */
  capUnit: string;
  /** Unit the recorded quantity is in (differs only for AI calls). */
  quantityUnit: string;
  capKey: keyof PlanUsageCaps | null;
  /** Cap usage = event count (calls) rather than summed quantity. */
  capCountsEvents: boolean;
}

export const METRIC_DEFINITIONS: Record<UsageMetric, MetricDefinition> = {
  [USAGE_METRICS.SMS_SEGMENT]: {
    metric: USAGE_METRICS.SMS_SEGMENT,
    label: 'SMS segments',
    capUnit: 'segments',
    quantityUnit: 'segments',
    capKey: 'smsPerMonth',
    capCountsEvents: false,
  },
  [USAGE_METRICS.AI_CALL_MINUTE]: {
    metric: USAGE_METRICS.AI_CALL_MINUTE,
    label: 'AI calls',
    capUnit: 'calls',
    quantityUnit: 'minutes',
    capKey: 'aiCallsPerMonth',
    capCountsEvents: true,
  },
  [USAGE_METRICS.AI_TOKENS]: {
    metric: USAGE_METRICS.AI_TOKENS,
    label: 'AI tokens',
    capUnit: 'tokens',
    quantityUnit: 'tokens',
    capKey: null,
    capCountsEvents: false,
  },
  [USAGE_METRICS.EMAIL_SENT]: {
    metric: USAGE_METRICS.EMAIL_SENT,
    label: 'Emails sent',
    capUnit: 'emails',
    quantityUnit: 'emails',
    capKey: 'emailsPerMonth',
    capCountsEvents: false,
  },
  [USAGE_METRICS.CONTACT_CREATED]: {
    metric: USAGE_METRICS.CONTACT_CREATED,
    label: 'Contacts created',
    capUnit: 'contacts',
    quantityUnit: 'contacts',
    capKey: 'leads',
    capCountsEvents: false,
  },
};

/** Cap-units consumed, given raw totals for a metric. */
export function capUnitsUsed(metric: UsageMetric, totals: MetricTotals): number {
  return METRIC_DEFINITIONS[metric].capCountsEvents ? totals.eventCount : totals.quantity;
}

function capForMetric(effective: EffectivePlan, metric: UsageMetric): number | null {
  const def = METRIC_DEFINITIONS[metric];
  if (!def.capKey || !effective.plan) return null;
  return effective.plan.usageCaps[def.capKey];
}

// ---------- SMS segment counting ----------

// GSM 03.38 basic character set (extension chars count as 2 septets).
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXTENSION = '^{}\\[~]|€';

export function countSmsSegments(text: string): number {
  const body = String(text || '');
  if (!body) return 0;
  let septets = 0;
  for (const ch of body) {
    if (GSM_BASIC.includes(ch)) septets += 1;
    else if (GSM_EXTENSION.includes(ch)) septets += 2;
    else {
      // Non-GSM character: whole message is UCS-2 (UTF-16 code units).
      const units = body.length;
      return units <= 70 ? 1 : Math.ceil(units / 67);
    }
  }
  return septets <= 160 ? 1 : Math.ceil(septets / 153);
}

// ---------- AI call usage extraction (never invented) ----------

function finiteNonNegative(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Pull duration/tokens out of an AI-backend payload only when the
 * provider actually reported them; absent/invalid reads as null.
 */
export function extractAiCallUsage(payload: any): {
  durationSeconds: number | null;
  tokens: number | null;
} {
  const p = payload && typeof payload === 'object' ? payload : {};
  const durationSeconds =
    finiteNonNegative(p.durationSeconds) ??
    finiteNonNegative(p.duration_seconds) ??
    finiteNonNegative(p.callDurationSeconds) ??
    finiteNonNegative(p.duration);
  const usage = p.usage && typeof p.usage === 'object' ? p.usage : {};
  const tokens =
    finiteNonNegative(usage.totalTokens) ??
    finiteNonNegative(usage.total_tokens) ??
    finiteNonNegative(p.totalTokens) ??
    finiteNonNegative(p.total_tokens) ??
    finiteNonNegative(p.tokensUsed) ??
    finiteNonNegative(p.tokens);
  return { durationSeconds, tokens };
}

// ---------- Cap check (pre-action, blocking) ----------

export interface UsageCapDecision {
  allowed: boolean;
  code: string;
  reason: string;
  metric: UsageMetric;
  planId: string;
  /** Cap-units already used this period (null when not read: legacy). */
  used: number | null;
  cap: number | null;
  remaining: number | null;
  percentUsed: number | null;
  periodKey: string;
}

type ActorFields = Pick<AuditEntry, 'userId' | 'actorEmail' | 'actorRole' | 'ip' | 'userAgent'>;

async function auditUsage(
  organizationId: number,
  actor: ActorFields | undefined,
  action: string,
  resourceId: string,
  outcome: 'success' | 'denied' | 'failed' | 'error',
  reason: string | null,
  newData?: unknown
) {
  await recordAudit(getAuditStore(), {
    organizationId,
    ...(actor || {}),
    action,
    resourceType: 'usage',
    resourceId,
    outcome,
    reason,
    ...(newData !== undefined ? { newData } : {}),
  });
}

/**
 * Pre-action cap check. `units` is what the action would consume in
 * cap units (SMS segments, 1 AI call, N contacts, 1 email). Denials
 * are audited (usage.cap_check / denied) unless auditDenial=false.
 */
export async function checkUsageCap(params: {
  organizationId: number;
  metric: UsageMetric;
  units?: number;
  actor?: ActorFields;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  auditDenial?: boolean;
}): Promise<UsageCapDecision> {
  const now = params.now ?? new Date();
  const period = usagePeriodFor(now);
  const units = params.units ?? 1;
  const effective = await getEffectivePlan(params.organizationId, { env: params.env, now });

  const deny = async (
    code: string,
    reason: string,
    used: number | null,
    cap: number | null
  ): Promise<UsageCapDecision> => {
    const decision: UsageCapDecision = {
      allowed: false,
      code,
      reason,
      metric: params.metric,
      planId: effective.planId,
      used,
      cap,
      remaining: cap != null && used != null ? Math.max(0, cap - used) : null,
      percentUsed: cap != null && cap > 0 && used != null ? (used / cap) * 100 : null,
      periodKey: period.key,
    };
    if (params.auditDenial !== false) {
      await auditUsage(
        params.organizationId,
        params.actor,
        'usage.cap_check',
        params.metric,
        'denied',
        code,
        { units, used, cap, periodKey: period.key, planId: effective.planId, status: effective.status }
      );
    }
    return decision;
  };

  // Grandfathered legacy: unlimited, and the usage store is not read,
  // so pre-migration environments keep working for existing orgs.
  if (effective.source === 'grandfathered_legacy') {
    return {
      allowed: true,
      code: 'USAGE_OK',
      reason: 'Legacy grandfathered plan: unlimited usage',
      metric: params.metric,
      planId: effective.planId,
      used: null,
      cap: null,
      remaining: null,
      percentUsed: null,
      periodKey: period.key,
    };
  }

  // Subscription state (expired trial / past-due beyond grace /
  // inactive / unknown plan) blocks metered consumption outright.
  const gate = evaluatePlanGate(effective, {}, { env: params.env });
  if (!gate.allowed) {
    return deny(gate.code, gate.reason, null, capForMetric(effective, params.metric));
  }

  const cap = capForMetric(effective, params.metric);
  if (cap == null) {
    return {
      allowed: true,
      code: 'USAGE_OK',
      reason: 'Plan has no cap for this metric',
      metric: params.metric,
      planId: effective.planId,
      used: null,
      cap: null,
      remaining: null,
      percentUsed: null,
      periodKey: period.key,
    };
  }

  let totals: Record<UsageMetric, MetricTotals>;
  try {
    totals = await getUsageTotals(params.organizationId, period.key);
  } catch (err: any) {
    console.error('[usage] cap check could not read usage store:', formatSmsPersistErrorForLog(err));
    return deny(
      'USAGE_STORE_UNAVAILABLE',
      'Usage could not be verified against your plan cap; action blocked until metering is available',
      null,
      cap
    );
  }

  const used = capUnitsUsed(params.metric, totals[params.metric]);
  if (used + units > cap) {
    const def = METRIC_DEFINITIONS[params.metric];
    return deny(
      'USAGE_CAP_EXCEEDED',
      `${def.label} cap reached for ${period.key}: ${used} of ${cap} ${def.capUnit} used on the ${effective.plan?.name || effective.planId} plan; this action needs ${units} more. Upgrade the plan or wait for the next period (UTC calendar month).`,
      used,
      cap
    );
  }
  return {
    allowed: true,
    code: 'USAGE_OK',
    reason: 'Within plan cap',
    metric: params.metric,
    planId: effective.planId,
    used,
    cap,
    remaining: Math.max(0, cap - used),
    percentUsed: cap > 0 ? (used / cap) * 100 : null,
    periodKey: period.key,
  };
}

// ---------- Metering (post-action, never blocks/fakes) ----------

export interface MeterResult {
  recorded: boolean;
  duplicate: boolean;
  error?: string;
}

/**
 * Record one metered event and evaluate threshold alerts. Failures are
 * logged + audited and reported in the result — never thrown into the
 * already-completed action, and never reported as recorded.
 */
export async function meterUsage(params: {
  organizationId: number;
  metric: UsageMetric;
  quantity: number;
  sourceType?: string | null;
  sourceId?: string | null;
  idempotencyKey?: string | null;
  metadata?: unknown;
  occurredAt?: Date;
  actor?: ActorFields;
  env?: NodeJS.ProcessEnv;
}): Promise<MeterResult> {
  const occurredAt = params.occurredAt ?? new Date();
  const period = usagePeriodFor(occurredAt);
  try {
    const { duplicate } = await recordUsage({
      organizationId: params.organizationId,
      metric: params.metric,
      quantity: params.quantity,
      periodKey: period.key,
      sourceType: params.sourceType ?? null,
      sourceId: params.sourceId ?? null,
      idempotencyKey: params.idempotencyKey ?? null,
      metadata: params.metadata,
      occurredAt,
    });
    // Threshold alerts only matter when usage actually moved; a pure
    // duplicate re-report cannot cross a new threshold.
    await evaluateThresholdAlerts({
      organizationId: params.organizationId,
      metric: params.metric,
      periodKey: period.key,
      actor: params.actor,
      env: params.env,
      now: occurredAt,
    }).catch((err: any) =>
      console.error('[usage] threshold alert evaluation failed:', formatSmsPersistErrorForLog(err))
    );
    return { recorded: true, duplicate };
  } catch (err: any) {
    console.error(
      `[usage] failed to meter ${params.metric} for org ${params.organizationId}:`,
      formatSmsPersistErrorForLog(err)
    );
    await auditUsage(
      params.organizationId,
      params.actor,
      'usage.meter_failed',
      params.metric,
      'error',
      String(formatSmsPersistErrorForLog(err)),
      { quantity: params.quantity, sourceId: params.sourceId ?? null, periodKey: period.key }
    );
    return { recorded: false, duplicate: false, error: String(formatSmsPersistErrorForLog(err)) };
  }
}

async function evaluateThresholdAlerts(params: {
  organizationId: number;
  metric: UsageMetric;
  periodKey: string;
  actor?: ActorFields;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}): Promise<UsageAlertRecord[]> {
  const effective = await getEffectivePlan(params.organizationId, {
    env: params.env,
    now: params.now,
  });
  const cap = capForMetric(effective, params.metric);
  if (cap == null || cap <= 0) return []; // unlimited (incl. legacy): no thresholds
  const totals = await getUsageTotals(params.organizationId, params.periodKey);
  const used = capUnitsUsed(params.metric, totals[params.metric]);
  const percent = (used / cap) * 100;
  const created: UsageAlertRecord[] = [];
  for (const threshold of USAGE_ALERT_THRESHOLDS) {
    if (percent < threshold) continue;
    const alert = await recordUsageAlertIfAbsent({
      organizationId: params.organizationId,
      metric: params.metric,
      periodKey: params.periodKey,
      thresholdPercent: threshold,
      used,
      cap,
    });
    if (alert) {
      created.push(alert);
      await auditUsage(
        params.organizationId,
        params.actor,
        'usage.threshold_alert',
        params.metric,
        'success',
        null,
        { thresholdPercent: threshold, used, cap, periodKey: params.periodKey, planId: effective.planId }
      );
    }
  }
  return created;
}

// Convenience wrappers for the real dispatch paths -------------------

export function meterSmsSegments(params: {
  organizationId: number;
  segments: number;
  providerMessageId?: string | null;
  /** Send-attempt idempotency key; fallback when no provider id. */
  idempotencyKey?: string | null;
  actor?: ActorFields;
}): Promise<MeterResult> {
  const sourceId = params.providerMessageId || params.idempotencyKey || null;
  return meterUsage({
    organizationId: params.organizationId,
    metric: USAGE_METRICS.SMS_SEGMENT,
    quantity: params.segments,
    sourceType: 'sms_message',
    sourceId,
    idempotencyKey: sourceId ? `sms:${sourceId}` : null,
    actor: params.actor,
  });
}

/**
 * Meter one AI call. Call at confirmed start (durationSeconds null ->
 * 0 minutes recorded, call still counts against the cap) and again on
 * completion/status with the real duration/tokens; the idempotent
 * record is raised, never double-counted.
 */
export async function meterAiCall(params: {
  organizationId: number;
  callControlId: string;
  durationSeconds?: number | null;
  tokens?: number | null;
  actor?: ActorFields;
}): Promise<MeterResult> {
  const minutes =
    params.durationSeconds != null && params.durationSeconds > 0
      ? Math.round((params.durationSeconds / 60) * 1000) / 1000
      : 0;
  const result = await meterUsage({
    organizationId: params.organizationId,
    metric: USAGE_METRICS.AI_CALL_MINUTE,
    quantity: minutes,
    sourceType: 'ai_call',
    sourceId: params.callControlId,
    idempotencyKey: `ai_call:${params.callControlId}`,
    metadata: { durationSeconds: params.durationSeconds ?? null },
    actor: params.actor,
  });
  if (params.tokens != null && params.tokens > 0) {
    await meterUsage({
      organizationId: params.organizationId,
      metric: USAGE_METRICS.AI_TOKENS,
      quantity: params.tokens,
      sourceType: 'ai_call',
      sourceId: params.callControlId,
      idempotencyKey: `ai_call_tokens:${params.callControlId}`,
      actor: params.actor,
    });
  }
  return result;
}

export function meterContactCreated(params: {
  organizationId: number;
  leadId: string | number;
  actor?: ActorFields;
}): Promise<MeterResult> {
  return meterUsage({
    organizationId: params.organizationId,
    metric: USAGE_METRICS.CONTACT_CREATED,
    quantity: 1,
    sourceType: 'lead',
    sourceId: String(params.leadId),
    idempotencyKey: `lead:${params.leadId}`,
    actor: params.actor,
  });
}

/** Bulk variant for lead import: one threshold evaluation per batch. */
export async function meterContactsCreated(params: {
  organizationId: number;
  leadIds: Array<string | number>;
  actor?: ActorFields;
}): Promise<{ recorded: number; duplicates: number; failed: number }> {
  const period = usagePeriodFor(new Date());
  let recorded = 0;
  let duplicates = 0;
  let failed = 0;
  let lastError: string | null = null;
  for (const leadId of params.leadIds) {
    try {
      const result = await recordUsage({
        organizationId: params.organizationId,
        metric: USAGE_METRICS.CONTACT_CREATED,
        quantity: 1,
        periodKey: period.key,
        sourceType: 'lead',
        sourceId: String(leadId),
        idempotencyKey: `lead:${leadId}`,
        occurredAt: new Date(),
      });
      if (result.duplicate) duplicates += 1;
      else recorded += 1;
    } catch (err: any) {
      failed += 1;
      lastError = String(formatSmsPersistErrorForLog(err));
    }
  }
  if (failed > 0) {
    console.error(
      `[usage] failed to meter ${failed} contact_created events for org ${params.organizationId}:`,
      lastError
    );
    await auditUsage(
      params.organizationId,
      params.actor,
      'usage.meter_failed',
      USAGE_METRICS.CONTACT_CREATED,
      'error',
      lastError,
      { failed, recorded, periodKey: period.key }
    );
  }
  if (recorded > 0) {
    await evaluateThresholdAlerts({
      organizationId: params.organizationId,
      metric: USAGE_METRICS.CONTACT_CREATED,
      periodKey: period.key,
      actor: params.actor,
    }).catch((err: any) =>
      console.error('[usage] threshold alert evaluation failed:', formatSmsPersistErrorForLog(err))
    );
  }
  return { recorded, duplicates, failed };
}

/**
 * Email metering (MCA-046): the email job handler cap-checks
 * (checkUsageCap EMAIL_SENT) before sending and calls this after a
 * confirmed send, keyed by provider message/job id.
 */
export function meterEmailSent(params: {
  organizationId: number;
  providerMessageId?: string | null;
  jobId?: string | number | null;
  actor?: ActorFields;
}): Promise<MeterResult> {
  const sourceId =
    params.providerMessageId || (params.jobId != null ? `job:${params.jobId}` : null);
  return meterUsage({
    organizationId: params.organizationId,
    metric: USAGE_METRICS.EMAIL_SENT,
    quantity: 1,
    sourceType: 'email',
    sourceId,
    idempotencyKey: sourceId ? `email:${sourceId}` : null,
    actor: params.actor,
  });
}

// ---------- Usage summary (API) ----------

export interface MetricUsageView {
  metric: UsageMetric;
  label: string;
  capUnit: string;
  quantityUnit: string;
  /** Cap-units used this period. */
  used: number;
  /** Raw recorded quantity (minutes for AI calls; else = used). */
  quantity: number;
  eventCount: number;
  cap: number | null;
  remaining: number | null;
  percentUsed: number | null;
  /** Thresholds (80/100) currently crossed, whether or not alerted yet. */
  thresholdsCrossed: number[];
}

export interface UsageSummary {
  period: { key: string; start: string; end: string; timezone: 'UTC' };
  planId: string;
  planName: string | null;
  subscriptionStatus: string;
  grandfathered: boolean;
  enforcement: 'block';
  /** False when the usage store could not be read (pre-migration). */
  storeAvailable: boolean;
  metrics: MetricUsageView[];
  alerts: Array<{
    metric: UsageMetric;
    thresholdPercent: number;
    used: number;
    cap: number;
    periodKey: string;
    createdAt: string;
  }>;
  channels: {
    email: { handlerConfigured: boolean; note: string };
  };
}

export async function getUsageSummary(
  organizationId: number,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {}
): Promise<UsageSummary> {
  const now = opts.now ?? new Date();
  const period = usagePeriodFor(now);
  const effective = await getEffectivePlan(organizationId, { env: opts.env, now });

  let storeAvailable = true;
  let totals: Record<UsageMetric, MetricTotals>;
  let alerts: UsageAlertRecord[] = [];
  try {
    totals = await getUsageTotals(organizationId, period.key);
    alerts = await listUsageAlerts(organizationId, period.key);
  } catch (err: any) {
    // Honest unconfigured state (e.g. migration 0011 not applied yet):
    // zeros are NOT presented as real usage; storeAvailable says so.
    console.warn('[usage] summary store unavailable:', formatSmsPersistErrorForLog(err));
    storeAvailable = false;
    totals = Object.fromEntries(
      ALL_USAGE_METRICS.map((m) => [m, { quantity: 0, eventCount: 0 }])
    ) as Record<UsageMetric, MetricTotals>;
  }

  const metrics = ALL_USAGE_METRICS.map((metric): MetricUsageView => {
    const def = METRIC_DEFINITIONS[metric];
    const cap = capForMetric(effective, metric);
    const used = capUnitsUsed(metric, totals[metric]);
    const percentUsed = cap != null && cap > 0 ? (used / cap) * 100 : null;
    return {
      metric,
      label: def.label,
      capUnit: def.capUnit,
      quantityUnit: def.quantityUnit,
      used,
      quantity: totals[metric].quantity,
      eventCount: totals[metric].eventCount,
      cap,
      remaining: cap != null ? Math.max(0, cap - used) : null,
      percentUsed,
      thresholdsCrossed:
        percentUsed == null
          ? []
          : USAGE_ALERT_THRESHOLDS.filter((t) => percentUsed >= t),
    };
  });

  return {
    period: {
      key: period.key,
      start: period.start.toISOString(),
      end: period.end.toISOString(),
      timezone: 'UTC',
    },
    planId: effective.planId,
    planName: effective.plan?.name ?? null,
    subscriptionStatus: effective.trialExpired ? 'trial_expired' : effective.status,
    grandfathered: effective.source === 'grandfathered_legacy',
    enforcement: 'block',
    storeAvailable,
    metrics,
    alerts: alerts.map((a) => ({
      metric: a.metric,
      thresholdPercent: a.thresholdPercent,
      used: a.used,
      cap: a.cap,
      periodKey: a.periodKey,
      createdAt: a.createdAt.toISOString(),
    })),
    channels: {
      email: (() => {
        const configured = Boolean(
          String(process.env.EMAIL_PROVIDER_URL || '').trim() &&
            String(process.env.EMAIL_PROVIDER_API_KEY || '').trim()
        );
        return {
          handlerConfigured: configured,
          note: configured
            ? 'Email sending is configured; confirmed sends are metered here.'
            : 'No email send handler is configured (EMAIL_PROVIDER_URL + EMAIL_PROVIDER_API_KEY unset); email sending fails closed and nothing is metered.',
        };
      })(),
    },
  };
}
