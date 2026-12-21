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
  getMigrationStatus,
  getRegisteredMigration,
  listRegisteredMigrations,
  migrationConfirmText,
  runMigration,
  splitSqlStatements,
  type MigrationExecutor,
} from '../src/server/migrationRunner.js';
import { hasPermission } from '../src/utils/permissions.js';
import {
  __resetMemoryCallingForTest,
  getInboundCall,
  insertAgentCallSync,
  insertCallDispositionRecord,
  insertCallFollowupTask,
  insertHumanHandoffRequest,
  insertInboundCall,
  insertVoicemailMessage,
  isUuidString,
  listAgentCallSyncs,
  listCallDispositionRecords,
  listCallFollowupTasks,
  listHumanHandoffRequests,
  listVoicemailMessages,
  updateInboundCall,
} from '../src/db/callingRepository.js';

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
  // Phased legacy-proof shape: 1 pgcrypto guard + 43 creates + 43
  // add-column alters + 1 UUID-alignment DO + 43 backfill/PK DO +
  // 43 FK DO + 21 unique-index DO + 54 plain indexes + 43 RLS DO
  // = 292 (was 310 before the restructure, 290 before UUID fix).
  assert.equal(statements.length, 292);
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
  /**
   * Column types for the UUID-alignment simulation. Legacy
   * inbound_calls.id is uuid (confirmed live on staging); the five
   * inbound_call_id columns were created integer by the first
   * applied 0013 and must convert on re-run when empty/all-NULL.
   */
  columnTypes = new Map<string, Map<string, string>>([
    ['inbound_calls', new Map([['id', 'uuid']])],
  ]);
  /** 'table.column' entries holding non-null values. */
  nonNullValues = new Set<string>();
  /** FKs actually added: 'table.column'. */
  foreignKeys = new Set<string>();
  private notices: string[] = [];

  typeOf(table: string, column: string): string | undefined {
    return this.columnTypes.get(table)?.get(column);
  }

  private setType(table: string, column: string, type: string) {
    if (!this.columnTypes.has(table)) this.columnTypes.set(table, new Map());
    this.columnTypes.get(table)!.set(column, type);
  }

  /** Seed the already-applied state: 5 integer inbound_call_id columns. */
  seedIntegerInboundRefs(nonNullTables: string[] = []) {
    for (const table of [
      'voicemail_messages', 'call_followup_tasks', 'agent_call_syncs',
      'call_disposition_records', 'human_handoff_requests',
    ]) {
      if (!this.columns.has(table)) {
        this.columns.set(table, new Set(['id', 'organization_id', 'inbound_call_id']));
      }
      this.setType(table, 'inbound_call_id', 'integer');
      if (nonNullTables.includes(table)) {
        this.nonNullValues.add(`${table}.inbound_call_id`);
      }
    }
  }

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
        for (const m of create[2].matchAll(/^\s+"([a-z0-9_]+)"\s+([a-z]+)/gm)) {
          this.setType(create[1], m[1], m[2] === 'serial' ? 'integer' : m[2]);
        }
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
      for (const m of sql.matchAll(/ADD COLUMN IF NOT EXISTS "([a-z0-9_]+)"\s+([a-z]+)/g)) {
        if (!have.has(m[1])) {
          this.setType(alterAdd[1], m[1], m[2] === 'serial' ? 'integer' : m[2]);
        }
        have.add(m[1]);
      }
      this.executed.push(sql);
      return { rows: [] };
    }
    // Phase 1.5 UUID alignment: mirror the guarded DO semantics —
    // integer inbound_call_id converts only when empty/all-NULL,
    // non-null values warn by name and stay; integer inbound_calls.id
    // converts only with no ids present; uuid id is never touched.
    if (sql.includes('MCA_UUID_ALIGNMENT')) {
      for (const table of [
        'voicemail_messages', 'call_followup_tasks', 'agent_call_syncs',
        'call_disposition_records', 'human_handoff_requests',
      ]) {
        const type = this.typeOf(table, 'inbound_call_id');
        if (type === 'uuid') continue;
        if (['integer', 'bigint', 'smallint'].includes(type || '')) {
          if (this.nonNullValues.has(`${table}.inbound_call_id`)) {
            this.notices.push(
              `MCA_MIGRATION_WARNING: ${table}.inbound_call_id left as ${type}: ` +
              'non-null integer values exist and will not be destroyed; ' +
              'reconcile manually, then re-run'
            );
          } else {
            this.setType(table, 'inbound_call_id', 'uuid');
            this.foreignKeys.delete(`${table}.inbound_call_id`);
          }
        } else {
          this.notices.push(
            `MCA_MIGRATION_WARNING: ${table}.inbound_call_id left unchanged: ` +
            `unexpected type ${type} (expected uuid)`
          );
        }
      }
      const inboundType = this.typeOf('inbound_calls', 'id');
      if (['integer', 'bigint', 'smallint'].includes(inboundType || '')) {
        if (this.nonNullValues.has('inbound_calls.id')) {
          this.notices.push(
            `MCA_MIGRATION_WARNING: inbound_calls.id left as ${inboundType}: ` +
            'rows with ids exist and will not be converted or rewritten; ' +
            'reconcile manually, then re-run'
          );
        } else {
          this.setType('inbound_calls', 'id', 'uuid');
        }
      } else if (inboundType !== 'uuid') {
        this.notices.push(
          'MCA_MIGRATION_WARNING: inbound_calls.id left unchanged: ' +
          `unexpected type ${inboundType} (expected uuid)`
        );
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
      const sourceType = this.typeOf(m[1], m[2]);
      const targetType = this.typeOf(m[3], 'id');
      if (sourceType && targetType && sourceType !== targetType) {
        // Exact live-staging failure: integer -> uuid FK cannot be
        // implemented; guarded DO warns and leaves the FK unadded.
        this.notices.push(
          `MCA_MIGRATION_WARNING: foreign key ${m[1]}.${m[2]} -> ${m[3]}.id ` +
          `not added: foreign key constraint "${m[1]}_${m[2]}_fk" cannot be implemented`
        );
      } else if (!this.warnOnForeignKey || this.warnOnForeignKey !== `${m[1]}.${m[2]}`) {
        this.foreignKeys.add(`${m[1]}.${m[2]}`);
      }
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
  assert.equal(result.statementsExecuted, 292);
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
  assert.equal(rerun.statementsExecuted, 292);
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

const INBOUND_REF_TABLES = [
  'voicemail_messages', 'call_followup_tasks', 'agent_call_syncs',
  'call_disposition_records', 'human_handoff_requests',
];

test('0013 UUID shape: fresh inbound_calls.id uuid PK + uuid inbound_call_id columns', () => {
  const sql = migration.sql;
  assert.match(
    sql,
    /CREATE TABLE IF NOT EXISTS "inbound_calls" \(\s+"id" uuid PRIMARY KEY DEFAULT gen_random_uuid\(\)/
  );
  assert.match(sql, /CREATE EXTENSION IF NOT EXISTS pgcrypto/);
  assert.equal((sql.match(/"inbound_call_id" uuid/g) || []).length, 10,
    '5 creates + 5 add-column alters are uuid');
  assert.equal(sql.includes('"inbound_call_id" integer'), false);
  // Conversion is guarded: non-null check before any type change,
  // USING NULL (never a value-rewriting cast), warnings by name, and
  // no statement drops/rewrites inbound_calls data.
  const conversion = splitSqlStatements(sql)
    .find((s) => s.includes('MCA_UUID_ALIGNMENT'))!;
  assert.ok(conversion, 'UUID alignment DO present');
  assert.match(conversion, /EXISTS \(SELECT 1 FROM %I WHERE "inbound_call_id" IS NOT NULL\)/);
  assert.match(conversion, /TYPE uuid USING NULL::uuid/);
  assert.match(conversion, /non-null integer values exist and will not be destroyed/);
  assert.match(conversion, /rows with ids exist and will not be converted or rewritten/);
  assert.equal(/UPDATE "inbound_calls" SET "id"/.test(sql), false);
  assert.equal(/DROP TABLE/.test(sql), false);
  // Alignment runs after every phase-1 column add, before FK phase.
  const statements = splitSqlStatements(sql);
  const alignIndex = statements.findIndex((s) => s.includes('MCA_UUID_ALIGNMENT'));
  const lastAddColumn = statements.reduce(
    (acc, s, i) => (s.includes('ADD COLUMN IF NOT EXISTS') ? i : acc), -1
  );
  const firstFk = statements.findIndex((s) => s.includes('ADD CONSTRAINT'));
  assert.ok(lastAddColumn < alignIndex && alignIndex < firstFk);
});

test('legacy uuid inbound_calls + empty integer inbound_call_id columns convert; 0 warnings; re-run idempotent', async () => {
  // Exact already-applied staging state: legacy uuid PK, five integer
  // referencing columns, no values in them.
  const executor = new LegacyExecutor();
  executor.seedIntegerInboundRefs();
  const result = await runMigration(executor, migration);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.statementsExecuted, 292);
  assert.equal(result.warningCount, 0, result.warnings.join(' | '));
  assert.equal(executor.typeOf('inbound_calls', 'id'), 'uuid');
  for (const table of INBOUND_REF_TABLES) {
    assert.equal(executor.typeOf(table, 'inbound_call_id'), 'uuid', table);
    assert.ok(executor.foreignKeys.has(`${table}.inbound_call_id`), `${table} FK added`);
  }
  const rerun = await runMigration(executor, migration);
  assert.equal(rerun.success, true);
  assert.equal(rerun.warningCount, 0, rerun.warnings.join(' | '));
});

test('non-null integer inbound_call_id warns by name, data untouched, others convert', async () => {
  const executor = new LegacyExecutor();
  executor.seedIntegerInboundRefs(['voicemail_messages']);
  const result = await runMigration(executor, migration);
  assert.equal(result.success, true);
  assert.equal(executor.typeOf('voicemail_messages', 'inbound_call_id'), 'integer');
  assert.ok(executor.nonNullValues.has('voicemail_messages.inbound_call_id'));
  assert.equal(executor.foreignKeys.has('voicemail_messages.inbound_call_id'), false);
  for (const table of INBOUND_REF_TABLES.slice(1)) {
    assert.equal(executor.typeOf(table, 'inbound_call_id'), 'uuid', table);
    assert.ok(executor.foreignKeys.has(`${table}.inbound_call_id`), table);
  }
  // Conversion warning + phase-3 FK warning, both naming the column.
  assert.equal(result.warningCount, 2, result.warnings.join(' | '));
  assert.match(result.warnings[0], /voicemail_messages\.inbound_call_id left as integer/);
  assert.match(result.warnings[1], /foreign key voicemail_messages\.inbound_call_id/);
  // Re-run: same two warnings, no further change (idempotent).
  const rerun = await runMigration(executor, migration);
  assert.equal(rerun.warningCount, 2, rerun.warnings.join(' | '));
  assert.equal(executor.typeOf('voicemail_messages', 'inbound_call_id'), 'integer');
});

test('fresh install: uuid everywhere, 0 warnings', async () => {
  const executor = new LegacyExecutor();
  executor.columns.clear();
  executor.columnTypes.clear();
  const result = await runMigration(executor, migration);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.warningCount, 0, result.warnings.join(' | '));
  assert.equal(executor.typeOf('inbound_calls', 'id'), 'uuid');
  for (const table of INBOUND_REF_TABLES) {
    assert.equal(executor.typeOf(table, 'inbound_call_id'), 'uuid', table);
    assert.ok(executor.foreignKeys.has(`${table}.inbound_call_id`), table);
  }
});

test('integer inbound_calls.id: empty converts to uuid; rows present warn and stay', async () => {
  const empty = new LegacyExecutor();
  empty.columnTypes.get('inbound_calls')!.set('id', 'integer');
  empty.seedIntegerInboundRefs();
  const emptyResult = await runMigration(empty, migration);
  assert.equal(emptyResult.success, true);
  assert.equal(emptyResult.warningCount, 0, emptyResult.warnings.join(' | '));
  assert.equal(empty.typeOf('inbound_calls', 'id'), 'uuid');

  const withRows = new LegacyExecutor();
  withRows.columnTypes.get('inbound_calls')!.set('id', 'integer');
  withRows.nonNullValues.add('inbound_calls.id');
  withRows.seedIntegerInboundRefs();
  const rowsResult = await runMigration(withRows, migration);
  assert.equal(rowsResult.success, true);
  assert.equal(withRows.typeOf('inbound_calls', 'id'), 'integer',
    'real integer ids are never converted/rewritten');
  assert.match(rowsResult.warnings[0], /inbound_calls\.id left as integer/);
  // Referencing columns still align to uuid; their FKs then warn.
  for (const table of INBOUND_REF_TABLES) {
    assert.equal(withRows.typeOf(table, 'inbound_call_id'), 'uuid', table);
  }
  assert.equal(rowsResult.warningCount, 6, rowsResult.warnings.join(' | '));
});

test('app round-trip: inbound call UUID string id + referencing rows keep it verbatim', async () => {
  __resetMemoryCallingForTest();
  const call = await insertInboundCall({
    id: null, organizationId: 1, callControlId: 'cc-uuid-1',
    callSessionId: null, callLegId: null,
    fromNumber: '+15035550101', toNumber: '+15035550201',
    leadId: null, agentId: null, status: 'ringing',
    routingDecision: 'sophia', routingReason: 'agent online',
    ivrChoice: null, disposition: null, summary: null,
    transcriptStatus: 'none', durationSeconds: null,
    sophiaConfigVersion: null,
    startedAt: new Date(), answeredAt: null, endedAt: null,
    sourceEventId: null, createdAt: null, updatedAt: null,
  });
  assert.ok(call);
  assert.equal(typeof call!.id, 'string');
  assert.ok(isUuidString(call!.id), `generated id is a UUID: ${call!.id}`);
  const fetched = await getInboundCall(1, call!.id!);
  assert.equal(fetched?.id, call!.id);
  const updated = await updateInboundCall(1, call!.id!, { status: 'ended' });
  assert.equal(updated?.id, call!.id);
  assert.equal(updated?.status, 'ended');
  assert.equal(isUuidString('123'), false);
  assert.equal(isUuidString(123), false);

  const inboundCallId = call!.id!;
  await insertVoicemailMessage({
    id: null, organizationId: 1, inboundCallId, leadId: null,
    fromNumber: '+15035550101', toNumber: '+15035550201',
    telnyxRecordingId: 'rec-uuid', callControlId: 'cc-uuid-1',
    durationSeconds: 10, status: 'new', transcriptStatus: 'none',
    transcriptText: null, transcriptProvider: null, taskId: null,
    notificationId: null, receivedAt: new Date(), listenedAt: null,
    listenedByUserId: null, createdAt: null, updatedAt: null,
  });
  await insertCallFollowupTask({
    id: null, organizationId: 1, leadId: null, inboundCallId,
    voicemailId: null, title: 'Call back', description: null,
    status: 'open', priority: 'high', dueAt: null, assignedUserId: null,
    completedAt: null, completedByUserId: null,
    createdAt: null, updatedAt: null,
  });
  await insertAgentCallSync({
    id: null, organizationId: 1, agentId: null, leadId: null,
    inboundCallId, idempotencyKey: 'sync-uuid-1', externalCallId: 'cc-uuid-1',
    outcome: 'completed', disposition: null, summary: null,
    transcript: null, durationSeconds: 10, recordingTelnyxId: null,
    recordingCallControlId: null, payloadHash: null,
    sophiaConfigVersionId: null, sophiaConfigVersion: null,
    latencyMs: null, bargeInCount: null,
    createdAt: null, updatedAt: null,
  });
  await insertCallDispositionRecord({
    id: null, organizationId: 1, leadId: null, inboundCallId,
    dialerItemId: null, disposition: 'completed', note: null,
    recordedByUserId: null, recordedByLabel: 'test',
    createdAt: null, updatedAt: null,
  });
  await insertHumanHandoffRequest({
    id: null, organizationId: 1, leadId: null, inboundCallId,
    dialerItemId: null, conversationKey: null, reason: 'test',
    priority: 'normal', status: 'queued', requestedByLabel: 'test',
    assignedUserId: null, acceptedByUserId: null, acceptedAt: null,
    outcome: null, completedAt: null, createdAt: null, updatedAt: null,
  });
  assert.equal((await listVoicemailMessages(1))[0].inboundCallId, inboundCallId);
  assert.equal((await listCallFollowupTasks(1))[0].inboundCallId, inboundCallId);
  assert.equal((await listAgentCallSyncs(1))[0].inboundCallId, inboundCallId);
  assert.equal((await listCallDispositionRecords(1))[0].inboundCallId, inboundCallId);
  assert.equal((await listHumanHandoffRequests(1))[0].inboundCallId, inboundCallId);
});

/**
 * Migration 0012 registered after the fact (2026-12-20 production
 * finding): 0013 applied 292/292 in production but 3 FK warnings
 * named lead_segments/campaigns missing — Sprint 4's 0012 had never
 * fully applied there. 0012 is now phased/guarded like 0013 and
 * runnable from the same admin page: apply 0012, then re-run 0013.
 */
const migration0012 = getRegisteredMigration('0012')!;

test('0012 registry: 21 tables, bundled SQL identical to drizzle file, listed before 0013', () => {
  assert.equal(migration0012.tables.length, 21);
  assert.ok(migration0012.tables.includes('lead_segments'));
  assert.ok(migration0012.tables.includes('campaigns'));
  assert.deepEqual(extractCreatedTables(migration0012.sql), [...migration0012.tables]);
  const drizzleSql = fs.readFileSync(
    path.join(process.cwd(), 'drizzle', migration0012.sourceFile),
    'utf8'
  );
  assert.equal(migration0012.sql, drizzleSql, 'bundled SQL must match drizzle file byte-for-byte');
  assert.equal(
    crypto.createHash('sha256').update(drizzleSql, 'utf8').digest('hex'),
    migration0012.sha256
  );
  // Phased shape: 21 creates + 21 add-column alters + 21 backfill/PK
  // DO + 21 FK DO + 16 unique-index DO + 19 plain indexes + 21 RLS
  // DO = 140 statements, 69 guarded FKs.
  assert.equal(splitSqlStatements(migration0012.sql).length, 140);
  assert.equal((migration0012.sql.match(/ADD CONSTRAINT/g) || []).length, 69);
  assert.equal(migrationConfirmText('0012'), 'APPLY 0012');
});

test('0012 phased shape: all columns added before any index/FK/RLS reference', () => {
  const statements = splitSqlStatements(migration0012.sql);
  const lastAddColumn = statements.reduce(
    (acc, s, i) => (s.includes('ADD COLUMN IF NOT EXISTS') ? i : acc), -1
  );
  const firstIndex = statements.findIndex((s) => /CREATE (UNIQUE )?INDEX/.test(s));
  const firstFk = statements.findIndex((s) => s.includes('ADD CONSTRAINT'));
  const firstRls = statements.findIndex((s) => s.includes('ROW LEVEL SECURITY'));
  assert.ok(lastAddColumn > 0 && lastAddColumn < firstIndex, 'columns before indexes');
  assert.ok(lastAddColumn < firstFk, 'columns before foreign keys');
  assert.ok(lastAddColumn < firstRls, 'columns before RLS');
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
    assert.equal(/ADD COLUMN IF NOT EXISTS "[a-z0-9_]+" [a-z ]+NOT NULL/.test(alter), false);
  }
  for (const s of statements) {
    if (s.includes('CREATE UNIQUE INDEX')) {
      assert.ok(s.includes('DO $mca$') && s.includes('MCA_MIGRATION_WARNING'), s.slice(0, 80));
    }
  }
  // Recording metadata-only rule preserved: no audio/blob/URL column.
  assert.equal(/"(audio|blob|download_url|recording_url)"/.test(migration0012.sql), false);
  assert.equal(/DROP TABLE|DELETE FROM|TRUNCATE/.test(migration0012.sql), false);
});

