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
  /** MCA_MIGRATION_WARNING notice to emit on the first DO block. */
  warningToEmit: string | null = null;
  private notices: string[] = [];

  takeNotices(): string[] {
    return this.notices.splice(0, this.notices.length);
  }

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
    if (this.warningToEmit && sql.startsWith('DO $mca$')) {
      this.notices.push(`MCA_MIGRATION_WARNING: ${this.warningToEmit}`);
      this.warningToEmit = null;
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
  // Phased legacy-proof shape: 43 creates + 43 add-column alters +
  // 43 backfill/PK DO + 43 FK DO + 21 unique-index DO + 54 plain
  // indexes + 43 RLS DO = 290 (was 310 before the restructure).
  assert.equal(statements.length, 290);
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

/**
 * Column-aware executor simulating the live staging failure
 * (2026-12-20): a legacy runtime-created inbound_calls (pre-Sprint 5,
 * see migration 0009) plus truncated-paste partial tables. Index
 * statements referencing a missing column throw 42703 exactly like
 * Postgres did at old statement 9; the phased migration must add
 * every column before any index/FK/RLS statement references it.
 */
class LegacyExecutor implements MigrationExecutor {
  columns = new Map<string, Set<string>>([
    // Legacy shape: no lead_id/agent_id/routing_*/transport/... .
    ['inbound_calls', new Set(['id', 'organization_id', 'call_control_id',
      'from_number', 'to_number', 'status', 'created_at'])],
    // Truncated-paste partials: table exists, most columns missing.
    ['sophia_agents', new Set(['id', 'organization_id', 'name'])],
    ['inbound_routing_configs', new Set(['id', 'organization_id'])],
    ['qa_reviews', new Set(['id'])],
  ]);
  executed: string[] = [];
  /** Simulate legacy duplicates / orphan rows in guarded steps. */
  warnOnUniqueIndex: string | null = null;
  warnOnForeignKey: string | null = null;
  private notices: string[] = [];

  takeNotices(): string[] {
    return this.notices.splice(0, this.notices.length);
  }

  private requireColumns(table: string, cols: string[]) {
    const have = this.columns.get(table);
    if (!have) {
      const err: any = new Error(`relation "${table}" does not exist`);
      err.code = '42P01';
      throw err;
    }
    for (const col of cols) {
      if (!have.has(col)) {
        const err: any = new Error(`column "${col}" does not exist`);
        err.code = '42703';
        throw err;
      }
    }
  }

  async query(text: string, params?: unknown[]): Promise<{ rows: any[] }> {
    const sql = text.trim();
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [] };
    if (sql.includes('information_schema.tables')) {
      const wanted = (params?.[0] as string[]) || [];
      return {
        rows: wanted
          .filter((t) => this.columns.has(t))
          .map((table_name) => ({ table_name })),
      };
    }
    if (/FROM leads\b/.test(sql)) return { rows: [{ total: 2, in_org: 2 }] };

    const create = /CREATE TABLE IF NOT EXISTS "([a-z0-9_]+)" \(([\s\S]*?)\n\);/.exec(sql);
    if (create) {
      if (!this.columns.has(create[1])) {
        const cols = [...create[2].matchAll(/^\s+"([a-z0-9_]+)"/gm)].map((m) => m[1]);
        this.columns.set(create[1], new Set(cols));
      }
      this.executed.push(sql);
      return { rows: [] };
    }
    const alterAdd = /^ALTER TABLE "([a-z0-9_]+)"/.exec(sql);
    if (alterAdd && sql.includes('ADD COLUMN IF NOT EXISTS')) {
      const have = this.columns.get(alterAdd[1]);
      if (!have) {
        const err: any = new Error(`relation "${alterAdd[1]}" does not exist`);
        err.code = '42P01';
        throw err;
      }
      for (const m of sql.matchAll(/ADD COLUMN IF NOT EXISTS "([a-z0-9_]+)"/g)) {
        have.add(m[1]);
      }
      this.executed.push(sql);
      return { rows: [] };
    }
    // Plain + unique indexes: every indexed column must already exist.
    for (const m of sql.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "([a-z0-9_]+)"\s+ON "([a-z0-9_]+)" \(([^)]+)\)/g)) {
      const cols = m[3].split(',').map((c) => c.trim().replace(/"/g, ''));
      this.requireColumns(m[2], cols);
      if (this.warnOnUniqueIndex === m[1]) {
        this.notices.push(
          `MCA_MIGRATION_WARNING: unique index ${m[1]} on ${m[2]} not created ` +
          '(legacy duplicate rows?): could not create unique index'
        );
      }
    }
    // FK additions: source column must exist; referenced 0013 table
    // must exist (pre-0013 tables are assumed present).
    for (const m of sql.matchAll(/ALTER TABLE "([a-z0-9_]+)" ADD CONSTRAINT "[a-z0-9_]+"\s+FOREIGN KEY \("([a-z0-9_]+)"\) REFERENCES "([a-z0-9_]+)"/g)) {
      this.requireColumns(m[1], [m[2]]);
      if (migration.tables.includes(m[3])) this.requireColumns(m[3], ['id']);
      if (this.warnOnForeignKey === `${m[1]}.${m[2]}`) {
        this.notices.push(
          `MCA_MIGRATION_WARNING: foreign key ${m[1]}.${m[2]} -> ${m[3]}.id ` +
          'not added: insert or update violates foreign key constraint'
        );
      }
    }
    // RLS / backfill DO blocks reference organization_id.
    for (const m of sql.matchAll(/ALTER TABLE "([a-z0-9_]+)" (?:ENABLE|FORCE) ROW LEVEL SECURITY/g)) {
      this.requireColumns(m[1], ['organization_id']);
    }
    this.executed.push(sql);
    return { rows: [] };
  }
}

