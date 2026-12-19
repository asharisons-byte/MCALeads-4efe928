/**
 * AI cost ledger, budgets, model routing and the explicit redact-lead
 * action (Sprint 6 batch A, MCA-044).
 *
 * Honesty rules (same as MCA-042 cost-per-conversation):
 * - Ledger entries derive ONLY from real metering (usage_records).
 *   Provider/model/agent come from usage metadata when the metering
 *   path reported them; otherwise NULL ("unreported"), never guessed.
 * - Cost = quantity × operator-configured env rate (COST_PER_*_USD,
 *   shared with callQualityService). No rate = cost NULL with the
 *   reason stated. Nothing is estimated.
 * - Budgets: an active block_ai budget pauses AI-spend actions when
 *   month-to-date ledger cost reaches the limit, or when cost cannot
 *   be verified (unrated usage present / store unavailable for a
 *   non-grandfathered org) — fail closed, audited. Core CRM is never
 *   blocked; the grandfathered legacy org is only ever subject to a
 *   budget it set itself, and pre-migration (no budget can exist)
 *   it is never locked out.
 */
import {
  getAiBudget,
  insertAiBudget,
  insertAiBudgetAlertIfAbsent,
  listAiBudgetAlerts,
  listAiBudgets,
  listAiCostEntries,
  listAiModelRoutingPolicies,
  updateAiBudget,
  upsertAiCostEntry,
  upsertAiModelRoutingPolicy,
  CostAttributionStoreUnavailableError,
  type AiBudget,
  type AiCostEntry,
} from '../db/costAttributionRepository.js';
import { listUsageRecords, USAGE_METRICS } from '../db/usageRepository.js';
import { getDbLeadById, updateDbLead } from '../db/repository.js';
import { COST_RATE_ENV, costRatesFromEnv } from './callQualityService.js';
import {
  auditCalling,
  callingBad,
  callingForbidden,
  callingNotFound,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';
import { getEffectivePlan } from './planGate.js';
import { usagePeriodFor } from './usageMetering.js';
import { hasPermission } from '../utils/permissions.js';

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export const COST_UNITS: Record<string, string> = {
  [USAGE_METRICS.SMS_SEGMENT]: 'segments',
  [USAGE_METRICS.AI_CALL_MINUTE]: 'minutes',
  [USAGE_METRICS.AI_TOKENS]: 'tokens',
  [USAGE_METRICS.EMAIL_SENT]: 'emails',
};

function metadataString(metadata: unknown, keys: string[]): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const obj = metadata as Record<string, unknown>;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200);
  }
  return null;
}

/** Build one ledger entry from one real usage record (pure). */
export function costEntryFromUsage(
  record: {
    id: number; organizationId: number; metric: string; quantity: number;
    periodKey: string; sourceType: string | null; sourceId: string | null;
    idempotencyKey: string | null; metadata: unknown; occurredAt: Date;
  },
  env: NodeJS.ProcessEnv = process.env
): AiCostEntry {
  const rates = costRatesFromEnv(env);
  const rate = rates[record.metric] ?? null;
  const rateEnv = COST_RATE_ENV[record.metric];
  return {
    id: null,
    organizationId: record.organizationId,
    periodKey: record.periodKey,
    metric: record.metric,
    provider: metadataString(record.metadata, ['provider', 'providerName']),
    model: metadataString(record.metadata, ['model']),
    agentKey: metadataString(record.metadata, ['agentKey', 'agent', 'agentId']),
    quantity: record.quantity,
    unit: COST_UNITS[record.metric] ?? 'units',
    unitRateUsd: rate,
    costUsd: rate != null ? round4(record.quantity * rate) : null,
    currency: 'USD',
    usageRecordId: record.id,
    sourceType: record.sourceType,
    sourceId: record.sourceId,
    idempotencyKey: record.idempotencyKey,
    rateSource: rate != null && rateEnv ? `env:${rateEnv}` : 'unconfigured',
    metadata: {
      campaignId: metadataString(record.metadata, ['campaignId']),
      sequenceId: metadataString(record.metadata, ['sequenceId']),
    },
    occurredAt: record.occurredAt,
    createdAt: null,
    updatedAt: null,
  };
}