test('0012 run against production-like state (lead_segments/campaigns missing, partial tables) completes; re-run idempotent', async () => {
  const executor = new LegacyExecutor();
  executor.columns.clear();
  executor.columnTypes.clear();
  // Partial/legacy survivors only; lead_segments + campaigns absent
  // entirely (the exact production 0013-warning state).
  executor.columns.set('custom_field_definitions', new Set(['id', 'organization_id', 'key']));
  executor.columns.set('pipelines', new Set(['id', 'organization_id']));
  executor.columns.set('call_recordings', new Set(['id', 'organization_id', 'lead_id']));
  const result = await runMigration(executor, migration0012);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.statementsExecuted, 140);
  assert.equal(result.warningCount, 0, result.warnings.join(' | '));
  for (const table of migration0012.tables) {
    assert.ok(executor.columns.has(table), `${table} present`);
  }
  assert.ok(executor.columns.get('lead_segments')!.has('rules'));
  assert.ok(executor.columns.get('campaigns')!.has('segment_id'));
  assert.ok(executor.columns.get('custom_field_definitions')!.has('field_type'));
  const rerun = await runMigration(executor, migration0012);
  assert.equal(rerun.success, true);
  assert.equal(rerun.statementsExecuted, 140);
  assert.equal(rerun.warningCount, 0, rerun.warnings.join(' | '));
});

