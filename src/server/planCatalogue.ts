/**
 * Plan catalogue (Sprint 3, MCA-027).
 *
 * Plans are configuration, not code constants with invented prices: the
 * built-in defaults below are clearly-labelled TEST plans (no display
 * price, no Stripe price id) and the real catalogue is supplied per
 * environment via BILLING_PLANS_JSON plus STRIPE_PRICE_<PLAN> env vars
 * pointing at prices created in the Stripe dashboard (test mode first).
 *
 * BILLING_PLANS_JSON shape: a JSON array of plan objects, or
 * {"plans": [...]}. Each plan: { id, name, description?, trialDays?,
 * seats?, usageCaps? {smsPerMonth, aiCallsPerMonth, emailsPerMonth,
 * leads}, features? [..], purchasable?, stripePriceId?,
 * displayPrice? }. A null seat/cap value means unlimited. When the
 * override is present it REPLACES the default purchasable catalogue
 * (the internal `legacy` grandfather plan is always retained). An
 * invalid override is an error: billing routes fail closed (503)
 * rather than selling from a catalogue nobody approved. The plan gate
 * is the one exception — it falls back to the default entry for a
 * known plan id so a catalogue typo cannot lock an existing org out
 * of features it already had (see planGate.ts).
 */

export interface PlanUsageCaps {
  smsPerMonth: number | null;
  aiCallsPerMonth: number | null;
  emailsPerMonth: number | null;
  leads: number | null;
}

export interface PlanDefinition {
  id: string;
  name: string;
  description: string;
  /** True for the built-in defaults: not real commercial offers. */
  testOnly: boolean;
  purchasable: boolean;
  trialDays: number;
  /** Null = unlimited seats. */
  seats: number | null;
  usageCaps: PlanUsageCaps;
  features: string[];
  /** From BILLING_PLANS_JSON only; STRIPE_PRICE_<PLAN> env wins. */
  stripePriceId: string | null;
  /** Operator-supplied display string; never invented here. */
  displayPrice: string | null;
}

export const PLAN_FEATURES = {
  CORE_CRM: 'core_crm',
  SMS: 'sms',
  EMAIL_OUTREACH: 'email_outreach',
  AI_CALLING: 'ai_calling',
  SENDER_REGISTRY: 'sender_registry',
  AUTOMATION_QUEUE: 'automation_queue',
  ADVANCED_ANALYTICS: 'advanced_analytics',
  API_ACCESS: 'api_access',
  MULTI_ORG: 'multi_org',
} as const;

export const ALL_PLAN_FEATURES: string[] = Object.values(PLAN_FEATURES);

/**
 * Grandfather plan for organisations that predate billing (including
 * the existing production org): no subscription row = legacy, full
 * features, unlimited seats/caps. Existing usage is never locked out
 * by shipping billing; an org leaves legacy only by starting a trial
 * or checkout, after which its subscription row governs.
 */
export const LEGACY_PLAN: PlanDefinition = {
  id: 'legacy',
  name: 'Legacy (grandfathered)',
  description:
    'Pre-billing organisation: full access, no subscription. Replaced only when the org starts a trial or checkout.',
  testOnly: false,
  purchasable: false,
  trialDays: 0,
  seats: null,
  usageCaps: { smsPerMonth: null, aiCallsPerMonth: null, emailsPerMonth: null, leads: null },
  features: [...ALL_PLAN_FEATURES],
  stripePriceId: null,
  displayPrice: null,
};

const TEST_LABEL = 'TEST PLAN — configure real pricing via BILLING_PLANS_JSON + STRIPE_PRICE_* env vars.';

export const DEFAULT_TEST_PLANS: PlanDefinition[] = [
  {
    id: 'trial',
    name: 'Trial (test)',
    description: `${TEST_LABEL} Card-free local trial; full feature taste, low caps.`,
    testOnly: true,
    purchasable: true,
    trialDays: 14,
    seats: 2,
    usageCaps: { smsPerMonth: 200, aiCallsPerMonth: 20, emailsPerMonth: 500, leads: 500 },
    features: [
      PLAN_FEATURES.CORE_CRM,
      PLAN_FEATURES.SMS,
      PLAN_FEATURES.EMAIL_OUTREACH,
      PLAN_FEATURES.AI_CALLING,
      PLAN_FEATURES.SENDER_REGISTRY,
      PLAN_FEATURES.AUTOMATION_QUEUE,
      PLAN_FEATURES.ADVANCED_ANALYTICS,
    ],
    stripePriceId: null,
    displayPrice: null,
  },
  {
    id: 'starter',
    name: 'Starter (test)',
    description: `${TEST_LABEL} Core CRM, SMS, email and AI calling for a small team.`,
    testOnly: true,
    purchasable: true,
    trialDays: 14,
    seats: 3,
    usageCaps: { smsPerMonth: 1000, aiCallsPerMonth: 100, emailsPerMonth: 5000, leads: 5000 },
    features: [
      PLAN_FEATURES.CORE_CRM,
      PLAN_FEATURES.SMS,
      PLAN_FEATURES.EMAIL_OUTREACH,
      PLAN_FEATURES.AI_CALLING,
      PLAN_FEATURES.SENDER_REGISTRY,
    ],
    stripePriceId: null,
    displayPrice: null,
  },
  {
    id: 'pro',
    name: 'Pro (test)',
    description: `${TEST_LABEL} Adds the durable automation queue and advanced analytics.`,
    testOnly: true,
    purchasable: true,
    trialDays: 14,
    seats: 10,
    usageCaps: { smsPerMonth: 10000, aiCallsPerMonth: 1000, emailsPerMonth: 50000, leads: 50000 },
    features: [
      PLAN_FEATURES.CORE_CRM,
      PLAN_FEATURES.SMS,
      PLAN_FEATURES.EMAIL_OUTREACH,
      PLAN_FEATURES.AI_CALLING,
      PLAN_FEATURES.SENDER_REGISTRY,
      PLAN_FEATURES.AUTOMATION_QUEUE,
      PLAN_FEATURES.ADVANCED_ANALYTICS,
    ],
    stripePriceId: null,
    displayPrice: null,
  },
  {
    id: 'agency',
    name: 'Agency (test)',
    description: `${TEST_LABEL} Adds API access and multi-org management.`,
    testOnly: true,
    purchasable: true,
    trialDays: 14,
    seats: 25,
    usageCaps: { smsPerMonth: null, aiCallsPerMonth: null, emailsPerMonth: null, leads: null },
    features: [...ALL_PLAN_FEATURES],
    stripePriceId: null,
    displayPrice: null,
  },
];