export interface LedgerSummary {
  periodKey: string;
  storeAvailable: boolean;
  usageAvailable: boolean;
  entries: AiCostEntry[];
  entryCount: number;
  /** Sum of rated entries; NULL when nothing is rated. */
  totalCostUsd: number | null;
  /** True only when every entry with quantity > 0 has a configured rate. */
  costComplete: boolean;
  unratedMetrics: string[];
  byMetric: Array<{
    metric: string; unit: string; quantity: number; eventCount: number;
    unitRateUsd: number | null; rateEnv: string | null; costUsd: number | null;
  }>;
  byProviderModelAgent: Array<{
    provider: string | null; model: string | null; agentKey: string | null;
    metric: string; quantity: number; eventCount: number; costUsd: number | null;
  }>;
  note: string;
}

function summariseEntries(
  periodKey: string,
  entries: AiCostEntry[],
  env: NodeJS.ProcessEnv,
  storeAvailable: boolean,
  usageAvailable: boolean
): LedgerSummary {
  const rates = costRatesFromEnv(env);
  const metrics = Object.keys(COST_RATE_ENV);
  const byMetric = metrics.map((metric) => {
    const rows = entries.filter((e) => e.metric === metric);
    const quantity = rows.reduce((sum, e) => sum + e.quantity, 0);
    const rated = rows.filter((e) => e.costUsd != null);
    return {
      metric,
      unit: COST_UNITS[metric] ?? 'units',
      quantity: Math.round(quantity * 1000) / 1000,
      eventCount: rows.length,
      unitRateUsd: rates[metric] ?? null,
      rateEnv: COST_RATE_ENV[metric] ?? null,
      costUsd: rated.length ? round4(rated.reduce((s, e) => s + (e.costUsd ?? 0), 0)) : null,
    };
  });
  const groups = new Map<string, LedgerSummary['byProviderModelAgent'][number] & { rated: number }>();
  for (const e of entries) {
    const key = [e.provider ?? '', e.model ?? '', e.agentKey ?? '', e.metric].join('|');
    const group = groups.get(key) ?? {
      provider: e.provider, model: e.model, agentKey: e.agentKey, metric: e.metric,
      quantity: 0, eventCount: 0, costUsd: null, rated: 0,
    };
    group.quantity = Math.round((group.quantity + e.quantity) * 1000) / 1000;
    group.eventCount += 1;
    if (e.costUsd != null) {
      group.costUsd = round4((group.costUsd ?? 0) + e.costUsd);
      group.rated += 1;
    }
    groups.set(key, group);
  }
  const unratedMetrics = byMetric
    .filter((m) => m.quantity > 0 && m.unitRateUsd == null)
    .map((m) => m.metric);
  const ratedEntries = entries.filter((e) => e.costUsd != null);
  const totalCostUsd = ratedEntries.length
    ? round4(ratedEntries.reduce((s, e) => s + (e.costUsd ?? 0), 0))
    : null;
  const costComplete = usageAvailable && unratedMetrics.length === 0 &&
    (entries.length > 0 || totalCostUsd != null || byMetric.every((m) => m.quantity === 0));
  return {
    periodKey,
    storeAvailable,
    usageAvailable,
    entries,
    entryCount: entries.length,
    totalCostUsd,
    costComplete,
    unratedMetrics,
    byMetric,
    byProviderModelAgent: [...groups.values()].map(({ rated, ...g }) => g),
    note: !storeAvailable
      ? 'Cost ledger storage is not available yet (migration 0014 not applied); quantities below are computed live from metering and nothing is persisted.'
      : !usageAvailable
        ? 'Usage metering store unavailable; no cost can be computed.'
        : totalCostUsd == null && entries.some((e) => e.quantity > 0)
          ? 'No unit rates configured (COST_PER_*_USD env); quantities are real metering, cost is unknown — never estimated.'
          : unratedMetrics.length
            ? `Partial cost only: no rate configured for ${unratedMetrics.join(', ')}; totals exclude that usage.`
            : entries.length === 0
              ? 'No metered usage in this period yet.'
              : 'Computed from metered usage × configured unit rates only. Provider/model/agent are shown only when metering reported them.',
  };
}

/**
 * Sync the persisted ledger from usage_records for one org+period
 * (idempotent per usage record), then return the summary. When the
 * ledger store is unavailable (pre-0014) the summary is computed live
 * from metering with storeAvailable=false — reads degrade, nothing
 * is fabricated or persisted.
 */
