import { createPool } from './index.js';
import {
  assertOrganizationContext,
  getCurrentOrganizationContext,
  getRlsContextStore,
  normalizeOrganizationContext,
  organizationContextSetting,
  runWithOrganizationContext,
  type OrganizationContext,
} from './rlsContext.js';

export {
  assertOrganizationContext,
  getCurrentOrganizationContext,
  runWithOrganizationContext,
  type OrganizationContext,
};

/**
 * Run `fn` inside a single Postgres transaction with the RLS organisation
 * setting applied via SET LOCAL (set_config(..., true)), so pooled
 * connections never leak context between requests.
 *
 * Re-entrant: if an explicit transaction for the same context is already
 * open in this async scope, `fn` joins it (no second checkout, no
 * self-deadlock on row/advisory locks). A different context (e.g. a
 * 'service' bootstrap inside an org request) opens its own transaction.
 *
 * In in-memory mode (no pool) this simply runs `fn` under the async-local
 * context; application-level filtering is the only control there.
 *
 * Ordinary tenant queries do not need this helper: the RLS-aware pool in
 * src/db/index.ts wraps each pooled query in a short transaction with
 * set_config whenever an organisation/service context is ambient (set by
 * requireActiveUser for authenticated requests, or runWithServiceContext
 * for webhooks/cron/seeding). Use this helper when several statements
 * must commit or roll back together, or a raw client is required.
 */
export async function withOrganizationTransaction<T>(
  organizationId: OrganizationContext,
  fn: (client: any | null) => Promise<T>
): Promise<T> {
  const context = normalizeOrganizationContext(organizationId);
  const ambient = getRlsContextStore();
  if (ambient && ambient.context === context && ambient.client) {
    return fn(ambient.client);
  }

  return runWithOrganizationContext(context, async () => {
    const pool = createPool();
    if (!pool) {
      return fn(null);
    }
    const client = await pool.connect();
    try {
      // Wrapped client applies set_config after BEGIN; the explicit call
      // keeps the guarantee if the pool implementation ever changes.
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_organization_id', $1, true)`, [
        organizationContextSetting(context),
      ]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}

/**
 * Service context for entry points with no authenticated tenant yet:
 * provider webhooks (pre-routing bookkeeping; app-level org filtering
 * still applies to every tenant row touched), cron sweeps, startup
 * seeding and background timers. Per-query short transactions apply via
 * the RLS-aware pool; this does not hold a transaction open.
 */
export function runWithServiceContext<T>(fn: () => T): T {
  return runWithOrganizationContext('service', fn);
}