test('0012 guarded-step warnings surface (legacy duplicates + orphan FK), run still succeeds', async () => {
  const executor = new LegacyExecutor();
  executor.columns.clear();
  executor.columnTypes.clear();
  executor.warnOnUniqueIndex = 'pipelines_org_default_uniq';
  executor.warnOnForeignKey = 'campaigns.segment_id';
  const result = await runMigration(executor, migration0012);
  assert.equal(result.success, true);
  assert.equal(result.warningCount, 2, result.warnings.join(' | '));
  assert.match(result.warnings[0], /foreign key campaigns\.segment_id -> lead_segments\.id/);
  assert.match(result.warnings[1], /unique index pipelines_org_default_uniq/);
});

test('0012 via API: status 21 tables, wrong confirm denied, APPLY 0012 completes + audited', async () => {
  const executor = new MockExecutor();
  executor.leadsTotal = 5198;
  executor.leadsInOrg = 5198;
  const audit = new InMemoryAuditStore();
  await withMigrationServer(executor, audit, async (base, headers) => {
    const statusRes = await fetch(`${base}/api/admin/migrations/status?migration=0012`, {
      headers,
    });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.status.expectedTables, 21);
    assert.equal(statusBody.status.presentCount, 0);
    assert.ok(statusBody.status.missingTables.includes('lead_segments'));
    assert.ok(statusBody.status.missingTables.includes('campaigns'));
    assert.equal(statusBody.status.leadsTotal, 5198);
    assert.equal(statusBody.confirmText, 'APPLY 0012');
    assert.deepEqual(
      statusBody.available.map((m: any) => m.id),
      ['0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020'],
      'all migrations listed in apply order'
    );

    const post = (payload: unknown) =>
      fetch(`${base}/api/admin/migrations/run`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    const wrong = await post({ migration: '0012', confirm: 'APPLY 0013' });
    assert.equal(wrong.status, 400);
    assert.equal((await wrong.json()).code, 'MIGRATION_CONFIRM_MISMATCH');
    assert.equal(executor.executed.length, 0);

    const run = await post({ migration: '0012', confirm: 'APPLY 0012' });
    assert.equal(run.status, 200);
    const runBody = await run.json();
    assert.equal(runBody.success, true);
    assert.equal(runBody.result.statementsExecuted, 140);
    assert.equal(runBody.status.presentCount, 21);
    assert.equal(runBody.status.complete, true);
    assert.equal(runBody.status.leadsTotal, 5198);
    assert.equal(JSON.stringify(runBody).includes('CREATE TABLE'), false);

    const rerun = await post({ migration: '0012', confirm: 'APPLY 0012' });
    assert.equal(rerun.status, 200);
    assert.equal((await rerun.json()).status.presentCount, 21);
  });
  const { entries } = await audit.list(1, { action: 'migration.run' });
  assert.ok(entries.some((e) => e.resourceId === '0012' && e.outcome === 'success'));
  assert.ok(entries.some((e) => e.resourceId === '0012' && e.outcome === 'denied'));
});