export async function syncAndSummariseLedger(
  organizationId: number,
  opts: { periodKey?: string; now?: Date; env?: NodeJS.ProcessEnv } = {}
): Promise<LedgerSummary> {
  const env = opts.env ?? process.env;
  const periodKey = opts.periodKey || usagePeriodFor(opts.now ?? new Date()).key;
  if (!/^\d{4}-\d{2}$/.test(periodKey)) throw callingBad('period must be YYYY-MM');

  let records: Awaited<ReturnType<typeof listUsageRecords>> = [];
  let usageAvailable = true;
  try {
    records = await listUsageRecords(organizationId, periodKey);
  } catch (err: any) {
    console.warn('[ai-cost] usage records unavailable:', err?.message || err);
    usageAvailable = false;
  }
  const derived = records
    .filter((r) => COST_RATE_ENV[r.metric])
    .map((r) => costEntryFromUsage(r, env));

  let storeAvailable = true;
  let entries = derived;
  try {
    for (const entry of derived) {
      await upsertAiCostEntry(entry);
    }
    entries = await listAiCostEntries(organizationId, periodKey);
  } catch (err: any) {
    if (err instanceof CostAttributionStoreUnavailableError) {
      storeAvailable = false;
    } else {
      throw err;
    }
  }
  return summariseEntries(periodKey, entries, env, storeAvailable, usageAvailable);
}

export function publicCostEntry(e: AiCostEntry) {
  return {
    id: e.id, periodKey: e.periodKey, metric: e.metric,
    provider: e.provider, model: e.model, agentKey: e.agentKey,
    quantity: e.quantity, unit: e.unit,
    unitRateUsd: e.unitRateUsd, costUsd: e.costUsd, currency: e.currency,
    usageRecordId: e.usageRecordId, sourceType: e.sourceType, sourceId: e.sourceId,
    rateSource: e.rateSource,
    occurredAt: e.occurredAt?.toISOString() ?? null,
  };
}

export async function costLedgerView(
  organizationId: number,
  opts: { periodKey?: string; env?: NodeJS.ProcessEnv } = {}
) {
  const summary = await syncAndSummariseLedger(organizationId, opts);
  const { entries, ...rest } = summary;
  return {
    ...rest,
    entries: [...entries]
      .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
      .slice(0, 200)
      .map(publicCostEntry),
  };
}

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

export function publicBudget(b: AiBudget) {
  return {
    id: b.id, name: b.name, periodType: b.periodType,
    monthlyLimitUsd: b.monthlyLimitUsd,
    alertThresholdPercent: b.alertThresholdPercent,
    enforcement: b.enforcement, isActive: b.isActive,
    createdByUserId: b.createdByUserId,
    archivedAt: b.archivedAt?.toISOString() ?? null,
    createdAt: b.createdAt?.toISOString() ?? null,
    updatedAt: b.updatedAt?.toISOString() ?? null,
  };
}

export interface BudgetStatus {
  budget: ReturnType<typeof publicBudget>;
  periodKey: string;
  spentUsd: number | null;
  costComplete: boolean;
  percentUsed: number | null;
  state: 'ok' | 'alert' | 'exceeded' | 'unknown' | 'inactive';
  note: string;
}

export function budgetStatusFor(
  budget: AiBudget, summary: LedgerSummary
): BudgetStatus {
  const base = {
    budget: publicBudget(budget),
    periodKey: summary.periodKey,
    spentUsd: summary.totalCostUsd,
    costComplete: summary.costComplete,
  };
  if (!budget.isActive || budget.archivedAt) {
    return { ...base, percentUsed: null, state: 'inactive', note: 'Budget is inactive; it does not alert or block.' };
  }
  if (summary.totalCostUsd == null || !summary.costComplete) {
    return {
      ...base, percentUsed: null, state: 'unknown',
      note: summary.totalCostUsd == null
        ? 'Spend unknown: no unit rates configured, so budget use cannot be verified.'
        : `Spend incomplete: unrated usage (${summary.unratedMetrics.join(', ')}) is excluded, so budget use cannot be verified.`,
    };
  }
  const percentUsed = budget.monthlyLimitUsd > 0
    ? Math.round((summary.totalCostUsd / budget.monthlyLimitUsd) * 1000) / 10
    : 100;
  if (summary.totalCostUsd >= budget.monthlyLimitUsd) {
    return {
      ...base, percentUsed, state: 'exceeded',
      note: budget.enforcement === 'block_ai'
        ? 'Budget reached: AI-spend actions are paused until next period or the limit is raised. Core CRM is unaffected.'
        : 'Budget reached (alert-only budget: AI actions are not blocked).',
    };
  }
  if (percentUsed >= budget.alertThresholdPercent) {
    return { ...base, percentUsed, state: 'alert', note: `Spend is at ${percentUsed}% of the monthly limit (alert threshold ${budget.alertThresholdPercent}%).` };
  }
  return { ...base, percentUsed, state: 'ok', note: 'Within budget.' };
}

