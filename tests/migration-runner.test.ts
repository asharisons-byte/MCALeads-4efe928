import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import { __resetInMemoryTestState } from '../src/db/repository.js';
import { InMemoryAuditStore } from '../src/server/auditLog.js';
import { createMigrationRouter } from '../src/routes/migrationRoutes.js';
import {
  extractCreatedTables,
  getRegisteredMigration,
  migrationConfirmText,
  runMigration,
  splitSqlStatements,
  type MigrationExecutor,
} from '../src/server/migrationRunner.js';
import { hasPermission } from '../src/utils/permissions.js';

/**
 * Server-side migration runner (Sprint 5 follow-up): replaces Neon
 * SQL-editor pastes that truncated mid-0013. No real DB is touched:
 * a mocked executor simulates table presence, 42P01 on statements
 * referencing missing tables, advisory locking and failures.
 */

const migration = getRegisteredMigration('0013')!;

class MockExecutor implements MigrationExecutor {
  present = new Set<string>();
  executed: string[] = [];
  lockAvailable = true;
  failOnceContaining: string | null = null;
  leadsTotal = 2;
  leadsInOrg = 1;

  async query(text: string, params?: unknown[]): Promise<{ rows: any[] }> {
    const sql = text.trim();
    if (sql.includes('pg_try_advisory_lock')) {
      return { rows: [{ locked: this.lockAvailable }] };
    }
    if (sql.includes('pg_advisory_unlock')) return { rows: [] };
    if (sql.includes('information_schema.tables')) {
      const wanted = (params?.[0] as string[]) || [];
      return {
        rows: wanted
          .filter((t) => this.present.has(t))
          .map((table_name) => ({ table_name })),
      };
    }
    if (/FROM leads\b/.test(sql)) {
      return { rows: [{ total: this.leadsTotal, in_org: this.leadsInOrg }] };
    }
    if (this.failOnceContaining && sql.includes(this.failOnceContaining)) {
      const marker = this.failOnceContaining;
      this.failOnceContaining = null;
      const err: any = new Error(`simulated failure at ${marker}`);
      err.code = 'XX000';
      throw err;
    }
    const create = /CREATE TABLE IF NOT EXISTS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i.exec(sql);
    if (create) {
      this.present.add(create[1]);
      this.executed.push(sql);
      return { rows: [] };
    }
    // Statements touching a not-yet-created 0013 table error like
    // Postgres 42P01 — the exact truncated-paste failure mode.
    for (const table of migration.tables) {
      const touches =
        new RegExp(`ALTER TABLE\\s+"${table}"`).test(sql) ||
        new RegExp(`ON\\s+"${table}"\\s*\\(`).test(sql) ||
        new RegExp(`REFERENCES\\s+"${table}"\\s*\\(`).test(sql);
      if (touches && !this.present.has(table)) {
        const err: any = new Error(`relation "${table}" does not exist`);
        err.code = '42P01';
        throw err;
      }
    }
    this.executed.push(sql);
    return { rows: [] };
  }
}

async function withMigrationServer(
  executor: MockExecutor,
  audit: InMemoryAuditStore,
  fn: (baseUrl: string, headers: Record<string, string>) => Promise<void>
) {
  __resetInMemoryTestState();
  const auth = setupTestAuth({
    extraUsers: [
      {
        token: 'test-sdr-token',
        id: 2,
        uid: 'uid-test-sdr',
        email: 'sdr@mcaleads.test',
        displayName: 'Test SDR',
        role: 'SDR',
      },
      {
        token: 'test-manager-token',
        id: 3,
        uid: 'uid-test-manager',
        email: 'manager@mcaleads.test',
        displayName: 'Test Manager',
        role: 'SALES_MANAGER',
      },
    ],
  });
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createMigrationRouter({
      createExecutor: async () => executor,
      auditStore: audit,
    })
  );
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as { port: number };
    await fn(`http://127.0.0.1:${addr.port}`, auth.authHeaders);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    auth.cleanup();
  }
}

