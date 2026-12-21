/**
 * Server-side migration runner (Sprint 5 follow-up).
 *
 * Why: applying drizzle/0013 by pasting into the Neon SQL editor kept
 * truncating, leaving some of the 43 tables missing and later
 * statements erroring. This runner executes the bundled migration
 * SQL server-side against the database THIS deployment points to
 * (staging preview -> staging DB, production -> production DB), so
 * no manual paste is needed for 0013 or future registered
 * migrations.
 *
 * Safety properties:
 * - SQL is inlined at build time (generated module), never read from
 *   disk at runtime, never returned in an API response.
 * - Only migrations registered below can run; the caller cannot
 *   supply SQL. Adding a future migration = generate its module
 *   (tools/generate-migration-sql.mjs <id>) + one registry entry.
 * - Statements execute sequentially on ONE checked-out connection,
 *   each in autocommit (no wrapping transaction): the registered
 *   migrations are additive + idempotent (IF NOT EXISTS), so a
 *   stopped run is resumable by simply running again — already
 *   applied statements skip harmlessly.
 * - Stops on the first error and reports the 1-based statement
 *   index + a sanitised error (never the statement text, never a
 *   connection string).
 * - A Postgres advisory lock prevents two concurrent runs of the
 *   same migration (double-click / two admins).
 * - Route layer enforces director-only permission, exact typed
 *   confirmation, rate limiting and audit (see
 *   src/routes/migrationRoutes.ts).
 */
import {
  MIGRATION_0012_SHA256,
  MIGRATION_0012_SOURCE_FILE,
  MIGRATION_0012_SQL,
  MIGRATION_0012_TABLES,
} from './migrations/sql0012.generated.js';
import {
  MIGRATION_0013_SHA256,
  MIGRATION_0013_SOURCE_FILE,
  MIGRATION_0013_SQL,
  MIGRATION_0013_TABLES,
} from './migrations/sql0013.generated.js';
import {
  MIGRATION_0014_SHA256,
  MIGRATION_0014_SOURCE_FILE,
  MIGRATION_0014_SQL,
  MIGRATION_0014_TABLES,
} from './migrations/sql0014.generated.js';
import {
  MIGRATION_0015_SHA256,
  MIGRATION_0015_SOURCE_FILE,
  MIGRATION_0015_SQL,
  MIGRATION_0015_TABLES,
} from './migrations/sql0015.generated.js';
import {
  MIGRATION_0016_SHA256,
  MIGRATION_0016_SOURCE_FILE,
  MIGRATION_0016_SQL,
  MIGRATION_0016_TABLES,
} from './migrations/sql0016.generated.js';
import {
  MIGRATION_0017_SHA256,
  MIGRATION_0017_SOURCE_FILE,
  MIGRATION_0017_SQL,
  MIGRATION_0017_TABLES,
} from './migrations/sql0017.generated.js';
import {
  MIGRATION_0018_SHA256,
  MIGRATION_0018_SOURCE_FILE,
  MIGRATION_0018_SQL,
  MIGRATION_0018_TABLES,
} from './migrations/sql0018.generated.js';
import {
  MIGRATION_0019_SHA256,
  MIGRATION_0019_SOURCE_FILE,
  MIGRATION_0019_SQL,
  MIGRATION_0019_TABLES,
} from './migrations/sql0019.generated.js';
import {
  MIGRATION_0020_SHA256,
  MIGRATION_0020_SOURCE_FILE,
  MIGRATION_0020_SQL,
  MIGRATION_0020_TABLES,
} from './migrations/sql0020.generated.js';

export interface RegisteredMigration {
  id: string;
  sourceFile: string;
  sha256: string;
  /** Tables the migration creates (status check list). */
  tables: readonly string[];
  sql: string;
}