async function recordBudgetAlerts(
  organizationId: number,
  budgets: AiBudget[],
  summary: LedgerSummary,
  actor?: CallingActor,
  ctx?: CallingCtx
) {
  for (const budget of budgets) {
    const status = budgetStatusFor(budget, summary);
    if (status.state !== 'alert' && status.state !== 'exceeded') continue;
    const thresholds = status.state === 'exceeded'
      ? [budget.alertThresholdPercent, 100]
      : [budget.alertThresholdPercent];
    for (const thresholdPercent of [...new Set(thresholds)]) {
      const created = await insertAiBudgetAlertIfAbsent({
        id: null, organizationId, budgetId: budget.id!,
        periodKey: summary.periodKey, thresholdPercent,
        spentUsd: summary.totalCostUsd!, limitUsd: budget.monthlyLimitUsd,
        createdAt: null, updatedAt: null,
      }).catch(() => null);
      if (created && actor && ctx) {
        await auditCalling(organizationId, actor, ctx, 'ai_budget.threshold_alert',
          'ai_budget', String(budget.id), 'success', null,
          { thresholdPercent, spentUsd: summary.totalCostUsd, limitUsd: budget.monthlyLimitUsd, periodKey: summary.periodKey });
      }
    }
  }
}

export async function budgetsView(
  organizationId: number,
  opts: { periodKey?: string; env?: NodeJS.ProcessEnv; actor?: CallingActor; ctx?: CallingCtx } = {}
) {
  let budgets: AiBudget[] = [];
  let storeAvailable = true;
  try {
    budgets = await listAiBudgets(organizationId);
  } catch (err: any) {
    if (err instanceof CostAttributionStoreUnavailableError) storeAvailable = false;
    else throw err;
  }
  const summary = await syncAndSummariseLedger(organizationId, opts);
  if (storeAvailable) {
    await recordBudgetAlerts(organizationId, budgets, summary, opts.actor, opts.ctx)
      .catch((err: any) => console.warn('[ai-cost] budget alert recording failed:', err?.message || err));
  }
  const alerts = storeAvailable
    ? await listAiBudgetAlerts(organizationId, summary.periodKey).catch(() => [])
    : [];
  return {
    storeAvailable: storeAvailable && summary.storeAvailable,
    periodKey: summary.periodKey,
    spentUsd: summary.totalCostUsd,
    costComplete: summary.costComplete,
    budgets: budgets.filter((b) => !b.archivedAt).map((b) => budgetStatusFor(b, summary)),
    alerts: alerts.map((a) => ({
      id: a.id, budgetId: a.budgetId, periodKey: a.periodKey,
      thresholdPercent: a.thresholdPercent, spentUsd: a.spentUsd, limitUsd: a.limitUsd,
      createdAt: a.createdAt?.toISOString() ?? null,
    })),
    note: storeAvailable
      ? 'Budgets pause AI-spend actions only (block_ai enforcement); core CRM is never blocked.'
      : 'Budget storage is not available yet (migration 0014 not applied); no budget can be set or enforced.',
  };
}

