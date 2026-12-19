/**
 * Stripe webhook application + local trial (Sprint 3, MCA-027).
 *
 * applyStripeEvent is the single path from a verified Stripe event to
 * subscription state: resolve organisation -> claim the event in the
 * durable billing_events ledger (idempotency) -> apply the transition
 * -> sync denormalised org plan fields -> audit. A failure marks the
 * ledger row 'failed' and rethrows so the route returns 500 and
 * Stripe redelivers the same event id, which re-claims the row.
 *
 * Organisation resolution, in order: event object metadata
 * organization_id (set on checkout + subscription at creation),
 * invoice subscription_details metadata, existing subscription row by
 * Stripe subscription id, then by Stripe customer id. Events that
 * resolve to no organisation are acked as ignored (foreign events on
 * a shared Stripe account must not retry-storm the endpoint); they get
 * no ledger row because billing_events.organization_id is NOT NULL.
 */
import {
  claimBillingEvent,
  completeBillingEvent,
  getSubscriptionByOrg,
  getSubscriptionByStripeCustomerId,
  getSubscriptionByStripeSubscriptionId,
  syncOrganizationPlanFields,
  upsertSubscription,
  type OrgSubscription,
  type SubscriptionStatus,
} from '../db/billingRepository.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { recordAudit } from './auditLog.js';
import { getPlan, planIdForStripePriceId, type PlanDefinition } from './planCatalogue.js';
import { getStripeConfig, retrieveSubscription } from './stripeClient.js';

const KNOWN_STATUSES: SubscriptionStatus[] = [
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'incomplete',
  'incomplete_expired',
  'paused',
];

function epochToDate(value: unknown): Date | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : null;
}

function asId(value: unknown): string | null {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && typeof (value as any).id === 'string') {
    return (value as any).id;
  }
  return null;
}

