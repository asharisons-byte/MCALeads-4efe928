/**
 * Billing repositories (Sprint 3, MCA-027): one current subscription
 * row per organisation plus a durable billing_events ledger that makes
 * Stripe webhook handling idempotent (dedupe by Stripe event id).
 * Every tenant query is organisation-scoped; in-memory mirrors keep
 * tests/dev (no DB) on identical semantics, matching Sprint 2 patterns.
 *
 * RLS: authenticated routes run under the org context set by
 * requireActiveUser; the webhook route wraps calls in service context
 * and resolves the organisation explicitly from event metadata /
 * customer mapping before touching tenant rows.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';

export type SubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'incomplete'
  | 'incomplete_expired'
  | 'paused';

export interface OrgSubscription {
  id: number | null;
  organizationId: number;
  planId: string;
  status: SubscriptionStatus;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripePriceId: string | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  trialStart: Date | null;
  trialEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: Date | null;
  /** Dunning state: set on first payment failure, cleared on recovery. */
  pastDueSince: Date | null;
  dunningAttempts: number;
  lastPaymentError: string | null;
  /** Stripe `created` (epoch seconds) of the last applied event. */
  lastStripeEventCreated: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type BillingEventStatus = 'processing' | 'processed' | 'ignored' | 'failed';

export interface BillingEventRecord {
  id: number;
  organizationId: number;
  stripeEventId: string;
  eventType: string;
  status: BillingEventStatus;
  attempts: number;
  lastError: string | null;
  payload: unknown;
  createdAt: Date;
  processedAt: Date | null;
}

function toDate(value: any): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function mapSubscription(r: any): OrgSubscription {
  return {
    id: r.id != null ? Number(r.id) : null,
    organizationId: Number(r.organization_id),
    planId: r.plan_id,
    status: r.status,
    stripeCustomerId: r.stripe_customer_id ?? null,
    stripeSubscriptionId: r.stripe_subscription_id ?? null,
    stripePriceId: r.stripe_price_id ?? null,
    currentPeriodStart: toDate(r.current_period_start),
    currentPeriodEnd: toDate(r.current_period_end),
    trialStart: toDate(r.trial_start),
    trialEnd: toDate(r.trial_end),
    cancelAtPeriodEnd: Boolean(r.cancel_at_period_end),
    canceledAt: toDate(r.canceled_at),
    pastDueSince: toDate(r.past_due_since),
    dunningAttempts: Number(r.dunning_attempts || 0),
    lastPaymentError: r.last_payment_error ?? null,
    lastStripeEventCreated:
      r.last_stripe_event_created != null ? Number(r.last_stripe_event_created) : null,
    createdAt: toDate(r.created_at),
    updatedAt: toDate(r.updated_at),
  };
}

// ---------- In-memory mirrors ----------

const memorySubscriptions = new Map<number, OrgSubscription>();
const memoryBillingEvents: BillingEventRecord[] = [];
const memoryOrgPlanFields = new Map<
  number,
  { planId: string; subscriptionStatus: string; stripeCustomerId: string | null; trialEndsAt: Date | null }
>();
let memorySubscriptionSeq = 1;
let memoryBillingEventSeq = 1;

export function __resetMemoryBillingForTest() {
  memorySubscriptions.clear();
  memoryBillingEvents.length = 0;
  memoryOrgPlanFields.clear();
  memorySubscriptionSeq = 1;
  memoryBillingEventSeq = 1;
}

export function __seedMemorySubscriptionForTest(sub: Partial<OrgSubscription> & { organizationId: number }) {
  const record: OrgSubscription = {
    id: memorySubscriptionSeq++,
    planId: 'starter',
    status: 'active',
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
    createdAt: new Date(),
    updatedAt: new Date(),
    ...sub,
  };
  memorySubscriptions.set(record.organizationId, record);
  return record;
}

// ---------- Subscriptions ----------

export async function getSubscriptionByOrg(
  organizationId: number
): Promise<OrgSubscription | null> {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT * FROM subscriptions WHERE organization_id = ${organizationId} LIMIT 1`);
    const rows = res.rows || res;
    return rows[0] ? mapSubscription(rows[0]) : null;
  }
  const found = memorySubscriptions.get(organizationId);
  return found ? { ...found } : null;
}

export async function getSubscriptionByStripeCustomerId(
  stripeCustomerId: string
): Promise<OrgSubscription | null> {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT * FROM subscriptions WHERE stripe_customer_id = ${stripeCustomerId}
      ORDER BY id DESC LIMIT 1`);
    const rows = res.rows || res;
    return rows[0] ? mapSubscription(rows[0]) : null;
  }
  const found = [...memorySubscriptions.values()].find(
    (s) => s.stripeCustomerId === stripeCustomerId
  );
  return found ? { ...found } : null;
}

