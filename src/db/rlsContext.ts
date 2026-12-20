import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Postgres RLS organisation context (Sprint 1 batch 7, MCA-005).
 *
 * Migration 0008/0009 FORCE row-level security on tenant tables with
 * policies keyed on the `app.current_organization_id` setting:
 *   - a positive integer organisation id  -> only that tenant's rows
 *   - the literal 'service'               -> webhook/service bypass, only
 *     for pre-routing provider bookkeeping, cron sweeps, seeding and the
 *     pre-auth identity lookup (app-level org filtering still applies)
 *   - unset/empty                         -> no tenant rows (fail closed)
 *
 * This module is import-free so src/db/index.ts (pool) and src/db/rls.ts
 * (transaction helper) can both use it without a cycle.
 *
 * The store also carries the transaction client while an explicit
 * transaction (drizzle db.transaction or withOrganizationTransaction) is
 * open, so pooled queries issued inside that scope join the transaction
 * instead of opening a second connection that cannot see its writes.
 */

export type OrganizationContext = number | 'service';

export interface RlsContextStore {
  context: OrganizationContext;
  /** Wrapped pg client while an explicit transaction is open. */
  client?: any;
  /**
   * Stack of open transaction clients, outermost first. A nested
   * transaction (e.g. the sms_messages insert inside the recipient-lock
   * transaction) must restore the outer client on COMMIT/ROLLBACK —
   * clearing it made later pooled queries commit independently of the
   * outer transaction they belonged to.
   */
  clientStack?: any[];
}

const storage = new AsyncLocalStorage<RlsContextStore>();

export function assertOrganizationContext(
  organizationId: unknown
): asserts organizationId is OrganizationContext {
  if (organizationId === 'service') return;
  const n = Number(organizationId);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(
      'Organisation context is required: refusing to run tenant queries without a valid organisation id (fail closed).'
    );
  }
}

export function normalizeOrganizationContext(
  organizationId: OrganizationContext
): OrganizationContext {
  assertOrganizationContext(organizationId);
  return organizationId === 'service' ? 'service' : Number(organizationId);
}

/** Value written to app.current_organization_id for this context. */
export function organizationContextSetting(
  organizationId: OrganizationContext
): string {
  return organizationId === 'service'
    ? 'service'
    : String(Number(organizationId));
}

export function runWithOrganizationContext<T>(
  organizationId: OrganizationContext,
  fn: () => T
): T {
  const context = normalizeOrganizationContext(organizationId);
  return storage.run({ context }, fn);
}

export function getRlsContextStore(): RlsContextStore | null {
  return storage.getStore() ?? null;
}

export function getCurrentOrganizationContext(): OrganizationContext | null {
  return storage.getStore()?.context ?? null;
}