function metadataOrgId(metadata: any): number | null {
  const n = Number(metadata?.organization_id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function resolveEventOrganization(event: any): Promise<number | null> {
  const obj = event?.data?.object || {};
  const fromMetadata =
    metadataOrgId(obj.metadata) ||
    metadataOrgId(obj.subscription_details?.metadata) ||
    metadataOrgId(obj.parent?.subscription_details?.metadata) ||
    metadataOrgId(obj.lines?.data?.[0]?.metadata);
  if (fromMetadata) return fromMetadata;

  const subscriptionId =
    obj.object === 'subscription' ? asId(obj.id) : asId(obj.subscription);
  if (subscriptionId) {
    const bySub = await getSubscriptionByStripeSubscriptionId(subscriptionId);
    if (bySub) return bySub.organizationId;
  }
  const customerId = asId(obj.customer);
  if (customerId) {
    const byCustomer = await getSubscriptionByStripeCustomerId(customerId);
    if (byCustomer) return byCustomer.organizationId;
  }
  return null;
}

function blankSubscription(organizationId: number): OrgSubscription {
  return {
    id: null,
    organizationId,
    planId: 'unknown',
    status: 'incomplete',
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripePriceId: null,
    currentPeriodStart: null,
    currentPeriodEnd: null,
    trialStart: null,
    trialEnd: null,
    cancelAtPeriodEnd: false,
    canceledAt: null,
    pastDueSince: null,
    dunningAttempts: 0,
    lastPaymentError: null,
    lastStripeEventCreated: null,
    createdAt: null,
    updatedAt: null,
  };
}

/** Merge a Stripe subscription object into the org's current row. */
export async function syncFromStripeSubscription(params: {
  organizationId: number;
  stripeSubscription: any;
  eventCreated: number | null;
  fallbackPlanId?: string | null;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<OrgSubscription> {
  const now = params.now ?? new Date();
  const obj = params.stripeSubscription || {};
  const existing =
    (await getSubscriptionByOrg(params.organizationId)) ||
    blankSubscription(params.organizationId);

  const priceId = asId(obj.items?.data?.[0]?.price) || obj.plan?.id || null;
  const planId =
    (obj.metadata?.plan_id ? String(obj.metadata.plan_id) : null) ||
    planIdForStripePriceId(priceId, params.env) ||
    params.fallbackPlanId ||
    (existing.planId !== 'unknown' ? existing.planId : 'unknown');

  const status: SubscriptionStatus = KNOWN_STATUSES.includes(obj.status)
    ? obj.status
    : 'incomplete';

  const next: OrgSubscription = {
    ...existing,
    organizationId: params.organizationId,
    planId,
    status,
    stripeCustomerId: asId(obj.customer) || existing.stripeCustomerId,
    stripeSubscriptionId: asId(obj.id) || existing.stripeSubscriptionId,
    stripePriceId: priceId || existing.stripePriceId,
    currentPeriodStart:
      epochToDate(obj.current_period_start) ||
      epochToDate(obj.items?.data?.[0]?.current_period_start) ||
      existing.currentPeriodStart,
    currentPeriodEnd:
      epochToDate(obj.current_period_end) ||
      epochToDate(obj.items?.data?.[0]?.current_period_end) ||
      existing.currentPeriodEnd,
    trialStart: epochToDate(obj.trial_start) || existing.trialStart,
    trialEnd: epochToDate(obj.trial_end) || existing.trialEnd,
    cancelAtPeriodEnd: Boolean(obj.cancel_at_period_end),
    canceledAt:
      status === 'canceled'
        ? epochToDate(obj.canceled_at) || epochToDate(obj.ended_at) || existing.canceledAt || now
        : existing.canceledAt,
    // Dunning state follows status: entering past_due/unpaid starts
    // the grace clock once; recovering to active/trialing clears it.
    pastDueSince:
      status === 'past_due' || status === 'unpaid'
        ? existing.pastDueSince || now
        : status === 'active' || status === 'trialing'
          ? null
          : existing.pastDueSince,
    dunningAttempts:
      status === 'active' || status === 'trialing' ? 0 : existing.dunningAttempts,
    lastPaymentError:
      status === 'active' || status === 'trialing' ? null : existing.lastPaymentError,
    lastStripeEventCreated: params.eventCreated ?? existing.lastStripeEventCreated,
  };
  const saved = await upsertSubscription(next);
  await syncOrganizationPlanFields({
    organizationId: params.organizationId,
    planId: saved.planId,
    subscriptionStatus: saved.status,
    stripeCustomerId: saved.stripeCustomerId,
    trialEndsAt: saved.trialEnd,
  });
  return saved;
}

export interface ApplyStripeEventResult {
  outcome: 'processed' | 'ignored' | 'duplicate';
  organizationId: number | null;
  reason: string | null;
  subscription: OrgSubscription | null;
}

export async function applyStripeEvent(
  event: any,
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; now?: Date } = {}
): Promise<ApplyStripeEventResult> {
  const now = opts.now ?? new Date();
  const eventId = String(event?.id || '');
  const eventType = String(event?.type || '');
  const eventCreated = Number.isFinite(Number(event?.created)) ? Number(event.created) : null;
  const obj = event?.data?.object || {};

  const organizationId = await resolveEventOrganization(event);
  if (!organizationId) {
    console.warn(`[billing] ignoring Stripe event ${eventId} (${eventType}): no organisation resolved`);
    return { outcome: 'ignored', organizationId: null, reason: 'unknown_organization', subscription: null };
  }

  const { event: ledger, duplicate } = await claimBillingEvent({
    organizationId,
    stripeEventId: eventId,
    eventType,
    payload: event,
  });
  if (duplicate) {
    return { outcome: 'duplicate', organizationId, reason: 'already_processed', subscription: null };
  }

  try {
    const existing = await getSubscriptionByOrg(organizationId);
    if (
      existing?.lastStripeEventCreated != null &&
      eventCreated != null &&
      eventCreated < existing.lastStripeEventCreated
    ) {
      await completeBillingEvent(ledger.id, 'ignored', 'out_of_order');
      return { outcome: 'ignored', organizationId, reason: 'out_of_order', subscription: existing };
    }

    let subscription: OrgSubscription | null = existing;
    let handled = true;

    switch (eventType) {
      case 'checkout.session.completed': {
        if (obj.mode && obj.mode !== 'subscription') {
          handled = false;
          break;
        }
        const planId = obj.metadata?.plan_id ? String(obj.metadata.plan_id) : null;
        const subscriptionId = asId(obj.subscription);
        // Best effort: fetch the subscription for its real status
        // (trialing vs active). The subscription.created/updated
        // webhooks also sync it, so a failed fetch only delays state.
        let stripeSubscription: any = null;
        const config = getStripeConfig(opts.env);
        if (subscriptionId && config.secretKey) {
          try {
            stripeSubscription = await retrieveSubscription(config, subscriptionId, {
              fetchImpl: opts.fetchImpl,
            });
          } catch (err: any) {
            console.warn('[billing] subscription retrieve after checkout failed:', err?.message);
          }
        }
        if (stripeSubscription) {
          subscription = await syncFromStripeSubscription({
            organizationId,
            stripeSubscription,
            eventCreated,
            fallbackPlanId: planId,
            now,
            env: opts.env,
          });
        } else {
          const base = existing || blankSubscription(organizationId);
          // Never regress a row the subscription webhook already synced.
          const alreadySynced =
            base.stripeSubscriptionId === subscriptionId && base.status !== 'incomplete';
          subscription = await upsertSubscription({
            ...base,
            organizationId,
            planId: planId || base.planId,
            status: alreadySynced ? base.status : 'incomplete',
            stripeCustomerId: asId(obj.customer) || base.stripeCustomerId,
            stripeSubscriptionId: subscriptionId || base.stripeSubscriptionId,
            lastStripeEventCreated: eventCreated ?? base.lastStripeEventCreated,
          });
          await syncOrganizationPlanFields({
            organizationId,
            planId: subscription.planId,
            subscriptionStatus: subscription.status,
            stripeCustomerId: subscription.stripeCustomerId,
            trialEndsAt: subscription.trialEnd,
          });
        }
        break;
      }

      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const stripeSubscription =
          eventType === 'customer.subscription.deleted'
            ? { ...obj, status: 'canceled' }
            : obj;
        subscription = await syncFromStripeSubscription({
          organizationId,
          stripeSubscription,
          eventCreated,
          now,
          env: opts.env,
        });
        break;
      }

      case 'customer.subscription.trial_will_end': {
        // Notice hook point (email/push in a later batch); state sync
        // only, the trial itself ends via subscription.updated.
        subscription = await syncFromStripeSubscription({
          organizationId,
          stripeSubscription: obj,
          eventCreated,
          now,
          env: opts.env,
        });
        break;
      }

      case 'invoice.payment_failed': {
        const base = existing || blankSubscription(organizationId);
        const attemptCount = Number(obj.attempt_count);
        subscription = await upsertSubscription({
          ...base,
          organizationId,
          planId:
            obj.parent?.subscription_details?.metadata?.plan_id ||
            obj.subscription_details?.metadata?.plan_id ||
            base.planId,
          status: base.status === 'canceled' ? 'canceled' : 'past_due',
          stripeCustomerId: asId(obj.customer) || base.stripeCustomerId,
          stripeSubscriptionId: asId(obj.subscription) || base.stripeSubscriptionId,
          pastDueSince: base.pastDueSince || now,
          dunningAttempts: Math.max(
            base.dunningAttempts + 1,
            Number.isFinite(attemptCount) ? attemptCount : 0
          ),
          lastPaymentError:
            obj.last_finalization_error?.message ||
            `Payment failed for invoice ${obj.id || 'unknown'}`,
          lastStripeEventCreated: eventCreated ?? base.lastStripeEventCreated,
        });
        await syncOrganizationPlanFields({
          organizationId,
          planId: subscription.planId,
          subscriptionStatus: subscription.status,
          stripeCustomerId: subscription.stripeCustomerId,
          trialEndsAt: subscription.trialEnd,
        });
        break;
      }

      case 'invoice.payment_succeeded':
      case 'invoice.paid': {
        if (!existing) {
          handled = false;
          break;
        }
        if (existing.status === 'past_due' || existing.status === 'unpaid') {
          subscription = await upsertSubscription({
            ...existing,
            status: 'active',
            pastDueSince: null,
            dunningAttempts: 0,
            lastPaymentError: null,
            lastStripeEventCreated: eventCreated ?? existing.lastStripeEventCreated,
          });
          await syncOrganizationPlanFields({
            organizationId,
            planId: subscription.planId,
            subscriptionStatus: subscription.status,
            stripeCustomerId: subscription.stripeCustomerId,
            trialEndsAt: subscription.trialEnd,
          });
        } else {
          subscription = existing;
        }
        break;
      }

      default:
        handled = false;
    }

    await completeBillingEvent(ledger.id, handled ? 'processed' : 'ignored', handled ? null : 'unhandled_event_type');
    if (handled) {
      await recordAudit(getAuditStore(), {
        organizationId,
        actorRole: 'stripe_webhook',
        action: `billing.${eventType}`,
        resourceType: 'subscription',
        resourceId: subscription?.stripeSubscriptionId || String(organizationId),
        newData: {
          stripeEventId: eventId,
          planId: subscription?.planId ?? null,
          status: subscription?.status ?? null,
          dunningAttempts: subscription?.dunningAttempts ?? null,
          pastDueSince: subscription?.pastDueSince?.toISOString() ?? null,
        },
      });
    }
    return {
      outcome: handled ? 'processed' : 'ignored',
      organizationId,
      reason: handled ? null : 'unhandled_event_type',
      subscription,
    };
  } catch (err: any) {
    await completeBillingEvent(ledger.id, 'failed', err?.message || String(err)).catch(() => {});
    throw err;
  }
}

/**
 * Card-free local trial (the `trial` plan without a Stripe price).
 * One per organisation ever: any existing subscription row — including
 * an expired/canceled trial — blocks a second local trial.
 */
export async function startLocalTrial(params: {
  organizationId: number;
  plan: PlanDefinition;
  now?: Date;
}): Promise<OrgSubscription> {
  const now = params.now ?? new Date();
  const existing = await getSubscriptionByOrg(params.organizationId);
  if (existing) {
    const err: any = new Error(
      'Organisation already has a subscription or has used its trial; choose a paid plan to continue'
    );
    err.code = 'TRIAL_NOT_AVAILABLE';
    err.httpStatus = 409;
    throw err;
  }
  const trialDays = params.plan.trialDays > 0 ? params.plan.trialDays : 14;
  const trialEnd = new Date(now.getTime() + trialDays * 24 * 3600 * 1000);
  const saved = await upsertSubscription({
    ...blankSubscription(params.organizationId),
    planId: params.plan.id,
    status: 'trialing',
    currentPeriodStart: now,
    currentPeriodEnd: trialEnd,
    trialStart: now,
    trialEnd,
  });
  await syncOrganizationPlanFields({
    organizationId: params.organizationId,
    planId: saved.planId,
    subscriptionStatus: saved.status,
    trialEndsAt: saved.trialEnd,
  });
  return saved;
}

/** True when a local (non-Stripe) trial has run past its end. */
export function isLocalTrialExpired(sub: OrgSubscription, now: Date = new Date()): boolean {
  return (
    sub.status === 'trialing' &&
    !sub.stripeSubscriptionId &&
    sub.trialEnd != null &&
    sub.trialEnd.getTime() < now.getTime()
  );
}

export function planForSubscription(
  sub: OrgSubscription | null,
  env: NodeJS.ProcessEnv = process.env
): PlanDefinition | null {
  return sub ? getPlan(sub.planId, env) : null;
}