export const MIGRATION_REGISTRY: Record<string, RegisteredMigration> = {
  // 0012 registered after the fact (2026-12-20): production 0013
  // FK warnings proved Sprint 4's 0012 had never fully applied
  // there (lead_segments/campaigns missing). Apply 0012 first,
  // then re-run 0013 to add its 3 guarded FKs.
  '0012': {
    id: '0012',
    sourceFile: MIGRATION_0012_SOURCE_FILE,
    sha256: MIGRATION_0012_SHA256,
    tables: MIGRATION_0012_TABLES,
    sql: MIGRATION_0012_SQL,
  },
  '0013': {
    id: '0013',
    sourceFile: MIGRATION_0013_SOURCE_FILE,
    sha256: MIGRATION_0013_SHA256,
    tables: MIGRATION_0013_TABLES,
    sql: MIGRATION_0013_SQL,
  },
  // 0014 (Sprint 6 batch D): API/portal tables. Hardened phased
  // shape from the start like 0012/0013; apply after 0013 (its FKs
  // reference organizations/users/leads/usage_records only, so it
  // also completes standalone with warnings if a referenced table
  // is missing — re-run after 0012/0013 to add those FKs).
  '0014': {
    id: '0014',
    sourceFile: MIGRATION_0014_SOURCE_FILE,
    sha256: MIGRATION_0014_SHA256,
    tables: MIGRATION_0014_TABLES,
    sql: MIGRATION_0014_SQL,
  },
  // 0015 (Sprint 7 batch B): SSO/MFA/security policy + SOC 2
  // readiness tables. Hardened phased shape like 0012-0014; apply
  // after 0014 (FKs reference organizations/users plus its own
  // mfa_enrolments/access_reviews, so it also completes standalone
  // with warnings if a referenced table is missing). Applying it
  // never locks legacy users out: policy defaults are off +
  // grandfathered-exempt.
  '0015': {
    id: '0015',
    sourceFile: MIGRATION_0015_SOURCE_FILE,
    sha256: MIGRATION_0015_SHA256,
    tables: MIGRATION_0015_TABLES,
    sql: MIGRATION_0015_SQL,
  },
  // 0016: data repair only (no tables) — backfill inbound SMS
  // whose sms_messages insert failed silently before the fix,
  // from durable webhook_events payloads. Idempotent.
  '0016': {
    id: '0016',
    sourceFile: MIGRATION_0016_SOURCE_FILE,
    sha256: MIGRATION_0016_SHA256,
    tables: MIGRATION_0016_TABLES,
    sql: MIGRATION_0016_SQL,
  },
  // 0017: data repair only (no tables) — backfill outbound/inbound
  // SMS lost to the wrapped-42P10 ON CONFLICT inference failure,
  // repair delivery-webhook placeholder rows, and recreate the
  // partial unique index (guarded against legacy duplicates).
  '0017': {
    id: '0017',
    sourceFile: MIGRATION_0017_SOURCE_FILE,
    sha256: MIGRATION_0017_SHA256,
    tables: MIGRATION_0017_TABLES,
    sql: MIGRATION_0017_SQL,
  },
  // 0018: per-team-user compliance controls (director Give/Remove
  // toggles). No row = all enforced; hard blocks never bypass.
  '0018': {
    id: '0018',
    sourceFile: MIGRATION_0018_SOURCE_FILE,
    sha256: MIGRATION_0018_SHA256,
    tables: MIGRATION_0018_TABLES,
    sql: MIGRATION_0018_SQL,
  },
  // 0019: merge exact duplicate sms_messages (one send, curly vs
  // straight apostrophe), keep DELIVERED/lead-linked/earliest.
  '0019': {
    id: '0019',
    sourceFile: MIGRATION_0019_SOURCE_FILE,
    sha256: MIGRATION_0019_SHA256,
    tables: MIGRATION_0019_TABLES,
    sql: MIGRATION_0019_SQL,
  },
  // 0020: leads list/import indexes (org+active+created/score,
  // stage, assigned, normalized phone/domain/name-city).
  '0020': {
    id: '0020',
    sourceFile: MIGRATION_0020_SOURCE_FILE,
    sha256: MIGRATION_0020_SHA256,
    tables: MIGRATION_0020_TABLES,
    sql: MIGRATION_0020_SQL,
  },
};

export function getRegisteredMigration(id: unknown): RegisteredMigration | null {
  if (typeof id !== 'string') return null;
  return MIGRATION_REGISTRY[id.trim()] || null;
}

export function listRegisteredMigrations(): Array<{
  id: string;
  sourceFile: string;
  tableCount: number;
}> {
  return Object.values(MIGRATION_REGISTRY).map((m) => ({
    id: m.id,
    sourceFile: m.sourceFile,
    tableCount: m.tables.length,
  }));
}

/** Exact confirmation text the admin must type to run a migration. */
export function migrationConfirmText(id: string): string {
  return `APPLY ${id}`;
}

/**
 * Which environment this deployment is, from Vercel's own env vars.
 * Honest labelling only — this identifies the deployment, and the
 * migration applies to whichever database that deployment's
 * DATABASE_URL points to. No host/credential detail is exposed.
 */
export interface DeploymentEnvironment {
  vercelEnv: string | null; // 'production' | 'preview' | 'development'
  gitRef: string | null;
  nodeEnv: string | null;
  label: string;
  warning: string;
}