export async function getSubscriptionByStripeSubscriptionId(
  stripeSubscriptionId: string
): Promise<OrgSubscription | null> {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT * FROM subscriptions WHERE stripe_subscription_id = ${stripeSubscriptionId}
      ORDER BY id DESC LIMIT 1`);
    const rows = res.rows || res;
    return rows[0] ? mapSubscription(rows[0]) : null;
  }
  const found = [...memorySubscriptions.values()].find(
    (s) => s.stripeSubscriptionId === stripeSubscriptionId
  );
  return found ? { ...found } : null;
}

/** Insert or replace the org's current subscription row (unique per org). */
export async function upsertSubscription(sub: OrgSubscription): Promise<OrgSubscription> {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      INSERT INTO subscriptions
        (organization_id, plan_id, status, stripe_customer_id,
         stripe_subscription_id, stripe_price_id, current_period_start,
         current_period_end, trial_start, trial_end, cancel_at_period_end,
         canceled_at, past_due_since, dunning_attempts, last_payment_error,
         last_stripe_event_created)
      VALUES (${sub.organizationId}, ${sub.planId}, ${sub.status},
              ${sub.stripeCustomerId}, ${sub.stripeSubscriptionId},
              ${sub.stripePriceId}, ${sub.currentPeriodStart},
              ${sub.currentPeriodEnd}, ${sub.trialStart}, ${sub.trialEnd},
              ${sub.cancelAtPeriodEnd}, ${sub.canceledAt}, ${sub.pastDueSince},
              ${sub.dunningAttempts}, ${sub.lastPaymentError},
              ${sub.lastStripeEventCreated})
      ON CONFLICT (organization_id) DO UPDATE SET
        plan_id = EXCLUDED.plan_id,
        status = EXCLUDED.status,
        stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, subscriptions.stripe_customer_id),
        stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, subscriptions.stripe_subscription_id),
        stripe_price_id = COALESCE(EXCLUDED.stripe_price_id, subscriptions.stripe_price_id),
        current_period_start = EXCLUDED.current_period_start,
        current_period_end = EXCLUDED.current_period_end,
        trial_start = EXCLUDED.trial_start,
        trial_end = EXCLUDED.trial_end,
        cancel_at_period_end = EXCLUDED.cancel_at_period_end,
        canceled_at = EXCLUDED.canceled_at,
        past_due_since = EXCLUDED.past_due_since,
        dunning_attempts = EXCLUDED.dunning_attempts,
        last_payment_error = EXCLUDED.last_payment_error,
        last_stripe_event_created = EXCLUDED.last_stripe_event_created,
        updated_at = now()
      RETURNING *`);
    return mapSubscription((res.rows || res)[0]);
  }
  const existing = memorySubscriptions.get(sub.organizationId);
  const record: OrgSubscription = {
    ...sub,
    id: existing?.id ?? memorySubscriptionSeq++,
    stripeCustomerId: sub.stripeCustomerId ?? existing?.stripeCustomerId ?? null,
    stripeSubscriptionId: sub.stripeSubscriptionId ?? existing?.stripeSubscriptionId ?? null,
    stripePriceId: sub.stripePriceId ?? existing?.stripePriceId ?? null,
    createdAt: existing?.createdAt ?? new Date(),
    updatedAt: new Date(),
  };
  memorySubscriptions.set(sub.organizationId, record);
  return { ...record };
}

/**
 * Denormalised plan fields on organizations (fast reads / admin views).
 * The subscriptions row remains the source of truth.
 */
export async function syncOrganizationPlanFields(params: {
  organizationId: number;
  planId: string;
  subscriptionStatus: string;
  stripeCustomerId?: string | null;
  trialEndsAt?: Date | null;
}): Promise<void> {
  if (isDbConfigured && db) {
    await db.execute(sql`
      UPDATE organizations SET
        plan_id = ${params.planId},
        subscription_status = ${params.subscriptionStatus},
        stripe_customer_id = COALESCE(${params.stripeCustomerId ?? null}, stripe_customer_id),
        trial_ends_at = ${params.trialEndsAt ?? null},
        updated_at = now()
      WHERE id = ${params.organizationId}`);
    return;
  }
  const existing = memoryOrgPlanFields.get(params.organizationId);
  memoryOrgPlanFields.set(params.organizationId, {
    planId: params.planId,
    subscriptionStatus: params.subscriptionStatus,
    stripeCustomerId: params.stripeCustomerId ?? existing?.stripeCustomerId ?? null,
    trialEndsAt: params.trialEndsAt ?? null,
  });
}