/**
 * Migration 0014 (Sprint 6 batch D): API/portal tables for
 * MCA-044/051 (batch A), MCA-049/050 (batch B), MCA-052/054
 * (batch C). Hardened phased shape from the start like 0012/0013,
 * registered in the runner after 0013, confirm "APPLY 0014".
 */
const migration0014 = getRegisteredMigration('0014')!;

const TABLES_0014 = [
  'ai_cost_entries', 'ai_budgets', 'ai_budget_alerts',
  'ai_model_routing_policies', 'pii_redaction_policies',
  'attribution_report_definitions', 'attribution_report_snapshots',
  'api_keys', 'oauth_clients', 'webhook_subscriptions',
  'webhook_deliveries', 'connector_configs', 'connector_sync_logs',
  'calendar_events', 'portal_clients', 'portal_invites',
  'portal_grants', 'portal_sessions', 'portal_approval_items',
  'portal_feedback', 'portal_settings', 'support_tickets',
  'support_ticket_messages',
];

test('0014 registry: 23 tables, bundled SQL identical to drizzle file, listed after 0013', () => {
  assert.deepEqual([...migration0014.tables], TABLES_0014);
  assert.deepEqual(extractCreatedTables(migration0014.sql), TABLES_0014);
  const drizzleSql = fs.readFileSync(
    path.join(process.cwd(), 'drizzle', migration0014.sourceFile),
    'utf8'
  );
  assert.equal(migration0014.sql, drizzleSql, 'bundled SQL must match drizzle file byte-for-byte');
  assert.equal(
    crypto.createHash('sha256').update(drizzleSql, 'utf8').digest('hex'),
    migration0014.sha256
  );
  // Phased shape: 23 creates + 23 add-column alters + 23 backfill/PK
  // DO + 23 FK DO + 7 unique-index DO + 26 plain indexes + 23 RLS
  // DO = 148 statements, 53 guarded FKs.
  assert.equal(splitSqlStatements(migration0014.sql).length, 148);
  assert.equal((migration0014.sql.match(/ADD CONSTRAINT/g) || []).length, 53);
  assert.equal(migrationConfirmText('0014'), 'APPLY 0014');
  assert.deepEqual(
    listRegisteredMigrations().map((m) => m.id),
    ['0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020'],
    'recommended apply order'
  );
});