export function deploymentEnvironment(
  env: NodeJS.ProcessEnv = process.env
): DeploymentEnvironment {
  const vercelEnv = env.VERCEL_ENV?.trim() || null;
  const gitRef = env.VERCEL_GIT_COMMIT_REF?.trim() || null;
  const nodeEnv = env.NODE_ENV?.trim() || null;
  const label =
    vercelEnv === 'production'
      ? 'Production deployment'
      : vercelEnv === 'preview'
        ? `Preview deployment${gitRef ? ` (branch ${gitRef})` : ''} — staging`
        : vercelEnv === 'development'
          ? 'Development deployment'
          : `Local / unknown deployment (NODE_ENV=${nodeEnv || 'unset'})`;
  return {
    vercelEnv,
    gitRef,
    nodeEnv,
    label,
    warning:
      'This applies to the database this deployment is connected to. ' +
      'On the staging preview that is the staging database; on the ' +
      'production site it is the production database.',
  };
}

/**
 * Split SQL into statements, respecting:
 * - single-quoted strings ('' escape; backslash escapes in E'...')
 * - double-quoted identifiers ("" escape)
 * - line comments (--) and block comments (/* ... *\/, nested)
 * - dollar-quoted bodies ($tag$ ... $tag$, incl. bare $$)
 * Semicolons inside any of those do not split. Comment-only /
 * whitespace-only chunks are dropped.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let hasCode = false;
  let i = 0;
  const n = sql.length;

  const push = () => {
    if (hasCode && current.trim()) statements.push(current.trim());
    current = '';
    hasCode = false;
  };

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : '';

    // Line comment
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      current += sql.slice(i, stop);
      i = stop;
      continue;
    }
    // Block comment (Postgres nests them)
    if (ch === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth += 1;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      current += sql.slice(i, j);
      i = j;
      continue;
    }
    // Single-quoted string
    if (ch === "'") {
      // E'...' strings treat backslash as an escape character.
      const prev = current.replace(/\s+$/, '').slice(-1);
      const beforePrev = current.replace(/\s+$/, '').slice(-2, -1);
      const isEscapeString =
        (prev === 'E' || prev === 'e') && !/[A-Za-z0-9_$]/.test(beforePrev);
      let j = i + 1;
      while (j < n) {
        if (isEscapeString && sql[j] === '\\') {
          j += 2;
          continue;
        }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      current += sql.slice(i, j);
      hasCode = true;
      i = j;
      continue;
    }
    // Double-quoted identifier
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      current += sql.slice(i, j);
      hasCode = true;
      i = j;
      continue;
    }
    // Dollar-quoted string: $tag$ ... $tag$ (tag may be empty)
    if (ch === '$') {
      const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const close = sql.indexOf(tag, i + tag.length);
        const stop = close === -1 ? n : close + tag.length;
        current += sql.slice(i, stop);
        hasCode = true;
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      current += ch;
      push();
      i += 1;
      continue;
    }
    current += ch;
    if (!/\s/.test(ch)) hasCode = true;
    i += 1;
  }
  push();
  return statements;
}

/** Tables a migration creates, parsed from its SQL (CREATE TABLE). */
export function extractCreatedTables(sql: string): string[] {
  return [
    ...sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi),
  ].map((m) => m[1]);
}

/** Minimal query surface so tests can inject a mocked executor. */
export interface MigrationExecutor {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  release?: () => Promise<void>;
  /**
   * Drain Postgres NOTICE messages received since the last call.
   * Migration 0013's guarded DO blocks RAISE NOTICE
   * 'MCA_MIGRATION_WARNING: ...' when a legacy-data hazard (orphan
   * FK rows, duplicate rows blocking a unique index, un-backfillable
   * NOT NULL) is skipped instead of aborting the run; the runner
   * surfaces those in the result/audit/UI, never silently.
   */
  takeNotices?: () => string[];
}

export interface MigrationStatus {
  migration: string;
  sourceFile: string;
  expectedTables: number;
  presentTables: string[];
  missingTables: string[];
  presentCount: number;
  complete: boolean;
  /** Whole-database leads row count (migration safety check). */
  leadsTotal: number | null;
  /** Leads in the caller's organisation. */
  leadsInOrganization: number | null;
}

