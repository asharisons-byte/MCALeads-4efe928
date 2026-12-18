import { AsyncLocalStorage } from 'node:async_hooks';
import { createPool } from './index.js';

/**
 * Postgres RLS organisation context (Sprint 1 P0 batch 6, MCA-005).
 *
 * Migration 0008 enables row-level security on tenant tables with policies
 * keyed on the `app.current_organization_id` session setting:
 *   - a positive integer organisation id  -> only that tenant's rows
 *   - the literal 'service'               -> webhook/service bypass, to be
 *     used only after the event has been routed to an organisation or for
 *     pre-routing provider bookkeeping (webhook_events etc.)
 *   - unset/empty                         -> no tenant rows (fail closed)
 *
 * STAGING VERIFICATION REQUIRED: RLS only bites when the app connects as a
 * non-owner, non-superuser role (or with FORCE ROW LEVEL SECURITY, which
 * 0008 sets). The pooled `db` handle in src/db/index.ts does not yet run
 * every query inside withOrganizationTransaction, so application-level
 * organisation filtering remains the primary control until staging proves
 * the RLS backstop end to end. Do not claim RLS verified before then.
 */

export type OrganizationContext = number | 'service';

const storage = new AsyncLocalStorage<OrganizationContext>();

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

export function runWithOrganizationContext<T>(
  organizationId: OrganizationContext,
  fn: () => T
): T {
  assertOrganizationContext(organizationId);
  const value: OrganizationContext =
    organizationId === 'service' ? 'service' : Number(organizationId);
  return storage.run(value, fn);
}

export function getCurrentOrganizationContext(): OrganizationContext | null {
  return storage.getStore() ?? null;
}

/**
 * Run `fn` inside a single Postgres transaction with the RLS organisation
 * setting applied via SET LOCAL (set_config(..., true)), so pooled
 * connections never leak context between requests.
 *
 * In in-memory mode (no pool) this simply runs `fn` under the async-local
 * context; application-level filtering is the only control there.
 */
export async function withOrganizationTransaction<T>(
  organizationId: OrganizationContext,
  fn: (client: any | null) => Promise<T>
): Promise<T> {
  assertOrganizationContext(organizationId);
  const setting =
    organizationId === 'service' ? 'service' : String(Number(organizationId));

  return runWithOrganizationContext(organizationId, async () => {
    const pool = createPool();
    if (!pool) {
      return fn(null);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_organization_id', $1, true)`, [
        setting,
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
