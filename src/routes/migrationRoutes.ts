/**
 * Admin migration runner API (Sprint 5 follow-up).
 *
 *   GET  /api/admin/migrations/status?migration=0013
 *   POST /api/admin/migrations/run  { migration: '0013', confirm: 'APPLY 0013' }
 *
 * Replaces manual Neon SQL-editor pastes (which kept truncating
 * mid-migration). The bundled SQL runs server-side against the
 * database THIS deployment points to: staging preview -> staging
 * DB, production -> production DB. The response names the
 * deployment environment so the admin can see which one they are
 * about to change before confirming.
 *
 * Gates, in order: authenticated active user -> director-only
 * 'migrations.manage' permission (denials audited by middleware) ->
 * rate limit -> registered migration only (caller cannot supply
 * SQL) -> exact typed confirmation -> advisory lock -> sequential
 * idempotent execution. Every run attempt (success / failure /
 * denied confirmation) is audit-logged in the caller's org.
 * Responses never contain SQL, hosts or connection details.
 */
import express, { Response } from 'express';
import {
  requireActiveUser,
  requirePermission,
  AuthRequest,
} from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/security.js';
import { requireMfaStepUp } from '../middleware/mfaGate.js';
import { createPool } from '../db/index.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { auditActorFromRequest, recordAudit, type AuditStore } from '../server/auditLog.js';
import {
  deploymentEnvironment,
  getMigrationStatus,
  getRegisteredMigration,
  listRegisteredMigrations,
  migrationConfirmText,
  runMigration,
  type MigrationExecutor,
} from '../server/migrationRunner.js';

export interface MigrationRouterDeps {
  /** Returns an executor, or null when no database is configured. */
  createExecutor?: () => Promise<MigrationExecutor | null>;
  auditStore?: AuditStore;
}

/**
 * Default executor: one checked-out pooled connection, service RLS
 * context (DDL + whole-DB status counts), bounded statement/lock
 * timeouts. Context is reset before the client returns to the pool
 * so nothing leaks to the next user of the connection.
 */
async function createDefaultExecutor(): Promise<MigrationExecutor | null> {
  const pool = createPool();
  if (!pool) return null;
  const client = await pool.connect();
  try {
    await client.query(
      `SELECT set_config('app.current_organization_id', 'service', false)`
    );
    await client.query(`SET statement_timeout = '25s'`);
    await client.query(`SET lock_timeout = '5s'`);
  } catch (err) {
    client.release();
    throw err;
  }
  // Collect Postgres NOTICEs: migration 0013's guarded steps raise
  // MCA_MIGRATION_WARNING notices for legacy-data hazards they skip
  // (orphan FK rows, duplicates blocking a unique index); the runner
  // drains these via takeNotices and surfaces them, never silently.
  const notices: string[] = [];
  const onNotice = (notice: any) => {
    if (notice?.message) notices.push(String(notice.message));
  };
  client.on('notice', onNotice);
  return {
    query: (text: string, params?: unknown[]) => client.query(text, params),
    takeNotices: () => notices.splice(0, notices.length),
    release: async () => {
      client.removeListener('notice', onNotice);
      try {
        await client.query(`RESET statement_timeout`);
        await client.query(`RESET lock_timeout`);
        await client.query(
          `SELECT set_config('app.current_organization_id', '', false)`
        );
      } catch {
        // Best effort: a failed reset must not mask the run result;
        // the pool error handler covers a broken client.
      } finally {
        client.release();
      }
    },
  };
}