export async function getOrganizationPlanFields(organizationId: number) {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT plan_id, subscription_status, stripe_customer_id, trial_ends_at
      FROM organizations WHERE id = ${organizationId} LIMIT 1`);
    const row = (res.rows || res)[0];
    if (!row) return null;
    return {
      planId: row.plan_id || 'legacy',
      subscriptionStatus: row.subscription_status || 'legacy',
      stripeCustomerId: row.stripe_customer_id ?? null,
      trialEndsAt: toDate(row.trial_ends_at),
    };
  }
  return (
    memoryOrgPlanFields.get(organizationId) || {
      planId: 'legacy',
      subscriptionStatus: 'legacy',
      stripeCustomerId: null,
      trialEndsAt: null,
    }
  );
}

// ---------- Billing events (webhook idempotency ledger) ----------

/**
 * Claim a Stripe event for processing. First delivery inserts a
 * 'processing' row; a redelivery of an already processed/ignored
 * event returns duplicate:true and must be acked without re-applying.
 * A redelivery after a failure (we returned 500, Stripe retries the
 * same event id) re-claims the row so processing can complete.
 */
export async function claimBillingEvent(params: {
  organizationId: number;
  stripeEventId: string;
  eventType: string;
  payload: unknown;
}): Promise<{ event: BillingEventRecord; duplicate: boolean }> {
  if (isDbConfigured && db) {
    const inserted: any = await db.execute(sql`
      INSERT INTO billing_events
        (organization_id, stripe_event_id, event_type, status, attempts, payload)
      VALUES (${params.organizationId}, ${params.stripeEventId},
              ${params.eventType}, 'processing', 1,
              ${JSON.stringify(params.payload ?? null)}::jsonb)
      ON CONFLICT (stripe_event_id) DO UPDATE SET
        status = 'processing', attempts = billing_events.attempts + 1,
        last_error = NULL, updated_at = now()
      WHERE billing_events.status = 'failed'
         OR (billing_events.status = 'processing'
             AND billing_events.updated_at < now() - interval '2 minutes')
      RETURNING *`);
    const rows = inserted.rows || inserted;
    if (rows[0]) return { event: mapBillingEvent(rows[0]), duplicate: false };
    // Conflict with a processed/ignored (or freshly processing) row:
    // a genuine duplicate delivery.
    const existing: any = await db.execute(sql`
      SELECT * FROM billing_events WHERE stripe_event_id = ${params.stripeEventId} LIMIT 1`);
    return { event: mapBillingEvent((existing.rows || existing)[0]), duplicate: true };
  }
  // No await between check and set: atomic within the event loop.
  const existing = memoryBillingEvents.find((e) => e.stripeEventId === params.stripeEventId);
  if (existing) {
    if (existing.status === 'failed') {
      existing.status = 'processing';
      existing.attempts += 1;
      existing.lastError = null;
      return { event: { ...existing }, duplicate: false };
    }
    return { event: { ...existing }, duplicate: true };
  }
  const event: BillingEventRecord = {
    id: memoryBillingEventSeq++,
    organizationId: params.organizationId,
    stripeEventId: params.stripeEventId,
    eventType: params.eventType,
    status: 'processing',
    attempts: 1,
    lastError: null,
    payload: params.payload,
    createdAt: new Date(),
    processedAt: null,
  };
  memoryBillingEvents.push(event);
  return { event: { ...event }, duplicate: false };
}

function mapBillingEvent(r: any): BillingEventRecord {
  return {
    id: Number(r.id),
    organizationId: Number(r.organization_id),
    stripeEventId: r.stripe_event_id,
    eventType: r.event_type,
    status: r.status,
    attempts: Number(r.attempts || 0),
    lastError: r.last_error ?? null,
    payload: r.payload ?? null,
    createdAt: toDate(r.created_at) || new Date(),
    processedAt: toDate(r.processed_at),
  };
}

export async function completeBillingEvent(
  id: number,
  status: Exclude<BillingEventStatus, 'processing'>,
  lastError?: string | null
): Promise<void> {
  if (isDbConfigured && db) {
    await db.execute(sql`
      UPDATE billing_events SET
        status = ${status},
        last_error = ${lastError ?? null},
        processed_at = CASE WHEN ${status} IN ('processed', 'ignored') THEN now() ELSE processed_at END,
        updated_at = now()
      WHERE id = ${id}`);
    return;
  }
  const event = memoryBillingEvents.find((e) => e.id === id);
  if (!event) return;
  event.status = status;
  event.lastError = lastError ?? null;
  if (status === 'processed' || status === 'ignored') event.processedAt = new Date();
}

export async function listBillingEvents(
  organizationId: number,
  limit = 50
): Promise<BillingEventRecord[]> {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT * FROM billing_events WHERE organization_id = ${organizationId}
      ORDER BY id DESC LIMIT ${Math.min(limit, 200)}`);
    return (res.rows || res).map(mapBillingEvent);
  }
  return memoryBillingEvents
    .filter((e) => e.organizationId === organizationId)
    .slice(-limit)
    .reverse()
    .map((e) => ({ ...e }));
}