function validateBudgetInput(input: any, partial: boolean) {
  const patch: Partial<AiBudget> = {};
  if (!partial || input?.name !== undefined) {
    const name = String(input?.name || '').trim().slice(0, 120);
    if (!name) throw callingBad('name is required');
    patch.name = name;
  }
  if (!partial || input?.monthlyLimitUsd !== undefined) {
    const limit = Number(input?.monthlyLimitUsd);
    if (!Number.isFinite(limit) || limit < 0) {
      throw callingBad('monthlyLimitUsd must be a number >= 0');
    }
    patch.monthlyLimitUsd = round4(limit);
  }
  if (input?.alertThresholdPercent !== undefined) {
    const pct = Number(input.alertThresholdPercent);
    if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
      throw callingBad('alertThresholdPercent must be an integer 1..100');
    }
    patch.alertThresholdPercent = pct;
  } else if (!partial) patch.alertThresholdPercent = 80;
  if (input?.enforcement !== undefined) {
    const enforcement = String(input.enforcement);
    if (enforcement !== 'block_ai' && enforcement !== 'alert_only') {
      throw callingBad('enforcement must be block_ai or alert_only');
    }
    patch.enforcement = enforcement;
  } else if (!partial) patch.enforcement = 'block_ai';
  if (input?.isActive !== undefined) {
    if (typeof input.isActive !== 'boolean') throw callingBad('isActive must be a boolean');
    patch.isActive = input.isActive;
  } else if (!partial) patch.isActive = true;
  return patch;
}

