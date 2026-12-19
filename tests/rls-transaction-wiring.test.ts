import test from 'node:test';
import assert from 'node:assert/strict';
import {
  queryWithRlsContext,
  wrapRlsClient,
  type RlsPoolDeps,
} from '../src/db/index.js';
import {
  getCurrentOrganizationContext,
  runWithOrganizationContext,
  runWithServiceContext,
  withOrganizationTransaction,
} from '../src/db/rls.js';

// Sprint 1 batch 7: per-operation RLS transactions via the contextual
// pool. Fake pool/client only — no live DB claim. The real pool is an
// RlsPool whose query/connect delegate to these exact helpers.

function fakeClient(label: string, failOn?: string) {
  const log: string[] = [];
  return {
    label,
    log,
    released: false,
    async query(textOrConfig: any, params?: any[]) {
      const text =
        typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
      log.push(params ? `${text} [${params.join(',')}]` : text);
      if (failOn && text.includes(failOn)) throw new Error('boom');
      return { rows: [{ ok: true }] };
    },
    release() {
      this.released = true;
      log.push('RELEASE');
    },
  };
}

function fakeDeps(clients: ReturnType<typeof fakeClient>[]) {
  const rawLog: string[] = [];
  let next = 0;
  const deps: RlsPoolDeps = {
    queryRaw: async (...args: any[]) => {
      rawLog.push(typeof args[0] === 'string' ? args[0] : args[0].text);
      return { rows: [{ raw: true }] };
    },
    connectRaw: async () => clients[next++],
  };
  return { deps, rawLog };
}

const SET_CONFIG =
  "SELECT set_config('app.current_organization_id', $1, true)";

test('no context: pooled query passes through unwrapped (fail-closed at DB)', async () => {
  const { deps, rawLog } = fakeDeps([]);
  const res = await queryWithRlsContext(deps, ['SELECT * FROM leads']);
  assert.equal(res.rows[0].raw, true);
  assert.deepEqual(rawLog, ['SELECT * FROM leads']);
});

test('org context: short transaction BEGIN/set_config/query/COMMIT/release', async () => {
  const client = fakeClient('c1');
  const { deps, rawLog } = fakeDeps([client]);
  const res = await runWithOrganizationContext(7, () =>
    queryWithRlsContext(deps, [{ text: 'SELECT * FROM leads', rowMode: 'array' }, []])
  );
  assert.equal(res.rows[0].ok, true);
  assert.deepEqual(client.log, [
    'BEGIN',
    `${SET_CONFIG} [7]`,
    'SELECT * FROM leads []',
    'COMMIT',
    'RELEASE',
  ]);
  assert.deepEqual(rawLog, []);
  assert.equal(getCurrentOrganizationContext(), null);
});

test('sequential contexts do not leak settings between pooled clients', async () => {
  const c1 = fakeClient('c1');
  const c2 = fakeClient('c2');
  const { deps } = fakeDeps([c1, c2]);
  await runWithOrganizationContext(1, () =>
    queryWithRlsContext(deps, ['SELECT 1'])
  );
  await runWithOrganizationContext(2, () =>
    queryWithRlsContext(deps, ['SELECT 2'])
  );
  assert.ok(c1.log.includes(`${SET_CONFIG} [1]`));
  assert.ok(!c1.log.some((l) => l.includes('[2]')));
  assert.ok(c2.log.includes(`${SET_CONFIG} [2]`));
  assert.ok(!c2.log.some((l) => l.includes('[1]')));
});

test('service context binds the service setting', async () => {
  const client = fakeClient('svc');
  const { deps } = fakeDeps([client]);
  await runWithServiceContext(() =>
    queryWithRlsContext(deps, ['INSERT INTO webhook_events DEFAULT VALUES'])
  );
  assert.ok(client.log.includes(`${SET_CONFIG} [service]`));
});

test('query error rolls back and releases, error propagates', async () => {
  const client = fakeClient('c1', 'FROM leads');
  const { deps } = fakeDeps([client]);
  await assert.rejects(
    runWithOrganizationContext(3, () =>
      queryWithRlsContext(deps, ['SELECT * FROM leads'])
    ),
    /boom/
  );
  assert.deepEqual(client.log.slice(-2), ['ROLLBACK', 'RELEASE']);
});

test('explicit transaction: BEGIN injects context, pooled queries join it, COMMIT clears', async () => {
  const txClient = fakeClient('tx');
  const shortClient = fakeClient('short');
  const { deps } = fakeDeps([shortClient]);
  await runWithOrganizationContext(9, async () => {
    const wrapped = wrapRlsClient(txClient);
    await wrapped.query('begin'); // drizzle tx.execute(sql`begin`)
    assert.deepEqual(txClient.log, ['BEGIN'.toLowerCase(), `${SET_CONFIG} [9]`]);
    // Pooled query inside the explicit transaction routes to its client.
    await queryWithRlsContext(deps, ['UPDATE leads SET x = 1']);
    assert.ok(txClient.log.includes('UPDATE leads SET x = 1'));
    assert.deepEqual(shortClient.log, []);
    await wrapped.query('commit');
    // After commit, pooled queries open their own short transaction again.
    await queryWithRlsContext(deps, ['SELECT after']);
    assert.ok(shortClient.log.includes('SELECT after'));
    assert.ok(shortClient.log.includes(`${SET_CONFIG} [9]`));
  });
});

test('withOrganizationTransaction reuses same-context open transaction', async () => {
  const txClient = fakeClient('tx');
  await runWithOrganizationContext(4, async () => {
    const wrapped = wrapRlsClient(txClient);
    await wrapped.query('BEGIN');
    const seen = await withOrganizationTransaction(4, async (client) => client);
    assert.equal(seen, wrapped);
    await wrapped.query('ROLLBACK');
  });
});

test('in-memory mode unchanged: no pool, fn runs under context with null client', async () => {
  const seen = await withOrganizationTransaction(5, async (client) => ({
    client,
    context: getCurrentOrganizationContext(),
  }));
  assert.equal(seen.client, null);
  assert.equal(seen.context, 5);
  assert.equal(getCurrentOrganizationContext(), null);
});

test('concurrent short pooled queries use separate clients and do not hijack each other', async () => {
  const c1 = fakeClient('c1');
  const c2 = fakeClient('c2');
  const c3 = fakeClient('c3');
  const { deps } = fakeDeps([c1, c2, c3]);
  await runWithOrganizationContext(11, async () => {
    const p1 = queryWithRlsContext(deps, ['SELECT SLOW_1']);
    await Promise.resolve();
    const p2 = queryWithRlsContext(deps, ['SELECT FAST_2']);
    const p3 = queryWithRlsContext(deps, ['SELECT FAST_3']);
    await Promise.all([p1, p2, p3]);
  });
  assert.ok(c1.log.includes('SELECT SLOW_1'));
  assert.ok(!c1.log.includes('SELECT FAST_2'));
  assert.ok(!c1.log.includes('SELECT FAST_3'));
  assert.ok(c2.log.includes('SELECT FAST_2'));
  assert.ok(c3.log.includes('SELECT FAST_3'));
  assert.equal(c1.released, true);
  assert.equal(c2.released, true);
  assert.equal(c3.released, true);
});
