/**
 * Server-side plan gates (Sprint 3, MCA-027).
 *
 * Effective plan resolution:
 * - No subscription row -> `legacy` grandfather plan (full access).
 *   This is deliberate: organisations that predate billing, including
 *   the existing production org, are never locked out by shipping
 *   billing, and the same fallback covers the window before migration
 *   0011 is applied (subscription lookup error -> legacy + warn).
 * - Subscription row -> its plan governs. active/trialing pass;
 *   past_due passes during the dunning grace window
 *   (BILLING_DUNNING_GRACE_DAYS, default 7, from pastDueSince) and is
 *   denied after it; canceled/unpaid/incomplete/paused and expired
 *   local trials are denied paid features. Core access (login, own
 *   data, billing routes themselves) is never plan-gated, so a denied
 *   org can always reach checkout/portal to recover.
 *
 * Denials are audited (action billing.plan_gate, outcome denied).
 */
import type { NextFunction, Response } from 'express';
import {
  getSubscriptionByOrg,
  type OrgSubscription,
} from '../db/billingRepository.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import type { AuthRequest } from '../middleware/auth.js';
import { auditActorFromRequest, recordAudit } from './auditLog.js';
import { isLocalTrialExpired } from './billingService.js';
import {
  getPlan,
  LEGACY_PLAN,
  planRank,
  type PlanDefinition,
} from './planCatalogue.js';

export interface EffectivePlan {
  plan: PlanDefinition | null;
  planId: string;
  /** Subscription status, or 'legacy' when grandfathered. */
  status: string;
  source: 'subscription' | 'grandfathered_legacy';
  subscription: OrgSubscription | null;
  trialExpired: boolean;
  dunning: {
    pastDueSince: Date | null;
    graceEndsAt: Date | null;
    inGrace: boolean;
    attempts: number;
    lastPaymentError: string | null;
  };
  /** True when the billing store could not be read (pre-migration). */
  storeUnavailable: boolean;
}

export function dunningGraceDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.BILLING_DUNNING_GRACE_DAYS);
  return Number.isFinite(n) && n >= 0 ? n : 7;
}

export async function getEffectivePlan(
  organizationId: number,
  opts: { env?: NodeJS.ProcessEnv; now?: Date } = {}
): Promise<EffectivePlan> {
  const now = opts.now ?? new Date();
  let subscription: OrgSubscription | null = null;
  let storeUnavailable = false;
  try {
    subscription = await getSubscriptionByOrg(organizationId);
  } catch (err: any) {
    // Pre-migration / transient DB error: grandfather rather than
    // lock an existing org out of its own workspace.
    storeUnavailable = true;
    console.warn('[billing] subscription lookup failed, treating org as legacy:', err?.message);
  }

  if (!subscription) {
    return {
      plan: LEGACY_PLAN,
      planId: LEGACY_PLAN.id,
      status: 'legacy',
      source: 'grandfathered_legacy',
      subscription: null,
      trialExpired: false,
      dunning: { pastDueSince: null, graceEndsAt: null, inGrace: false, attempts: 0, lastPaymentError: null },
      storeUnavailable,
    };
  }

  const graceEndsAt = subscription.pastDueSince
    ? new Date(
        subscription.pastDueSince.getTime() +
          dunningGraceDays(opts.env) * 24 * 3600 * 1000
      )
    : null;
  return {
    plan: getPlan(subscription.planId, opts.env),
    planId: subscription.planId,
    status: subscription.status,
    source: 'subscription',
    subscription,
    trialExpired: isLocalTrialExpired(subscription, now),
    dunning: {
      pastDueSince: subscription.pastDueSince,
      graceEndsAt,
      inGrace:
        subscription.status === 'past_due' &&
        graceEndsAt != null &&
        graceEndsAt.getTime() >= now.getTime(),
      attempts: subscription.dunningAttempts,
      lastPaymentError: subscription.lastPaymentError,
    },
    storeUnavailable,
  };
}

export interface PlanRequirement {
  feature?: string;
  minPlanId?: string;
  /** Seat check: current seats in use + additional seats requested. */
  seats?: { current: number; additional?: number };
}

export interface PlanGateDecision {
  allowed: boolean;
  code: string;
  reason: string;
}

const ALLOW: PlanGateDecision = { allowed: true, code: 'PLAN_OK', reason: 'Plan allows this' };

