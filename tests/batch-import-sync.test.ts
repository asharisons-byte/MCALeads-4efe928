import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  batchImportLeadsToServer,
  parseJsonResponseSafe,
} from '../src/services/leadService.js';
import { __resetInMemoryTestState } from '../src/db/repository.js';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('parseJsonResponseSafe handles HTML <!doctype> fallback without SyntaxError', async () => {
  const htmlRes = new Response('<!doctype html><html><body>SPA</body></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html' },
  });

  const parsed = await parseJsonResponseSafe(htmlRes, 'Batch import');
  assert.equal(parsed.ok, false);
  assert.equal(parsed.isHtml, true);
  assert.match(parsed.data.error, /received HTML instead of JSON/i);
});

test('batchImportLeadsToServer chunks rows, remaps allowPossibleRowIndices, and aggregates results', async () => {
  const requests: any[] = [];
  const mockFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    requests.push(body);
    return new Response(
      JSON.stringify({
        success: true,
        validCount: body.rows.length,
        insertedCount: body.rows.length - 1,
        skippedCount: 1,
        mergedCount: 0,
        duplicatesCount: 1,
        skippedConfirmedCount: 1,
        possibleDuplicatesCount: 0,
        failedCount: 0,
        leads: body.rows.slice(0, -1),
        mergedLeads: [],
        skippedDuplicates: [{ rowIndex: body.rows.length - 1, businessName: 'Dup' }],
        possibleDuplicates: [],
        failures: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const rows = Array.from({ length: 120 }, (_, i) => ({
    business_name: `Contractor ${i + 1}`,
    phone: `503555${String(1000 + i).padStart(4, '0')}`,
  }));

  const result = await batchImportLeadsToServer({
    rows,
    meta: { fileName: 'large_list.xlsx' },
    allowPossibleRowIndices: [3, 52, 118],
    chunkSize: 50,
    fetchImpl: mockFetch,
  });

  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0].allowPossibleRowIndices, [3]);
  assert.deepEqual(requests[1].allowPossibleRowIndices, [2]);
  assert.deepEqual(requests[2].allowPossibleRowIndices, [18]);
  assert.equal(result.insertedCount, 117);
  assert.equal(result.skippedCount, 3);
  assert.deepEqual(
    result.skippedDuplicates.map((d) => d.rowIndex),
    [49, 99, 119]
  );
});

test('batchImportLeadsToServer adaptively splits chunks if gateway returns HTML/413/504 and surfaces clean error if unrecoverable', async () => {
  let sawSubChunk = false;
  const adaptiveFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    if (body.rows.length > 20) {
      return new Response('<!doctype html><html><body>504 Gateway Timeout</body></html>', {
        status: 504,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    sawSubChunk = true;
    return new Response(
      JSON.stringify({
        success: true,
        validCount: body.rows.length,
        insertedCount: body.rows.length,
        skippedCount: 0,
        mergedCount: 0,
        duplicatesCount: 0,
        skippedConfirmedCount: 0,
        possibleDuplicatesCount: 0,
        failedCount: 0,
        leads: body.rows,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const rows = Array.from({ length: 40 }, (_, i) => ({ business_name: `Co ${i + 1}` }));
  const okRes = await batchImportLeadsToServer({ rows, chunkSize: 40, fetchImpl: adaptiveFetch });
  assert.equal(sawSubChunk, true);
  assert.equal(okRes.insertedCount, 40);

  const alwaysHtmlFetch: typeof fetch = async () =>
    new Response('<!doctype html><html><body>Fallback</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });

  await assert.rejects(
    () => batchImportLeadsToServer({ rows: rows.slice(0, 5), fetchImpl: alwaysHtmlFetch }),
    /received HTML instead of JSON/i
  );
});

test('POST /api/leads/batch-import returns JSON (never HTML) for malformed or empty payloads', async () => {
  __resetInMemoryTestState();
  const auth = setupTestAuth();
  const { server, baseUrl } = await startTestServer();
  try {
    const emptyBodyRes = await fetch(`${baseUrl}/api/leads/batch-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({}),
    });
    assert.equal(emptyBodyRes.status, 400);
    const emptyJson = await emptyBodyRes.json();
    assert.match(emptyJson.error, /rows must be an array/i);

    const textRes = await fetch(`${baseUrl}/api/leads/batch-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', ...auth.authHeaders },
      body: 'not-json',
    });
    assert.equal(textRes.status, 400);
    const textJson = await textRes.json();
    assert.match(textJson.error, /rows must be an array/i);
  } finally {
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
