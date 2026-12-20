import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { insertSmsRowWithConflictFallback } from '../src/server/smsPersist.js';

test('inbound insert: 42P10 conflict-spec error retries plain insert', async () => {
  const calls: boolean[] = [];
  const row = await insertSmsRowWithConflictFallback(async (withConflict: boolean) => {
    calls.push(withConflict);
    if (withConflict) {
      const e: any = new Error('no unique or exclusion constraint matching the ON CONFLICT specification');
      e.code = '42P10';
      throw e;
    }
    return { id: 42 };
  });
  assert.deepEqual(calls, [true, false]);
  assert.equal(row.id, 42);
});

test('inbound insert: transient failure retries once then succeeds', async () => {
  let n = 0;
  const row = await insertSmsRowWithConflictFallback(async () => {
    n += 1;
    if (n === 1) throw new Error('connection reset');
    return { id: 7 };
  });
  assert.equal(n, 2);
  assert.equal(row.id, 7);
});

test('inbound insert: persistent failure throws, never fake success', async () => {
  await assert.rejects(
    insertSmsRowWithConflictFallback(async () => { throw new Error('RLS denied'); }),
    /RLS denied/
  );
});

test('inbound insert: no row returned throws', async () => {
  await assert.rejects(
    insertSmsRowWithConflictFallback(async () => null),
    /no row/i
  );
});

test('recordDbInboundSmsFast does not swallow DB insert failure', () => {
  const repo = fs.readFileSync(new URL('../src/db/repository.ts', import.meta.url), 'utf8');
  const start = repo.indexOf('export async function recordDbInboundSmsFast');
  const end = repo.indexOf('export async function recordDbInboundSms(', start);
  const body = repo.slice(start, end);
  assert.match(body, /insertSmsRowWithConflictFallback/);
  assert.doesNotMatch(body, /\[Inbound SMS\] DB insert failed/);
});

test('migration 0016 backfills inbound SMS from stored webhook payloads idempotently', () => {
  const sql = fs.readFileSync(
    new URL('../drizzle/0016_inbound_sms_backfill.sql', import.meta.url), 'utf8'
  );
  assert.match(sql, /webhook_events/);
  assert.match(sql, /message\.received/);
  assert.match(sql, /NOT EXISTS[\s\S]*sms_messages/);
  assert.match(sql, /organization_id/);
});