test('0013 phased shape: all columns added before any index/FK/RLS reference', () => {
  const statements = splitSqlStatements(migration.sql);
  const lastAddColumn = statements.reduce(
    (acc, s, i) => (s.includes('ADD COLUMN IF NOT EXISTS') ? i : acc), -1
  );
  const firstIndex = statements.findIndex((s) => /CREATE (UNIQUE )?INDEX/.test(s));
  const firstFk = statements.findIndex((s) => s.includes('ADD CONSTRAINT'));
  const firstRls = statements.findIndex((s) => s.includes('ROW LEVEL SECURITY'));
  assert.ok(lastAddColumn > 0 && lastAddColumn < firstIndex, 'columns before indexes');
  assert.ok(lastAddColumn < firstFk, 'columns before foreign keys');
  assert.ok(lastAddColumn < firstRls, 'columns before RLS');
  // Every table: create immediately followed by its add-column alter
  // covering every created column; no inline REFERENCES anywhere in
  // phase 1 (FKs are phase-3 guarded constraints, 143 of them).
  for (let i = 0; i < statements.length; i += 1) {
    const create = /CREATE TABLE IF NOT EXISTS "([a-z0-9_]+)" \(([\s\S]*?)\n\);/.exec(statements[i]);
    if (!create) continue;
    assert.equal(create[2].includes('REFERENCES'), false, `${create[1]} inline FK`);
    const alter = statements[i + 1];
    assert.match(alter, new RegExp(`^ALTER TABLE "${create[1]}"`));
    for (const m of create[2].matchAll(/^\s+"([a-z0-9_]+)"/gm)) {
      assert.ok(
        alter.includes(`ADD COLUMN IF NOT EXISTS "${m[1]}"`),
        `${create[1]}.${m[1]} missing from phase-1 alter`
      );
    }
    // Added columns never carry NOT NULL (legacy rows must not fail).
    assert.equal(/ADD COLUMN IF NOT EXISTS "[a-z0-9_]+" [a-z ]+NOT NULL/.test(alter), false);
  }
  assert.equal((migration.sql.match(/ADD CONSTRAINT/g) || []).length, 143);
  // Unique indexes only inside guarded DO blocks.
  for (const s of statements) {
    if (s.includes('CREATE UNIQUE INDEX')) {
      assert.ok(s.includes('DO $mca$') && s.includes('MCA_MIGRATION_WARNING'), s.slice(0, 80));
    }
  }
});

test('run against legacy inbound_calls missing lead_id + partial tables completes; re-run idempotent', async () => {
  const executor = new LegacyExecutor();
  const result = await runMigration(executor, migration);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.statementsExecuted, 290);
  assert.equal(result.warningCount, 0);
  assert.equal(executor.columns.size, 43);
  const inbound = executor.columns.get('inbound_calls')!;
  for (const col of ['lead_id', 'agent_id', 'routing_decision', 'routing_reason',
    'transcript_status', 'sophia_config_version', 'transport', 'sip_destination',
    'agent_online_at_routing', 'hangup_cause', 'sip_response_code', 'updated_at']) {
    assert.ok(inbound.has(col), `inbound_calls.${col} added`);
  }
  // Partial tables gained every column their phase-1 alter lists.
  const statements = splitSqlStatements(migration.sql);
  for (const s of statements) {
    const alter = /^ALTER TABLE "([a-z0-9_]+)"/.exec(s);
    if (!alter || !s.includes('ADD COLUMN IF NOT EXISTS')) continue;
    for (const m of s.matchAll(/ADD COLUMN IF NOT EXISTS "([a-z0-9_]+)"/g)) {
      assert.ok(executor.columns.get(alter[1])!.has(m[1]), `${alter[1]}.${m[1]}`);
    }
  }
  const rerun = await runMigration(executor, migration);
  assert.equal(rerun.success, true);
  assert.equal(rerun.statementsExecuted, 290);
});

test('guarded-step warnings surface in result (legacy duplicates + orphan FK), run still succeeds', async () => {
  const executor = new LegacyExecutor();
  executor.warnOnUniqueIndex = 'inbound_calls_org_call_control_uniq';
  executor.warnOnForeignKey = 'agent_call_syncs.lead_id';
  const result = await runMigration(executor, migration);
  assert.equal(result.success, true);
  assert.equal(result.warningCount, 2);
  assert.match(result.warnings[0], /foreign key agent_call_syncs\.lead_id/);
  assert.match(result.warnings[1], /unique index inbound_calls_org_call_control_uniq/);
});

test('run via API: warnings in response + audit newData', async () => {
  const executor = new MockExecutor();
  executor.warningToEmit =
    'unique index inbound_calls_org_call_control_uniq on inbound_calls not created (legacy duplicate rows?)';
  const audit = new InMemoryAuditStore();
  await withMigrationServer(executor, audit, async (base, headers) => {
    const run = await fetch(`${base}/api/admin/migrations/run`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ migration: '0013', confirm: 'APPLY 0013' }),
    });
    assert.equal(run.status, 200);
    const body = await run.json();
    assert.equal(body.result.warningCount, 1);
    assert.match(body.result.warnings[0], /unique index inbound_calls_org_call_control_uniq/);
  });
  const { entries } = await audit.list(1, { action: 'migration.run' });
  const success = entries.find((e) => e.outcome === 'success')!;
  assert.equal((success.newData as any).warningCount, 1);
  assert.match((success.newData as any).warnings[0], /unique index/);
});
