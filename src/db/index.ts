import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { ConnectionOptions } from 'tls';
import * as schema from './schema.js';
import {
  getRlsContextStore,
  organizationContextSetting,
} from './rlsContext.js';

// Add global connection pool caching to persist across hot-reloads
declare global {
  var _postgresPool: Pool | undefined;
}

// Function to resolve connection string from environment variables
export const getDatabaseUrl = (): string | undefined => {
  return (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.NEON_DATABASE_URL ||
    undefined
  );
};

export interface DatabaseDetails {
  configured: boolean;
  provider: string;
  host: string;
  database: string;
  user?: string;
  sslMode: string;
  isNeon: boolean;
  maskedUrl: string;
  rawEnvKeyUsed: string;
}

export function getDatabaseDetails(): DatabaseDetails {
  const url = getDatabaseUrl();
  const rawEnvKeyUsed = process.env.DATABASE_URL
    ? 'DATABASE_URL'
    : process.env.POSTGRES_URL
    ? 'POSTGRES_URL'
    : process.env.NEON_DATABASE_URL
    ? 'NEON_DATABASE_URL'
    : process.env.SQL_HOST
    ? 'SQL_HOST'
    : 'NONE';

  if (url) {
    try {
      const parsed = new URL(url);
      const isNeon = parsed.hostname.includes('neon.tech');
      return {
        configured: true,
        provider: isNeon ? 'Neon Serverless PostgreSQL' : 'PostgreSQL Database',
        host: parsed.hostname,
        database: parsed.pathname.replace(/^\//, '') || 'neondb',
        user: parsed.username || 'neondb_owner',
        sslMode: parsed.searchParams.get('sslmode') || 'require',
        isNeon,
        maskedUrl: `${parsed.protocol}//${parsed.username}:••••••••@${parsed.hostname}${parsed.pathname}`,
        rawEnvKeyUsed,
      };
    } catch {
      const isNeon = url.includes('neon.tech');
      return {
        configured: true,
        provider: isNeon ? 'Neon Serverless PostgreSQL' : 'PostgreSQL Database',
        host: isNeon ? 'ep-*.neon.tech' : 'configured via URL',
        database: 'neondb',
        sslMode: 'require',
        isNeon,
        maskedUrl: 'postgresql://••••••••@configured-host/neondb',
        rawEnvKeyUsed,
      };
    }
  }

  if (process.env.SQL_HOST) {
    return {
      configured: true,
      provider: 'Google Cloud SQL',
      host: process.env.SQL_HOST,
      database: process.env.SQL_DB_NAME || 'crm_db',
      user: process.env.SQL_USER,
      sslMode: 'standard',
      isNeon: false,
      maskedUrl: `postgresql://${process.env.SQL_USER}:••••••••@${process.env.SQL_HOST}/${process.env.SQL_DB_NAME}`,
      rawEnvKeyUsed,
    };
  }

  return {
    configured: false,
    provider: 'In-Memory Resilient Store',
    host: 'localhost',
    database: 'in-memory',
    sslMode: 'none',
    isNeon: false,
    maskedUrl: 'memory://local',
    rawEnvKeyUsed,
  };
}

/**
 * RLS-aware pool (Sprint 1 batch 7).
 *
 * Why per-operation transactions instead of one transaction per request:
 * a request-long transaction would (a) hide SMS send-attempt reservations
 * from concurrent requests until response end, breaking the recipient
 * guard; (b) hold advisory xact locks and row locks across external
 * Telnyx/Gemini/Sophia calls; and (c) pin one of 10 pooled connections
 * for the whole handler. Instead:
 *
 *  - A pooled query issued under an organisation/service ALS context runs
 *    in its own short transaction: BEGIN, set_config(..., true) (SET
 *    LOCAL, so nothing leaks to the next user of the pooled connection),
 *    the query, COMMIT (ROLLBACK on error). Each statement therefore
 *    commits immediately, preserving existing visibility semantics.
 *  - An explicit transaction (drizzle db.transaction, or
 *    withOrganizationTransaction) checks out a wrapped client; its BEGIN
 *    is followed by set_config for the ambient context, and pooled
 *    queries issued inside that scope are routed onto the same client.
 *  - No ALS context: query runs exactly as before (RLS fail-closed at
 *    the database; entry points that legitimately need data establish
 *    org or service context first).
 *  - Callback-style pool.query passes through unwrapped (no callers in
 *    this codebase; drizzle uses the promise form).
 */

type QueryArgs = any[];

function queryTextOf(args: QueryArgs): string {
  const first = args[0];
  if (typeof first === 'string') return first;
  if (first && typeof first.text === 'string') return first.text;
  return '';
}

function hasCallback(args: QueryArgs): boolean {
  return typeof args[args.length - 1] === 'function';
}

/** Wrap a checked-out pg client so BEGIN binds the ambient RLS context. */
export function wrapRlsClient(client: any): any {
  if (!client || client.__rlsWrapped) return client;
  const wrapped = new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === '__rlsWrapped') return true;
      if (prop === 'query') {
        return async (...args: QueryArgs) => {
          if (hasCallback(args)) return target.query(...args);
          const text = queryTextOf(args).trim().toLowerCase();
          const store = getRlsContextStore();
          const result = await target.query(...args);
          if (/^begin\b/.test(text) && store) {
            store.clientStack = store.clientStack || [];
            if (!store.clientStack.includes(wrapped)) {
              store.clientStack.push(wrapped);
            }
            store.client = wrapped;
            await target.query(
              `SELECT set_config('app.current_organization_id', $1, true)`,
              [organizationContextSetting(store.context)]
            );
          } else if (/^(commit|rollback)\b/.test(text) && store) {
            // Restore the outer transaction client (if any) instead of
            // clearing: pooled queries after a nested COMMIT must rejoin
            // the outer transaction, not commit independently of it.
            store.clientStack = (store.clientStack || []).filter(
              (c) => c !== wrapped
            );
            store.client =
              store.clientStack[store.clientStack.length - 1] ?? undefined;
          }
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return wrapped;
}

export interface RlsPoolDeps {
  /** Raw pool query (no context handling). */
  queryRaw: (...args: QueryArgs) => Promise<any>;
  /** Raw pool connect returning an unwrapped client. */
  connectRaw: () => Promise<any>;
}

/** Contextual pooled query; exported for fake-pool tests. */
export async function queryWithRlsContext(
  deps: RlsPoolDeps,
  args: QueryArgs
): Promise<any> {
  const store = getRlsContextStore();
  if (!store) return deps.queryRaw(...args);
  // Inside an explicit transaction: join it (same connection, same
  // set_config, sees uncommitted writes, no second checkout).
  if (store.client) return store.client.query(...args);

  const client = await deps.connectRaw();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.current_organization_id', $1, true)`,
      [organizationContextSetting(store.context)]
    );
    const result = await client.query(...args);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export class RlsPool extends Pool {
  override query(...args: any[]): any {
    if (hasCallback(args)) return (super.query as any)(...args);
    return queryWithRlsContext(
      {
        queryRaw: (...a: QueryArgs) => (super.query as any)(...a),
        connectRaw: () => super.connect(),
      },
      args
    );
  }

  override async connect(...args: any[]): Promise<any> {
    if (hasCallback(args)) return (super.connect as any)(...args);
    return wrapRlsClient(await super.connect());
  }
}

// Function to create or retrieve the connection pool.
export const createPool = () => {
  if (!global._postgresPool) {
    const postgresUrl = getDatabaseUrl();

    if (postgresUrl) {
      // Neon / Vercel PostgreSQL connection string mode
      global._postgresPool = new RlsPool({
        connectionString: postgresUrl,
        max: 10,
        connectionTimeoutMillis: 15000,
        ssl: { rejectUnauthorized: false } as unknown as ConnectionOptions,
      });
    } else if (process.env.SQL_HOST) {
      // Legacy Cloud SQL mode with individual environment variables
      global._postgresPool = new RlsPool({
        host: process.env.SQL_HOST,
        user: process.env.SQL_USER,
        password: process.env.SQL_PASSWORD,
        database: process.env.SQL_DB_NAME,
        max: 10,
        connectionTimeoutMillis: 15000,
      });
    } else {
      // No database configured - return null pool
      return null;
    }

    // Prevent unhandled pool-level errors from crashing the application
    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

// Create or retrieve the pool instance.
const pool = createPool();

// Initialize Drizzle with the pool and schema (only if pool exists).
export const db = pool ? drizzle(pool, { schema }) : null;
export const isDbConfigured = Boolean(
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.NEON_DATABASE_URL ||
  process.env.SQL_HOST
);
export { schema };