export async function getMigrationStatus(
  executor: MigrationExecutor,
  migration: RegisteredMigration,
  organizationId: number
): Promise<MigrationStatus> {
  const tablesResult = await executor.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [[...migration.tables]]
  );
  const present = new Set(
    (tablesResult.rows || []).map((r: any) => String(r.table_name))
  );
  const presentTables = migration.tables.filter((t) => present.has(t));
  const missingTables = migration.tables.filter((t) => !present.has(t));

  let leadsTotal: number | null = null;
  let leadsInOrganization: number | null = null;
  try {
    const leadsResult = await executor.query(
      `SELECT count(*)::bigint AS total,
              count(*) FILTER (WHERE organization_id = $1)::bigint AS in_org
         FROM leads`,
      [organizationId]
    );
    const row = leadsResult.rows?.[0];
    if (row) {
      leadsTotal = Number(row.total);
      leadsInOrganization = Number(row.in_org);
    }
  } catch {
    // leads table/column shape unexpected: report null, never guess.
    leadsTotal = null;
    leadsInOrganization = null;
  }

  return {
    migration: migration.id,
    sourceFile: migration.sourceFile,
    expectedTables: migration.tables.length,
    presentTables,
    missingTables,
    presentCount: presentTables.length,
    complete: missingTables.length === 0,
    leadsTotal,
    leadsInOrganization,
  };
}

export interface MigrationRunResult {
  migration: string;
  statementsTotal: number;
  statementsExecuted: number;
  /** 1-based index of the statement that failed, or null. */
  failedStatementIndex: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** True when another run already holds the advisory lock. */
  lockedByOtherRun: boolean;
  success: boolean;
  /**
   * Guarded-step warnings (MCA_MIGRATION_WARNING notices): steps
   * skipped because of legacy data, e.g. a foreign key blocked by
   * orphan rows or a unique index blocked by duplicates. The run
   * still succeeds; fix the data and re-run to complete those steps.
   * Capped list; warningCount is the true total.
   */
  warnings: string[];
  warningCount: number;
}

export const MIGRATION_WARNING_PREFIX = 'MCA_MIGRATION_WARNING:';
const MAX_REPORTED_WARNINGS = 100;

/** Strip anything secret-shaped from a DB error before reporting it. */
export function sanitizeMigrationError(err: any): { code: string | null; message: string } {
  const code = typeof err?.code === 'string' ? err.code : null;
  let message = String(err?.message || err || 'Unknown database error');
  message = message
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[connection string redacted]')
    .replace(/password\s*=\s*[^\s;]+/gi, 'password=[redacted]')
    .slice(0, 300);
  return { code, message };
}

/**
 * Execute a registered migration sequentially on the executor's
 * connection. Idempotent + resumable: re-running after a partial
 * apply (e.g. the truncated Neon pastes) skips what already exists
 * and completes the rest.
 */
export async function runMigration(
  executor: MigrationExecutor,
  migration: RegisteredMigration
): Promise<MigrationRunResult> {
  const statements = splitSqlStatements(migration.sql);
  const base: MigrationRunResult = {
    migration: migration.id,
    statementsTotal: statements.length,
    statementsExecuted: 0,
    failedStatementIndex: null,
    errorCode: null,
    errorMessage: null,
    lockedByOtherRun: false,
    success: false,
    warnings: [],
    warningCount: 0,
  };

  const collectWarnings = () => {
    let notices: string[] = [];
    try {
      notices = executor.takeNotices?.() || [];
    } catch {
      notices = [];
    }
    for (const notice of notices) {
      const text = String(notice || '');
      const at = text.indexOf(MIGRATION_WARNING_PREFIX);
      if (at === -1) continue;
      const warning = sanitizeMigrationError(
        text.slice(at + MIGRATION_WARNING_PREFIX.length).trim()
      ).message;
      base.warningCount += 1;
      if (base.warnings.length < MAX_REPORTED_WARNINGS) {
        base.warnings.push(warning);
      }
    }
  };

  let locked = false;
  try {
    const lockResult = await executor.query(
      `SELECT pg_try_advisory_lock(hashtext($1)) AS locked`,
      [`mca-migration-${migration.id}`]
    );
    locked = lockResult.rows?.[0]?.locked === true;
    if (!locked) {
      return { ...base, lockedByOtherRun: true };
    }

    for (let idx = 0; idx < statements.length; idx += 1) {
      try {
        await executor.query(statements[idx]);
        base.statementsExecuted += 1;
        collectWarnings();
      } catch (err: any) {
        collectWarnings();
        const { code, message } = sanitizeMigrationError(err);
        return {
          ...base,
          failedStatementIndex: idx + 1,
          errorCode: code,
          errorMessage: message,
        };
      }
    }
    return { ...base, success: true };
  } catch (err: any) {
    const { code, message } = sanitizeMigrationError(err);
    return { ...base, errorCode: code, errorMessage: message };
  } finally {
    if (locked) {
      await executor
        .query(`SELECT pg_advisory_unlock(hashtext($1))`, [
          `mca-migration-${migration.id}`,
        ])
        .catch(() => null);
    }
  }
}