test('0014 columns match the three Sprint 6 repositories exactly', () => {
  const snake = (f: string) =>
    f.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const repoTables: Record<string, string[]> = {};
  for (const file of [
    'src/db/costAttributionRepository.ts',
    'src/db/publicApiRepository.ts',
    'src/db/portalSupportRepository.ts',
  ]) {
    const src = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
    for (const m of src.matchAll(/spec\('([a-z_]+)',\s*\[([\s\S]*?)\]/g)) {
      const fields = [...m[2].matchAll(/'([A-Za-z]+)'/g)].map((x) => snake(x[1]));
      repoTables[m[1]] = ['id', 'organization_id', ...fields, 'created_at', 'updated_at'];
    }
  }
  assert.equal(Object.keys(repoTables).length, 23);
  for (const m of migration0014.sql.matchAll(
    /CREATE TABLE IF NOT EXISTS "([a-z_]+)" \(([\s\S]*?)\n\);/g
  )) {
    const cols = [...m[2].matchAll(/^\s+"([a-z_]+)"/gm)].map((x) => x[1]);
    assert.deepEqual(cols, repoTables[m[1]], `${m[1]} columns vs repository spec`);
    // No inline FKs in phase 1; timestamps are plain timestamp like
    // 0012/0013 (notes corrected from timestamptz in batch D).
    assert.equal(m[2].includes('REFERENCES'), false, `${m[1]} inline FK`);
    assert.equal(m[2].includes('timestamptz'), false, `${m[1]} timestamptz drift`);
  }
});

test('0014 phased shape: columns before indexes/FKs/RLS, unique = ON CONFLICT targets, service RLS', () => {
  const statements = splitSqlStatements(migration0014.sql);
  const lastAddColumn = statements.reduce(
    (acc, s, i) => (s.includes('ADD COLUMN IF NOT EXISTS') ? i : acc), -1
  );
  const firstIndex = statements.findIndex((s) => /CREATE (UNIQUE )?INDEX/.test(s));
  const firstFk = statements.findIndex((s) => s.includes('ADD CONSTRAINT'));
  const firstRls = statements.findIndex((s) => s.includes('ROW LEVEL SECURITY'));
  assert.ok(lastAddColumn > 0 && lastAddColumn < firstIndex, 'columns before indexes');
  assert.ok(lastAddColumn < firstFk, 'columns before foreign keys');
  assert.ok(lastAddColumn < firstRls, 'columns before RLS');
  for (let i = 0; i < statements.length; i += 1) {
    const create = /CREATE TABLE IF NOT EXISTS "([a-z0-9_]+)" \(([\s\S]*?)\n\);/.exec(statements[i]);
    if (!create) continue;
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
  for (const s of statements) {
    if (s.includes('CREATE UNIQUE INDEX')) {
      assert.ok(s.includes('DO $mca$') && s.includes('MCA_MIGRATION_WARNING'), s.slice(0, 80));
    }
  }
  // Exactly the repositories' ON CONFLICT targets are unique.
  const uniqueTargets = [
    ...migration0014.sql.matchAll(
      /CREATE UNIQUE INDEX IF NOT EXISTS "[a-z0-9_]+"\s+ON "([a-z0-9_]+)" \(([^)]+)\)/g
    ),
  ].map((m) => `${m[1]}(${m[2].replace(/"/g, '').replace(/\s/g, '')})`).sort();
  assert.deepEqual(uniqueTargets, [
    'ai_budget_alerts(organization_id,budget_id,period_key,threshold_percent)',
    'ai_cost_entries(organization_id,usage_record_id)',
    'ai_model_routing_policies(organization_id,task_type)',
    'calendar_events(organization_id,source_type,source_id)',
    'oauth_clients(client_id)',
    'pii_redaction_policies(organization_id)',
    'webhook_deliveries(organization_id,idempotency_key)',
  ]);
  // Pre-org auth lookup indexes exist.
  for (const idx of [
    'api_keys_key_prefix_idx', 'oauth_clients_client_id_uniq',
    'portal_invites_token_hash_idx', 'portal_sessions_token_hash_idx',
  ]) {
    assert.ok(migration0014.sql.includes(`"${idx}"`), `${idx} present`);
  }
  // FORCE RLS + tenant_isolation with 'service' allowance on all 23
  // (service context is what the pre-org auth lookups run in).
  assert.equal(
    (migration0014.sql.match(/FORCE ROW LEVEL SECURITY/g) || []).length, 23);
  assert.equal(
    (migration0014.sql.match(/CREATE POLICY "tenant_isolation"/g) || []).length, 23);
  assert.equal(
    (migration0014.sql.match(/current_setting\(''app\.current_organization_id'', true\) = ''service''/g) || []).length,
    46, 'USING + WITH CHECK service allowance per table');
  // Additive only; secrets stored hashed/encrypted, never plain.
  assert.equal(/DROP TABLE|DELETE FROM|TRUNCATE/.test(migration0014.sql), false);
  for (const col of ['key_hash', 'client_secret_hash', 'token_hash', 'secret_encrypted']) {
    assert.ok(migration0014.sql.includes(`"${col}"`), `${col} present`);
  }
  assert.equal(/"(api_key|client_secret|portal_token|signing_secret)"/.test(migration0014.sql), false);
});

test('0014 run against legacy partial tables completes; re-run idempotent', async () => {
  const executor = new LegacyExecutor();
  executor.columns.clear();
  executor.columnTypes.clear();
  // Truncated-first-run partials: tables exist, most columns missing.
  executor.columns.set('api_keys', new Set(['id', 'organization_id', 'name']));
  executor.columns.set('portal_sessions', new Set(['id']));
  executor.columns.set('webhook_deliveries', new Set(['id', 'organization_id']));
  executor.columns.set('ai_cost_entries', new Set(['id', 'organization_id', 'period_key']));
  const result = await runMigration(executor, migration0014);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.statementsExecuted, 148);
  assert.equal(result.warningCount, 0, result.warnings.join(' | '));
  for (const table of TABLES_0014) {
    assert.ok(executor.columns.has(table), `${table} present`);
  }
  // Partial tables gained every column their phase-1 alter lists.
  for (const s of splitSqlStatements(migration0014.sql)) {
    const alter = /^ALTER TABLE "([a-z0-9_]+)"/.exec(s);
    if (!alter || !s.includes('ADD COLUMN IF NOT EXISTS')) continue;
    for (const m of s.matchAll(/ADD COLUMN IF NOT EXISTS "([a-z0-9_]+)"/g)) {
      assert.ok(executor.columns.get(alter[1])!.has(m[1]), `${alter[1]}.${m[1]}`);
    }
  }
  assert.ok(executor.columns.get('api_keys')!.has('key_hash'));
  assert.ok(executor.columns.get('portal_sessions')!.has('token_hash'));
  const rerun = await runMigration(executor, migration0014);
  assert.equal(rerun.success, true);
  assert.equal(rerun.statementsExecuted, 148);
  assert.equal(rerun.warningCount, 0, rerun.warnings.join(' | '));
});