test('statement splitter respects quotes, comments and dollar-quoted bodies', () => {
  const sql = [
    '-- comment; with semicolon',
    "CREATE TABLE t (note text DEFAULT 'a;b', q text DEFAULT 'it''s;ok');",
    '/* block; comment /* nested; */ still; comment */',
    'CREATE FUNCTION f() RETURNS void AS $$ BEGIN RAISE NOTICE \'x;y\'; END; $$ LANGUAGE plpgsql;',
    'CREATE FUNCTION g() RETURNS void AS $body$ BEGIN PERFORM 1; END; $body$ LANGUAGE plpgsql;',
    'ALTER TABLE "weird;name" ADD COLUMN c text;',
    "INSERT INTO t VALUES (E'escaped\\';still string');",
    '-- trailing comment only',
  ].join('\n');
  const statements = splitSqlStatements(sql);
  assert.equal(statements.length, 5);
  assert.match(statements[0], /CREATE TABLE t/);
  assert.match(statements[1], /CREATE FUNCTION f/);
  assert.match(statements[2], /CREATE FUNCTION g/);
  assert.match(statements[3], /weird;name/);
  assert.match(statements[4], /INSERT INTO t/);
  assert.deepEqual(splitSqlStatements('-- only a comment\n/* and another; */'), []);
  assert.deepEqual(splitSqlStatements(''), []);
});

test('0013 registry: 43 tables, bundled SQL identical to drizzle file', () => {
  assert.equal(migration.tables.length, 43);
  assert.deepEqual(extractCreatedTables(migration.sql), [...migration.tables]);
  const drizzleSql = fs.readFileSync(
    path.join(process.cwd(), 'drizzle', migration.sourceFile),
    'utf8'
  );
  assert.equal(migration.sql, drizzleSql, 'bundled SQL must match drizzle file byte-for-byte');
  assert.equal(
    crypto.createHash('sha256').update(drizzleSql, 'utf8').digest('hex'),
    migration.sha256
  );
  const statements = splitSqlStatements(migration.sql);
  assert.ok(statements.length > 300, `expected 300+ statements, got ${statements.length}`);
  assert.equal(migrationConfirmText('0013'), 'APPLY 0013');
  assert.equal(getRegisteredMigration('9999'), null);
  assert.equal(getRegisteredMigration('../../etc/passwd'), null);
});

test('migrations.manage is Agency Director only', () => {
  assert.equal(hasPermission('AGENCY_DIRECTOR', 'migrations.manage'), true);
  assert.equal(hasPermission('Admin', 'migrations.manage'), true);
  assert.equal(hasPermission('SALES_MANAGER', 'migrations.manage'), false);
  assert.equal(hasPermission('SDR', 'migrations.manage'), false);
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'migrations.manage'), false);
});