export interface PlanCatalogue {
  plans: PlanDefinition[];
  source: 'default-test' | 'env';
  /** Set when BILLING_PLANS_JSON is present but invalid. */
  error: string | null;
}

function capOrNull(value: unknown, fallback: number | null): number | null {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
  return fallback;
}

function normalizePlan(raw: any): PlanDefinition {
  if (!raw || typeof raw !== 'object') throw new Error('each plan must be an object');
  const id = String(raw.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error(`invalid plan id: ${JSON.stringify(raw.id)}`);
  if (id === LEGACY_PLAN.id) throw new Error('plan id "legacy" is reserved for grandfathered orgs');
  const name = String(raw.name || '').trim();
  if (!name) throw new Error(`plan ${id} is missing a name`);
  const caps = raw.usageCaps && typeof raw.usageCaps === 'object' ? raw.usageCaps : {};
  return {
    id,
    name,
    description: String(raw.description || ''),
    testOnly: raw.testOnly === true,
    purchasable: raw.purchasable !== false,
    trialDays: capOrNull(raw.trialDays, 0) ?? 0,
    seats: raw.seats === undefined ? null : capOrNull(raw.seats, null),
    usageCaps: {
      smsPerMonth: caps.smsPerMonth === undefined ? null : capOrNull(caps.smsPerMonth, null),
      aiCallsPerMonth: caps.aiCallsPerMonth === undefined ? null : capOrNull(caps.aiCallsPerMonth, null),
      emailsPerMonth: caps.emailsPerMonth === undefined ? null : capOrNull(caps.emailsPerMonth, null),
      leads: caps.leads === undefined ? null : capOrNull(caps.leads, null),
    },
    features: Array.isArray(raw.features)
      ? raw.features.map((f: any) => String(f).trim()).filter(Boolean)
      : [],
    stripePriceId: raw.stripePriceId ? String(raw.stripePriceId).trim() : null,
    displayPrice: raw.displayPrice ? String(raw.displayPrice) : null,
  };
}

export function loadPlanCatalogue(env: NodeJS.ProcessEnv = process.env): PlanCatalogue {
  const raw = env.BILLING_PLANS_JSON?.trim();
  if (!raw) {
    return { plans: [...DEFAULT_TEST_PLANS, LEGACY_PLAN], source: 'default-test', error: null };
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed?.plans;
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error('BILLING_PLANS_JSON must be a non-empty array of plans (or {"plans":[...]})');
    }
    const plans = list.map(normalizePlan);
    const seen = new Set<string>();
    for (const plan of plans) {
      if (seen.has(plan.id)) throw new Error(`duplicate plan id: ${plan.id}`);
      seen.add(plan.id);
    }
    return { plans: [...plans, LEGACY_PLAN], source: 'env', error: null };
  } catch (err: any) {
    return {
      plans: [...DEFAULT_TEST_PLANS, LEGACY_PLAN],
      source: 'env',
      error: `Invalid BILLING_PLANS_JSON: ${err?.message || err}`,
    };
  }
}

export function getPlan(
  planId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): PlanDefinition | null {
  if (!planId) return null;
  const id = String(planId).trim().toLowerCase();
  const catalogue = loadPlanCatalogue(env);
  // On an invalid override the catalogue already carries the defaults,
  // which is the documented gate fallback (see header).
  return catalogue.plans.find((p) => p.id === id) || null;
}

export function purchasablePlans(env: NodeJS.ProcessEnv = process.env): PlanDefinition[] {
  return loadPlanCatalogue(env).plans.filter((p) => p.purchasable);
}

/** Env var carrying the Stripe price id for a plan, e.g. STRIPE_PRICE_PRO. */
export function stripePriceEnvVar(planId: string): string {
  return `STRIPE_PRICE_${planId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

/** STRIPE_PRICE_<PLAN> env wins over a price id inside BILLING_PLANS_JSON. */
export function resolveStripePriceId(
  plan: PlanDefinition,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const fromEnv = env[stripePriceEnvVar(plan.id)]?.trim();
  return fromEnv || plan.stripePriceId || null;
}

/** Reverse lookup used by webhook sync when metadata lacks a plan id. */
export function planIdForStripePriceId(
  priceId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!priceId) return null;
  for (const plan of loadPlanCatalogue(env).plans) {
    if (resolveStripePriceId(plan, env) === priceId) return plan.id;
  }
  return null;
}

/**
 * Tier rank for requirePlan({minPlanId}): catalogue order, legacy above
 * all (grandfathered orgs are never "below" a paid tier).
 */
export function planRank(planId: string, env: NodeJS.ProcessEnv = process.env): number {
  if (planId === LEGACY_PLAN.id) return Number.POSITIVE_INFINITY;
  const idx = loadPlanCatalogue(env).plans.findIndex((p) => p.id === planId);
  return idx === -1 ? -1 : idx;
}