test('0014 guarded-step warnings surface (legacy duplicates + orphan FK), run still succeeds', async () => {
  const executor = new LegacyExecutor();
  executor.columns.clear();
  executor.columnTypes.clear();
  executor.warnOnUniqueIndex = 'oauth_clients_client_id_uniq';
  executor.warnOnForeignKey = 'portal_grants.portal_client_id';
  const result = await runMigration(executor, migration0014);
  assert.equal(result.success, true);
  assert.equal(result.warningCount, 2, result.warnings.join(' | '));
  assert.match(result.warnings[0], /foreign key portal_grants\.portal_client_id -> portal_clients\.id/);
  assert.match(result.warnings[1], /unique index oauth_clients_client_id_uniq/);
});

test('0014 status via runner: present/missing tables + leads counts', async () => {
  const executor = new MockExecutor();
  executor.present = new Set(['api_keys', 'portal_clients']);
  executor.leadsTotal = 2;
  executor.leadsInOrg = 2;
  const status = await getMigrationStatus(executor, migration0014, 1);
  assert.equal(status.expectedTables, 23);
  assert.equal(status.presentCount, 2);
  assert.equal(status.missingTables.length, 21);
  assert.ok(status.missingTables.includes('support_tickets'));
  assert.equal(status.complete, false);
  assert.equal(status.leadsTotal, 2);
});

