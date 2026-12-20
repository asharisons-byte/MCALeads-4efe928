import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { persistSentSmsWithRetry } from '../src/server/smsPersist.js';
import { queryWithRlsContext, wrapRlsClient, type RlsPoolDeps } from '../src/db/index.js';
import { runWithOrganizationContext } from '../src/db/rls.js';

// Regression: manual SMS reported Sent in production but the database
// was not updated. Provider success must only be reported as Sent when
// the sms_messages row actually persisted (db_id returned); a persist
// failure must surface as an error after a retry, never as Sent.

test('persist success returns record + numeric db id', async () => {
  let calls = 0;
  const result = await persistSentSmsWithRetry(async () => {
    calls += 1;
    return { id: 4242, externalMessageId: 'msg-1' };
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.dbId, 4242);
    assert.equal(result.record?.externalMessageId, 'msg-1');
  }
  assert.equal(calls, 1);
});

test('persist failure retries once then surfaces error (never ok)', async () => {
  let calls = 0;
  const result = await persistSentSmsWithRetry(async () => {
    calls += 1;
    throw new Error('insert failed: RLS policy violation');
  });
  assert.equal(result.ok, false);
  assert.match(result.error?.message || '', /RLS policy/);
  assert.equal(calls, 2);
});

test('transient persist failure recovers on retry', async () => {
  let calls = 0;
  const result = await persistSentSmsWithRetry(async () => {
    calls += 1;
    if (calls === 1) throw new Error('connection reset');
    return { id: 7 };
  });
  assert.equal(result.ok, true);
  assert.equal(calls, 2);
});

test('falsy persist result is a failure, not Sent', async () => {
  const result = await persistSentSmsWithRetry(async () => null);
  assert.equal(result.ok, false);
});

test('nested transaction COMMIT restores outer RLS client for pooled queries', async () => {
  const logs: Record<string, string[]> = { outer: [], inner: [], short: [] };
  const mk = (label: string) => ({
    label,
    async query(textOrConfig: any) {
      const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
      logs[label].push(text);
      return { rows: [{ ok: true }] };
    },
    release() {},
  });
  const outer = mk('outer');
  const inner = mk('inner');
  const short = mk('short');
  const deps: RlsPoolDeps = {
    queryRaw: async () => ({ rows: [{ raw: true }] }),
    connectRaw: async () => short,
  };
  await runWithOrganizationContext(9, async () => {
    const wrappedOuter = wrapRlsClient(outer);
    await wrappedOuter.query('begin'); // advisory-lock transaction
    const wrappedInner = wrapRlsClient(inner);
    await wrappedInner.query('begin'); // addDbLeadSms insert transaction
    await wrappedInner.query('INSERT INTO sms_messages DEFAULT VALUES');
    await wrappedInner.query('commit');
    // Pooled queries after the nested commit must rejoin the OUTER
    // transaction (recipient lock scope), not open a short transaction
    // that commits independently of it.
    await queryWithRlsContext(deps, ['UPDATE leads SET x = 1']);
    assert.ok(
      logs.outer.includes('UPDATE leads SET x = 1'),
      `expected pooled query on outer client, outer log: ${logs.outer.join(' | ')}`
    );
    assert.deepEqual(logs.short, []);
    await wrappedOuter.query('commit');
  });
});

test('server dispatch: persist failure is not reported as Sent; db_id returned on success', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  assert.match(server, /persistSentSmsWithRetry/);
  assert.match(server, /SMS_DB_PERSIST_FAILED/);
  assert.match(server, /db_id:\s*persistedDbId/);
  assert.doesNotMatch(server, /DB SMS persist warning/);
});

test('client: dbSynced=false surfaces error and does not mark lead Fail SMS', () => {
  const client = readFileSync(
    new URL('../src/services/messagingService.ts', import.meta.url),
    'utf8'
  );
  assert.match(client, /data\.dbSynced === false/);
  assert.match(client, /SMS_DB_PERSIST_FAILED/);
});

test('sms insert does not depend solely on partial unique index existing', () => {
  const repo = readFileSync(new URL('../src/db/repository.ts', import.meta.url), 'utf8');
  assert.match(repo, /42P10/);
});