export async function createBudget(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const patch = validateBudgetInput(input, false);
  const created = await insertAiBudget({
    id: null, organizationId, periodType: 'monthly',
    name: patch.name!, monthlyLimitUsd: patch.monthlyLimitUsd!,
    alertThresholdPercent: patch.alertThresholdPercent!,
    enforcement: patch.enforcement!, isActive: patch.isActive!,
    createdByUserId: actor.userId, archivedAt: null,
    createdAt: null, updatedAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'ai_budget.create',
    'ai_budget', String(created!.id), 'success', null, { ...patch });
  return budgetsView(organizationId, { actor, ctx });
}

export async function updateBudget(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number, input: any
) {
  const existing = await getAiBudget(organizationId, id);
  if (!existing || existing.archivedAt) throw callingNotFound('AI budget');
  const patch = validateBudgetInput(input, true);
  if (Object.keys(patch).length === 0) throw callingBad('No budget fields supplied');
  await updateAiBudget(organizationId, id, patch);
  await auditCalling(organizationId, actor, ctx, 'ai_budget.update',
    'ai_budget', String(id), 'success', null, { ...patch });
  return budgetsView(organizationId, { actor, ctx });
}

export async function archiveBudget(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const existing = await getAiBudget(organizationId, id);
  if (!existing || existing.archivedAt) throw callingNotFound('AI budget');
  await updateAiBudget(organizationId, id, { archivedAt: new Date(), isActive: false });
  await auditCalling(organizationId, actor, ctx, 'ai_budget.archive',
    'ai_budget', String(id), 'success');
  return budgetsView(organizationId, { actor, ctx });
}

// ---------------------------------------------------------------------------
// Budget enforcement hook (AI-spend actions only)
// ---------------------------------------------------------------------------

export interface AiBudgetDecision {
  allowed: boolean;
  code: string;
  reason: string;
  budgetId: number | null;
  spentUsd: number | null;
  limitUsd: number | null;
}

/**
 * Gate for AI-spend actions (AI SMS draft generation, Sophia eval
 * runs). Never gates core CRM. Denials are audited by the caller via
 * the returned code, and here when actor/ctx are supplied.
 */
export async function checkAiBudget(params: {
  organizationId: number;
  action: string;
  actor?: CallingActor;
  ctx?: CallingCtx;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<AiBudgetDecision> {
  const { organizationId, action } = params;
  const allow = (reason: string): AiBudgetDecision => ({
    allowed: true, code: 'AI_BUDGET_OK', reason, budgetId: null, spentUsd: null, limitUsd: null,
  });
  const deny = async (decision: AiBudgetDecision): Promise<AiBudgetDecision> => {
    if (params.actor && params.ctx) {
      await auditCalling(organizationId, params.actor, params.ctx,
        'ai_budget.block', 'ai_budget', String(decision.budgetId ?? 'none'),
        'denied', decision.code,
        { action, spentUsd: decision.spentUsd, limitUsd: decision.limitUsd });
    }
    return decision;
  };

  let budgets: AiBudget[];
  try {
    budgets = (await listAiBudgets(organizationId))
      .filter((b) => b.isActive && !b.archivedAt && b.enforcement === 'block_ai');
  } catch (err: any) {
    if (err instanceof CostAttributionStoreUnavailableError) {
      // Pre-migration no budget can exist (config mutations fail
      // closed), so there is nothing to enforce. The grandfathered
      // legacy org is never locked out; other orgs fail closed like
      // the usage-cap check does when its store is unreadable.
      const effective = await getEffectivePlan(organizationId, { env: params.env, now: params.now })
        .catch(() => null);
      if (!effective || effective.source === 'grandfathered_legacy') {
        return allow('Budget storage not available yet and no budget can be configured; AI action not budget-blocked.');
      }
      return deny({
        allowed: false, code: 'AI_BUDGET_STORE_UNAVAILABLE',
        reason: 'AI budget storage is unavailable, so budget compliance cannot be verified; AI-spend action paused (fail closed). Core CRM is unaffected.',
        budgetId: null, spentUsd: null, limitUsd: null,
      });
    }
    throw err;
  }
  if (budgets.length === 0) return allow('No active blocking AI budget configured.');

  const summary = await syncAndSummariseLedger(organizationId, {
    now: params.now, env: params.env,
  });
  if (params.actor && params.ctx) {
    await recordBudgetAlerts(organizationId, budgets, summary, params.actor, params.ctx)
      .catch(() => null);
  }
  for (const budget of budgets) {
    const status = budgetStatusFor(budget, summary);
    if (status.state === 'exceeded') {
      return deny({
        allowed: false, code: 'AI_BUDGET_EXCEEDED',
        reason: `AI budget "${budget.name}" reached ($${summary.totalCostUsd} of $${budget.monthlyLimitUsd} this month); AI-spend actions are paused. Core CRM is unaffected.`,
        budgetId: budget.id, spentUsd: summary.totalCostUsd, limitUsd: budget.monthlyLimitUsd,
      });
    }
    if (status.state === 'unknown') {
      return deny({
        allowed: false, code: 'AI_BUDGET_UNVERIFIABLE',
        reason: `AI budget "${budget.name}" cannot be verified (${status.note}) AI-spend actions are paused until unit rates are configured. Core CRM is unaffected.`,
        budgetId: budget.id, spentUsd: summary.totalCostUsd, limitUsd: budget.monthlyLimitUsd,
      });
    }
  }
  return allow('Within AI budget.');
}

// ---------------------------------------------------------------------------
// Model routing policy
// ---------------------------------------------------------------------------

export const MODEL_TASK_TYPES = [
  'sms_draft', 'sophia_eval', 'ai_call', 'summarise', 'classification',
] as const;

export function modelEnvName(taskType: string): string {
  return `AI_MODEL_${taskType.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

export interface ResolvedModel {
  taskType: string;
  provider: string | null;
  model: string | null;
  fallbackModel: string | null;
  source: 'org_policy' | 'env' | 'unavailable';
  note: string;
}

/** Org policy first, then env (AI_MODEL_<TASK>, AI_MODEL_DEFAULT), else honest unavailable. */
export async function resolveModelForTask(
  organizationId: number,
  taskType: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ResolvedModel> {
  const task = String(taskType || '').trim().toLowerCase();
  try {
    const policies = await listAiModelRoutingPolicies(organizationId);
    const policy = policies.find((p) => p.taskType === task && p.isActive);
    if (policy && (policy.preferredModel || policy.preferredProvider)) {
      return {
        taskType: task,
        provider: policy.preferredProvider,
        model: policy.preferredModel,
        fallbackModel: policy.fallbackModel,
        source: 'org_policy',
        note: 'Preferred model from the organisation routing policy. The configured provider still decides what actually runs; the model it reports is what the ledger records.',
      };
    }
  } catch (err: any) {
    if (!(err instanceof CostAttributionStoreUnavailableError)) throw err;
  }
  const envModel = String(env[modelEnvName(task)] || env.AI_MODEL_DEFAULT || '').trim() || null;
  if (envModel) {
    return {
      taskType: task, provider: null, model: envModel, fallbackModel: null,
      source: 'env',
      note: `Preferred model from env (${env[modelEnvName(task)] ? modelEnvName(task) : 'AI_MODEL_DEFAULT'}).`,
    };
  }
  return {
    taskType: task, provider: null, model: null, fallbackModel: null,
    source: 'unavailable',
    note: 'No model routing policy or env default configured; the provider default (if any) applies and is recorded as reported.',
  };
}

export async function modelRoutingView(
  organizationId: number, env: NodeJS.ProcessEnv = process.env
) {
  let policies: Awaited<ReturnType<typeof listAiModelRoutingPolicies>> = [];
  let storeAvailable = true;
  try {
    policies = await listAiModelRoutingPolicies(organizationId);
  } catch (err: any) {
    if (err instanceof CostAttributionStoreUnavailableError) storeAvailable = false;
    else throw err;
  }
  const resolved = await Promise.all(
    MODEL_TASK_TYPES.map((task) => resolveModelForTask(organizationId, task, env))
  );
  return {
    storeAvailable,
    taskTypes: MODEL_TASK_TYPES,
    policies: policies.map((p) => ({
      id: p.id, taskType: p.taskType, preferredProvider: p.preferredProvider,
      preferredModel: p.preferredModel, fallbackModel: p.fallbackModel,
      isActive: p.isActive, updatedByUserId: p.updatedByUserId,
      updatedAt: p.updatedAt?.toISOString() ?? null,
    })),
    resolved,
    envNames: [...MODEL_TASK_TYPES.map(modelEnvName), 'AI_MODEL_DEFAULT'],
  };
}

export async function upsertModelRoutingPolicy(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const taskType = String(input?.taskType || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{2,60}$/.test(taskType)) {
    throw callingBad('taskType must be a lowercase label (a-z, 0-9, _)', 'MODEL_TASK_INVALID');
  }
  const text = (value: unknown) => {
    const v = String(value ?? '').trim().slice(0, 200);
    return v || null;
  };
  const preferredProvider = text(input?.preferredProvider);
  const preferredModel = text(input?.preferredModel);
  const fallbackModel = text(input?.fallbackModel);
  if (!preferredProvider && !preferredModel) {
    throw callingBad('preferredProvider or preferredModel is required');
  }
  const isActive = input?.isActive === undefined ? true : input.isActive;
  if (typeof isActive !== 'boolean') throw callingBad('isActive must be a boolean');
  const saved = await upsertAiModelRoutingPolicy({
    id: null, organizationId, taskType, preferredProvider, preferredModel,
    fallbackModel, isActive, updatedByUserId: actor.userId,
    createdAt: null, updatedAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'ai_model_routing.update',
    'ai_model_routing_policy', String(saved?.id ?? taskType), 'success', null,
    { taskType, preferredProvider, preferredModel, fallbackModel, isActive });
  return modelRoutingView(organizationId);
}

// ---------------------------------------------------------------------------
// Explicit destructive redact-lead action (the ONLY stored-data redaction)
// ---------------------------------------------------------------------------

export const REDACT_LEAD_CONFIRM = 'REDACT_LEAD_PII';

/**
 * Permanently mask a lead's stored PII. Gated by leads.delete +
 * aiops.manage (route) and an exact confirm string; audited with the
 * field list only (never the erased values). The redaction policy
 * alone never does this.
 */
export async function redactLeadPii(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, leadId: number, input: any
) {
  if (!hasPermission(actor.role, 'leads.delete')) {
    throw callingForbidden(
      'Redacting stored lead PII requires the leads.delete permission',
      'PII_REDACT_FORBIDDEN');
  }
  if (String(input?.confirm || '') !== REDACT_LEAD_CONFIRM) {
    throw callingBad(
      `confirm must be exactly "${REDACT_LEAD_CONFIRM}" — this permanently masks the lead's stored phone, email, contact name and address`,
      'PII_REDACT_CONFIRM_REQUIRED');
  }
  const lead: any = await getDbLeadById(leadId).catch(() => null);
  if (!lead || lead.deletedAt || Number(lead.organizationId ?? 1) !== organizationId) {
    throw callingNotFound('Lead');
  }
  const fields = ['contactName', 'phone', 'phoneE164', 'email', 'address'];
  await updateDbLead(leadId, {
    contactName: '[redacted:contact_name]',
    phone: null,
    phoneE164: null,
    email: null,
    address: null,
  }, { skipDuplicateCheck: true });
  await auditCalling(organizationId, actor, ctx, 'pii.lead.redact',
    'lead', String(leadId), 'success', null,
    { fields, destructive: true, note: 'Stored PII masked by explicit operator action; erased values are not recorded.' });
  return {
    leadId,
    redactedFields: fields,
    note: 'Stored contact name, phone, email and address were permanently masked. Business name and pipeline data were left intact.',
  };
}