test('0014 via API: status 23 tables, wrong confirm denied, APPLY 0014 completes + audited', async () => {
  const executor = new MockExecutor();
  executor.leadsTotal = 5198;
  executor.leadsInOrg = 5198;
  const audit = new InMemoryAuditStore();
  await withMigrationServer(executor, audit, async (base, headers) => {
    const statusRes = await fetch(`${base}/api/admin/migrations/status?migration=0014`, {
      headers,
    });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.status.expectedTables, 23);
    assert.equal(statusBody.status.presentCount, 0);
    assert.ok(statusBody.status.missingTables.includes('api_keys'));
    assert.ok(statusBody.status.missingTables.includes('portal_sessions'));
    assert.equal(statusBody.status.leadsTotal, 5198);
    assert.equal(statusBody.confirmText, 'APPLY 0014');
    assert.deepEqual(
      statusBody.available.map((m: any) => m.id),
      ['0012', '0013', '0014', '0015', '0016', '0017', '0018', '0019', '0020'],
      'all migrations listed in apply order'
    );

    const post = (payload: unknown) =>
      fetch(`${base}/api/admin/migrations/run`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    const wrong = await post({ migration: '0014', confirm: 'APPLY 0013' });
    assert.equal(wrong.status, 400);
    assert.equal((await wrong.json()).code, 'MIGRATION_CONFIRM_MISMATCH');
    assert.equal(executor.executed.length, 0);

    const run = await post({ migration: '0014', confirm: 'APPLY 0014' });
    assert.equal(run.status, 200);
    const runBody = await run.json();
    assert.equal(runBody.success, true);
    assert.equal(runBody.result.statementsExecuted, 148);
    assert.equal(runBody.result.warningCount, 0);
    assert.equal(runBody.status.presentCount, 23);
    assert.equal(runBody.status.complete, true);
    assert.equal(runBody.status.leadsTotal, 5198);
    assert.equal(JSON.stringify(runBody).includes('CREATE TABLE'), false);

    const rerun = await post({ migration: '0014', confirm: 'APPLY 0014' });
    assert.equal(rerun.status, 200);
    assert.equal((await rerun.json()).status.presentCount, 23);
  });
  const { entries } = await audit.list(1, { action: 'migration.run' });
  assert.ok(entries.some((e) => e.resourceId === '0014' && e.outcome === 'success'));
  assert.ok(entries.some((e) => e.resourceId === '0014' && e.outcome === 'denied'));
});

