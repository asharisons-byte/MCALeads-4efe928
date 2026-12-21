import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  formatSmsPersistErrorForLog,
  insertSmsRowWithConflictFallback,
  isSmsConflictSpecError,
} from '../src/server/smsPersist.js';

function drizzleWrapped(code: string, pgMessage: string, extra: any = {}) {
  const cause: any = new Error(pgMessage);
  cause.code = code;
  Object.assign(cause, extra);
  const err: any = new Error(
    'Failed query: INSERT INTO sms_messages (phone, message) VALUES ($1, $2) ' +
      'ON CONFLICT (external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING\n' +
      'params: +15551234567,SECRET BODY'
  );
  err.cause = cause;
  return err;
}

test('wrapped 42P10 in error.cause triggers plain-insert fallback', async () => {
  const calls: boolean[] = [];
  const row = await insertSmsRowWithConflictFallback(async (withConflict: boolean) => {
    calls.push(withConflict);
    if (withConflict) {
      throw drizzleWrapped(
        '42P10',
        'no unique or exclusion constraint matching the ON CONFLICT specification'
      );
    }
    return { id: 101 };
  });
  assert.deepEqual(calls, [true, false]);
  assert.equal(row.id, 101);
});

test('deeply wrapped undefined-column/index inference errors trigger fallback', async () => {
  for (const [code, message] of [
    ['42703', 'column "external_message_id" does not exist'],
    ['42704', 'index "sms_messages_external_msg_id_uniq" does not exist'],
  ] as const) {
    const inner: any = new Error(message);
    inner.code = code;
    const middle: any = new Error('query failed');
    middle.cause = inner;
    const outer: any = new Error('Failed query: INSERT INTO sms_messages ...');
    outer.cause = middle;
    assert.equal(isSmsConflictSpecError(outer), true, code);
    const calls: boolean[] = [];
    const row = await insertSmsRowWithConflictFallback(async (withConflict: boolean) => {
      calls.push(withConflict);
      if (withConflict) throw outer;
      return { id: 102 };
    });
    assert.deepEqual(calls, [true, false]);
    assert.equal(row.id, 102);
  }
});

test('plain insert duplicate (wrapped 23505) fetches existing row as persisted', async () => {
  const calls: string[] = [];
  const row = await insertSmsRowWithConflictFallback(
    async (withConflict: boolean) => {
      calls.push(withConflict ? 'conflict' : 'plain');
      if (withConflict) {
        throw drizzleWrapped('42P10', 'no unique or exclusion constraint matching the ON CONFLICT specification');
      }
      throw drizzleWrapped('23505', 'duplicate key value violates unique constraint "sms_messages_external_msg_id_uniq"', {
        constraint: 'sms_messages_external_msg_id_uniq',
      });
    },
    {
      fetchExisting: async () => {
        calls.push('fetch');
        return { inserted: false, row: { id: 103 } };
      },
    }
  );
  assert.deepEqual(calls, ['conflict', 'plain', 'fetch']);
  assert.equal(row.row.id, 103);
  assert.equal(row.inserted, false);
});

test('DO NOTHING returning no row fetches existing before retrying', async () => {
  let inserts = 0;
  const row = await insertSmsRowWithConflictFallback(
    async () => {
      inserts += 1;
      return null;
    },
    { fetchExisting: async () => ({ id: 104 }) }
  );
  assert.equal(inserts, 1);
  assert.equal(row.id, 104);
});

test('persist error log format includes pg code/constraint/detail without params/body/phone', () => {
  const err = drizzleWrapped('42P10', 'no unique or exclusion constraint matching the ON CONFLICT specification', {
    constraint: 'sms_messages_external_msg_id_uniq',
    detail: 'Key (phone)=(+15551234567) already exists.',
    table: 'sms_messages',
    column: 'external_message_id',
  });
  const formatted = formatSmsPersistErrorForLog(err);
  assert.match(formatted, /code=42P10/);
  assert.match(formatted, /constraint=sms_messages_external_msg_id_uniq/);
  assert.match(formatted, /detail=Key \(phone\)=\(\[redacted\]\) already exists\./);
  assert.match(formatted, /table=sms_messages/);
  assert.match(formatted, /column=external_message_id/);
  assert.doesNotMatch(formatted, /SECRET BODY|\+15551234567|params:/);
});

test('outbound addDbLeadSms uses shared conflict fallback with existing-row fetch', () => {
  const repo = fs.readFileSync(new URL('../src/db/repository.ts', import.meta.url), 'utf8');
  const start = repo.indexOf('export async function addDbLeadSms');
  const end = repo.indexOf('export async function addDbLeadTask', start);
  const body = repo.slice(start, end);
  assert.match(body, /insertSmsRowWithConflictFallback\(runInsertTx/);
  assert.match(body, /fetchExisting/);
  assert.doesNotMatch(body, /const isConflictSpecError/);
});

test('server persist-failure log uses sanitized pg error formatter', () => {
  const server = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  assert.match(server, /formatSmsPersistErrorForLog\(persistError\)/);
  assert.doesNotMatch(server, /DB persistence failed:',\s*persistError\.message/);
});

test('migration 0017 backfills outbound + inbound and repairs partial unique index idempotently', () => {
  const sql = fs.readFileSync(
    new URL('../drizzle/0017_sms_persist_backfill.sql', import.meta.url),
    'utf8'
  );
  assert.match(sql, /message\.received/);
  assert.match(sql, /message\.sent/);
  assert.match(sql, /message\.finalized/);
  assert.match(sql, /sms_send_attempts/);
  assert.match(sql, /'SENT'|'UNKNOWN'/);
  assert.match(sql, /NOT EXISTS[\s\S]*sms_messages/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS sms_messages_external_msg_id_uniq/);
  assert.match(sql, /WHERE external_message_id IS NOT NULL/);
  assert.match(sql, /MCA_MIGRATION_WARNING/);
  assert.doesNotMatch(sql, /DELETE FROM|DROP TABLE|TRUNCATE/);
});