/** Pure gate evaluation over an already-resolved effective plan. */
export function evaluatePlanGate(
  effective: EffectivePlan,
  requirement: PlanRequirement,
  opts: { env?: NodeJS.ProcessEnv } = {}
): PlanGateDecision {
  if (effective.source === 'grandfathered_legacy') return ALLOW;

  if (effective.trialExpired) {
    return {
      allowed: false,
      code: 'TRIAL_EXPIRED',
      reason: 'Trial has ended; choose a paid plan to continue using paid features',
    };
  }
  if (effective.status === 'past_due' && !effective.dunning.inGrace) {
    return {
      allowed: false,
      code: 'SUBSCRIPTION_PAST_DUE',
      reason: 'Payment is past due and the grace period has ended; update payment details to restore access',
    };
  }
  if (!['active', 'trialing', 'past_due'].includes(effective.status)) {
    return {
      allowed: false,
      code: 'SUBSCRIPTION_INACTIVE',
      reason: `Subscription is ${effective.status}; an active subscription is required for paid features`,
    };
  }
  if (!effective.plan) {
    return {
      allowed: false,
      code: 'PLAN_UNKNOWN',
      reason: `Plan "${effective.planId}" is not in the current catalogue`,
    };
  }
  if (requirement.feature && !effective.plan.features.includes(requirement.feature)) {
    return {
      allowed: false,
      code: 'PLAN_FEATURE_NOT_INCLUDED',
      reason: `Feature "${requirement.feature}" is not included in the ${effective.plan.name} plan`,
    };
  }
  if (requirement.minPlanId) {
    if (planRank(effective.planId, opts.env) < planRank(requirement.minPlanId, opts.env)) {
      return {
        allowed: false,
        code: 'PLAN_TIER_TOO_LOW',
        reason: `This requires the ${requirement.minPlanId} plan or above; current plan is ${effective.planId}`,
      };
    }
  }
  if (requirement.seats && effective.plan.seats != null) {
    const needed = requirement.seats.current + (requirement.seats.additional ?? 1);
    if (needed > effective.plan.seats) {
      return {
        allowed: false,
        code: 'PLAN_SEAT_LIMIT',
        reason: `Seat limit reached: ${effective.plan.name} includes ${effective.plan.seats} seats`,
      };
    }
  }
  return ALLOW;
}

export async function checkPlan(
  organizationId: number,
  requirement: PlanRequirement,
  opts: { env?: NodeJS.ProcessEnv; now?: Date } = {}
): Promise<{ effective: EffectivePlan; decision: PlanGateDecision }> {
  const effective = await getEffectivePlan(organizationId, opts);
  return { effective, decision: evaluatePlanGate(effective, requirement, opts) };
}

/** Seat availability for invite/member creation (later metering batch wires counts). */
export async function checkSeatAvailability(
  organizationId: number,
  currentSeats: number,
  additional = 1,
  opts: { env?: NodeJS.ProcessEnv; now?: Date } = {}
): Promise<{ effective: EffectivePlan; decision: PlanGateDecision }> {
  return checkPlan(organizationId, { seats: { current: currentSeats, additional } }, opts);
}

/**
 * Express middleware: requirePlan({feature:'automation_queue'}).
 * Must run after requireActiveUser. Denial = HTTP 402 with a stable
 * code + audited denial; never blocks grandfathered orgs.
 */
export function requirePlan(requirement: PlanRequirement) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const dbUser = req.dbUser;
    if (!dbUser) return res.status(401).json({ error: 'Unauthorized' });
    const { effective, decision } = await checkPlan(dbUser.organizationId, requirement);
    if (decision.allowed) return next();
    await recordAudit(getAuditStore(), {
      organizationId: dbUser.organizationId,
      ...auditActorFromRequest(req),
      action: 'billing.plan_gate',
      resourceType: 'plan',
      resourceId: effective.planId,
      outcome: 'denied',
      reason: decision.code,
      newData: {
        requirement,
        status: effective.status,
        path: req.originalUrl || req.url,
        method: req.method,
      },
    });
    return res.status(402).json({
      error: decision.reason,
      code: decision.code,
      planId: effective.planId,
      subscriptionStatus: effective.status,
      upgradeRequired: true,
    });
  };
}