test('0014 service-context auth lookups + dead legacy portal removed (batch D)', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
  // Pre-org lookups run in service RLS context; without this the
  // FORCE-RLS policy would return zero rows once 0014 is applied.
  const publicApi = read('src/server/publicApiService.ts');
  assert.match(publicApi, /runWithServiceContext\(\(\) => authenticateApiCredentialInner/);
  assert.match(publicApi, /runWithServiceContext\(\(\) => oauthTokenExchangeInner/);
  const portal = read('src/server/portalService.ts');
  assert.match(portal, /runWithServiceContext\(\(\) => acceptPortalInviteInner/);
  assert.match(portal, /runWithServiceContext\(\(\) => authenticatePortalSessionInner/);
  // Portal handler queries run in the resolved org context.
  assert.match(
    read('src/routes/portalSupportRoutes.ts'),
    /runWithOrganizationContext\(req\.portal\.organizationId/
  );
  // Legacy localStorage portal files deleted, keys gone from src.
  for (const rel of [
    'src/components/client-portal/ClientPortalAgencyHub.tsx',
    'src/components/client-portal/ClientLoginView.tsx',
    'src/services/clientPortalService.ts',
    'src/types/clientPortal.ts',
  ]) {
    assert.equal(fs.existsSync(path.join(process.cwd(), rel)), false, `${rel} deleted`);
  }
  assert.equal(read('src/types.ts').includes("from './types/clientPortal'"), false);
});