test('status: auth + permission denial, partial tables and leads counts', async () => {
  const executor = new MockExecutor();
  // Simulate the truncated pastes: only the first few tables landed.
  for (const table of migration.tables.slice(0, 3)) executor.present.add(table);
  const audit = new InMemoryAuditStore();

  await withMigrationServer(executor, audit, async (base, headers) => {
    const unauth = await fetch(`${base}/api/admin/migrations/status?migration=0013`);
    assert.equal(unauth.status, 401);

    for (const token of ['test-sdr-token', 'test-manager-token']) {
      const denied = await fetch(`${base}/api/admin/migrations/status?migration=0013`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(denied.status, 403, `${token} must be denied`);
    }

    const res = await fetch(`${base}/api/admin/migrations/status?migration=0013`, {
      headers,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.status.expectedTables, 43);
    assert.equal(body.status.presentCount, 3);
    assert.equal(body.status.complete, false);
    assert.ok(body.status.missingTables.includes('voicemail_messages'));
    assert.ok(body.status.missingTables.includes('call_followup_tasks'));
    assert.equal(body.status.leadsTotal, 2);
    assert.equal(body.status.leadsInOrganization, 1);
    assert.equal(body.confirmText, 'APPLY 0013');
    assert.ok(body.environment.label, 'environment label present');
    assert.match(body.environment.warning, /database this deployment/);
    const raw = JSON.stringify(body);
    assert.equal(raw.includes('CREATE TABLE'), false, 'SQL must never be exposed');
    assert.equal(/postgres(?:ql)?:\/\//.test(raw), false);

    const unknown = await fetch(`${base}/api/admin/migrations/status?migration=9999`, {
      headers,
    });
    assert.equal(unknown.status, 404);
  });
});

test('run: wrong confirm denied + audited; correct confirm completes partial apply; re-run idempotent', async () => {
  const executor = new MockExecutor();
  for (const table of migration.tables.slice(0, 3)) executor.present.add(table);
  const audit = new InMemoryAuditStore();

  await withMigrationServer(executor, audit, async (base, headers) => {
    const post = (payload: unknown, hdrs = headers) =>
      fetch(`${base}/api/admin/migrations/run`, {
        method: 'POST',
        headers: { ...hdrs, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

    const sdrRun = await post(
      { migration: '0013', confirm: 'APPLY 0013' },
      { Authorization: 'Bearer test-sdr-token' }
    );
    assert.equal(sdrRun.status, 403);
    assert.equal(executor.executed.length, 0, 'denied run must not execute SQL');

    const wrong = await post({ migration: '0013', confirm: 'apply 0013' });
    assert.equal(wrong.status, 400);
    assert.equal((await wrong.json()).code, 'MIGRATION_CONFIRM_MISMATCH');
    assert.equal(executor.executed.length, 0);

    const unknown = await post({ migration: '9999', confirm: 'APPLY 9999' });
    assert.equal(unknown.status, 404);

    const run = await post({ migration: '0013', confirm: 'APPLY 0013' });
    assert.equal(run.status, 200);
    const runBody = await run.json();
    assert.equal(runBody.success, true);
    assert.equal(runBody.result.statementsExecuted, runBody.result.statementsTotal);
    assert.equal(runBody.status.presentCount, 43);
    assert.equal(runBody.status.complete, true);
    assert.equal(runBody.status.leadsTotal, 2);
    assert.equal(JSON.stringify(runBody).includes('CREATE TABLE'), false);

    // Idempotent re-run: everything already exists, still succeeds.
    const rerun = await post({ migration: '0013', confirm: 'APPLY 0013' });
    assert.equal(rerun.status, 200);
    assert.equal((await rerun.json()).status.presentCount, 43);
  });

  const { entries } = await audit.list(1, { action: 'migration.run' });
  const outcomes = entries.map((e) => `${e.outcome}:${e.reason || ''}`);
  assert.ok(outcomes.includes('denied:CONFIRM_MISMATCH'), outcomes.join(','));
  assert.ok(outcomes.includes('denied:MIGRATION_NOT_REGISTERED'), outcomes.join(','));
  assert.equal(entries.filter((e) => e.outcome === 'success').length, 2);
  const success = entries.find((e) => e.outcome === 'success')!;
  assert.equal((success.newData as any).tablesPresentAfter, 43);
  assert.equal(JSON.stringify(entries).includes('CREATE TABLE'), false);
});

test('run: statement failure stops with index, then resume completes; lock conflict is 409', async () => {
  const executor = new MockExecutor();
  const audit = new InMemoryAuditStore();
  const statements = splitSqlStatements(migration.sql);
  const failIndex = statements.findIndex((s) => s.includes('"qa_reviews"'));
  assert.ok(failIndex > 0);
  executor.failOnceContaining = '"qa_reviews"';

  await withMigrationServer(executor, audit, async (base, headers) => {
    const post = () =>
      fetch(`${base}/api/admin/migrations/run`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ migration: '0013', confirm: 'APPLY 0013' }),
      });

    const failed = await post();
    assert.equal(failed.status, 500);
    const failedBody = await failed.json();
    assert.equal(failedBody.result.failedStatementIndex, failIndex + 1);
    assert.equal(failedBody.result.statementsExecuted, failIndex);
    assert.match(failedBody.error, /run it again to resume/);

    const resumed = await post();
    assert.equal(resumed.status, 200);
    assert.equal((await resumed.json()).status.presentCount, 43);

    executor.lockAvailable = false;
    const locked = await post();
    assert.equal(locked.status, 409);
    assert.equal((await locked.json()).code, 'MIGRATION_ALREADY_RUNNING');
  });
});

test('runMigration with mocked executor: sequential order preserved', async () => {
  const executor = new MockExecutor();
  const result = await runMigration(executor, migration);
  assert.equal(result.success, true);
  assert.deepEqual(executor.executed, splitSqlStatements(migration.sql));
  assert.equal(executor.present.size, 43);
});