export function createMigrationRouter(deps: MigrationRouterDeps = {}) {
  const router = express.Router();
  const createExecutor = deps.createExecutor || createDefaultExecutor;
  const auditStore = deps.auditStore || getAuditStore();
  const directorOnly = requirePermission('migrations.manage');
  const statusLimiter = createRateLimiter({
    name: 'admin-migrations-status',
    windowMs: 60 * 1000,
    max: 60,
  });
  const runLimiter = createRateLimiter({
    name: 'admin-migrations-run',
    windowMs: 10 * 60 * 1000,
    max: 10,
  });

  router.get(
    '/admin/migrations/status',
    requireActiveUser,
    directorOnly,
    statusLimiter,
    async (req: AuthRequest, res: Response) => {
      const migration = getRegisteredMigration(
        typeof req.query.migration === 'string' ? req.query.migration : '0013'
      );
      if (!migration) {
        return res.status(404).json({
          success: false,
          error: 'Unknown migration. Only registered migrations can be inspected or run.',
          code: 'MIGRATION_NOT_REGISTERED',
          available: listRegisteredMigrations(),
        });
      }
      let executor: MigrationExecutor | null = null;
      try {
        executor = await createExecutor();
        if (!executor) {
          return res.status(503).json({
            success: false,
            error: 'No database is configured for this deployment, so migration status is unavailable.',
            code: 'MIGRATION_DB_NOT_CONFIGURED',
            environment: deploymentEnvironment(),
          });
        }
        const status = await getMigrationStatus(
          executor,
          migration,
          req.dbUser!.organizationId
        );
        return res.json({
          success: true,
          environment: deploymentEnvironment(),
          confirmText: migrationConfirmText(migration.id),
          available: listRegisteredMigrations(),
          status,
        });
      } catch (err: any) {
        console.error('[migrations] status failed:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'Could not read migration status from the database.',
          code: 'MIGRATION_STATUS_FAILED',
          environment: deploymentEnvironment(),
        });
      } finally {
        await executor?.release?.().catch(() => null);
      }
    }
  );

  router.post(
    '/admin/migrations/run',
    requireActiveUser,
    directorOnly,
    runLimiter,
    // Sprint 7 batch B: sensitive-action MFA step-up. Grandfathered /
    // optional / grace / pre-0015 all pass, so the legacy director is
    // never locked out of migrations by this gate.
    requireMfaStepUp('admin.migrations.run'),
    async (req: AuthRequest, res: Response) => {
      const organizationId = req.dbUser!.organizationId;
      const actor = auditActorFromRequest(req);
      const environment = deploymentEnvironment();
      const migration = getRegisteredMigration(req.body?.migration);
      if (!migration) {
        await recordAudit(auditStore, {
          organizationId,
          ...actor,
          action: 'migration.run',
          resourceType: 'migration',
          resourceId: String(req.body?.migration ?? 'unknown').slice(0, 40),
          outcome: 'denied',
          reason: 'MIGRATION_NOT_REGISTERED',
          newData: { environment: environment.label },
        });
        return res.status(404).json({
          success: false,
          error: 'Unknown migration. Only registered migrations can be run.',
          code: 'MIGRATION_NOT_REGISTERED',
          available: listRegisteredMigrations(),
        });
      }

      const expectedConfirm = migrationConfirmText(migration.id);
      if (req.body?.confirm !== expectedConfirm) {
        await recordAudit(auditStore, {
          organizationId,
          ...actor,
          action: 'migration.run',
          resourceType: 'migration',
          resourceId: migration.id,
          outcome: 'denied',
          reason: 'CONFIRM_MISMATCH',
          newData: { environment: environment.label },
        });
        return res.status(400).json({
          success: false,
          error: `Confirmation does not match. Type exactly: ${expectedConfirm}`,
          code: 'MIGRATION_CONFIRM_MISMATCH',
          confirmText: expectedConfirm,
          environment,
        });
      }

      let executor: MigrationExecutor | null = null;
      try {
        executor = await createExecutor();
        if (!executor) {
          return res.status(503).json({
            success: false,
            error: 'No database is configured for this deployment, so the migration cannot run.',
            code: 'MIGRATION_DB_NOT_CONFIGURED',
            environment,
          });
        }

        const before = await getMigrationStatus(executor, migration, organizationId);
        const result = await runMigration(executor, migration);
        const after = await getMigrationStatus(executor, migration, organizationId).catch(
          () => null
        );

        await recordAudit(auditStore, {
          organizationId,
          ...actor,
          action: 'migration.run',
          resourceType: 'migration',
          resourceId: migration.id,
          outcome: result.success
            ? 'success'
            : result.lockedByOtherRun
              ? 'denied'
              : 'failed',
          reason: result.success
            ? null
            : result.lockedByOtherRun
              ? 'MIGRATION_ALREADY_RUNNING'
              : result.errorCode || 'MIGRATION_STATEMENT_FAILED',
          newData: {
            environment: environment.label,
            vercelEnv: environment.vercelEnv,
            gitRef: environment.gitRef,
            statementsTotal: result.statementsTotal,
            statementsExecuted: result.statementsExecuted,
            failedStatementIndex: result.failedStatementIndex,
            tablesPresentBefore: before.presentCount,
            tablesPresentAfter: after?.presentCount ?? null,
            expectedTables: migration.tables.length,
            leadsTotalAfter: after?.leadsTotal ?? null,
            warningCount: result.warningCount,
            warnings: result.warnings.slice(0, 20),
          },
        });

        if (result.lockedByOtherRun) {
          return res.status(409).json({
            success: false,
            error: 'This migration is already running. Wait for it to finish, then check status.',
            code: 'MIGRATION_ALREADY_RUNNING',
            environment,
            result,
            status: after,
          });
        }
        if (!result.success) {
          return res.status(500).json({
            success: false,
            error:
              `Migration stopped at statement ${result.failedStatementIndex} of ` +
              `${result.statementsTotal}: ${result.errorMessage || 'database error'}. ` +
              'Nothing was rolled back — the migration is idempotent, so fix the cause and run it again to resume.',
            code: 'MIGRATION_STATEMENT_FAILED',
            environment,
            result,
            status: after,
          });
        }
        return res.json({
          success: true,
          environment,
          result,
          status: after,
        });
      } catch (err: any) {
        console.error('[migrations] run failed:', err?.message || err);
        await recordAudit(auditStore, {
          organizationId,
          ...actor,
          action: 'migration.run',
          resourceType: 'migration',
          resourceId: migration.id,
          outcome: 'error',
          reason: 'MIGRATION_RUN_ERROR',
          newData: { environment: environment.label },
        });
        return res.status(500).json({
          success: false,
          error: 'Migration run failed before completing. Check status, then run again to resume.',
          code: 'MIGRATION_RUN_ERROR',
          environment,
        });
      } finally {
        await executor?.release?.().catch(() => null);
      }
    }
  );

  return router;
}
