import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { batchImportLeadsToServer } from '../src/services/leadService.js';
import {
  __resetInMemoryTestState,
  batchImportDbLeads,
  getDbLeads,
  getDbLeadsCount,
  getDbLeadStageCounts,
} from '../src/db/repository.js';

const okChunk = (body: any) =>
  new Response(
    JSON.stringify({
      success: true, validCount: body.rows.length, insertedCount: body.rows.length,
      skippedCount: 0, mergedCount: 0, duplicatesCount: 0, skippedConfirmedCount: 0,
      possibleDuplicatesCount: 0, failedCount: 0, leads: [], mergedLeads: [],
      skippedDuplicates: [], possibleDuplicates: [], failures: [],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );

test('3126-row import uses 250-row chunks (13 requests) with progress', async () => {
  const sizes: number[] = [];
  const progress: any[] = [];
  const rows = Array.from({ length: 3126 }, (_, i) => ({ business_name: `B${i}`, phone: `555${i}` }));
  const result: any = await batchImportLeadsToServer({
    rows,
    fetchImpl: async (_u, init) => { const b = JSON.parse(String(init?.body)); sizes.push(b.rows.length); return okChunk(b); },
    onProgress: (p: any) => progress.push({ ...p }),
  } as any);
  assert.equal(sizes.length, 13);
  assert.ok(sizes.every((s) => s <= 250));
  assert.equal(result.insertedCount, 3126);
  assert.equal(result.processedRows, 3126);
  assert.equal(result.remainingRows, 0);
  assert.equal(progress.at(-1).processedRows, 3126);
  assert.equal(progress.at(-1).totalRows, 3126);
});

test('429 chunk is retried after Retry-After instead of aborting file', async () => {
  let calls = 0; const sleeps: number[] = [];
  const result: any = await batchImportLeadsToServer({
    rows: [{ business_name: 'A' }],
    sleepImpl: async (ms: number) => { sleeps.push(ms); },
    fetchImpl: async (_u, init) => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ error: 'rate', retryAfterSeconds: 2 }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '2' } });
      return okChunk(JSON.parse(String(init?.body)));
    },
  } as any);
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(result.insertedCount, 1);
});

test('failed chunk returns partial totals + remaining for resume, not throw-away', async () => {
  let calls = 0;
  const rows = Array.from({ length: 600 }, (_, i) => ({ business_name: `B${i}` }));
  const result: any = await batchImportLeadsToServer({
    rows,
    fetchImpl: async (_u, init) => {
      calls++;
      if (calls === 2) return new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      return okChunk(JSON.parse(String(init?.body)));
    },
  } as any);
  assert.equal(result.success, false);
  assert.equal(result.insertedCount, 250);
  assert.equal(result.processedRows, 250);
  assert.equal(result.remainingRows, 350);
  assert.match(result.error, /re-upload.*duplicate/i);
});

test('re-upload same rows dedupes by phone/org: second run inserts 0', async () => {
  __resetInMemoryTestState();
  const rows = Array.from({ length: 20 }, (_, i) => ({
    business_name: `Resume Biz ${i}`, phone: `+1 816 555 ${1000 + i}`, city: 'Kansas City', state: 'MO',
  }));
  const first = await batchImportDbLeads(rows, { fileName: 'f.xlsx', organizationId: 1 });
  const second = await batchImportDbLeads(rows, { fileName: 'f.xlsx', organizationId: 1 });
  assert.equal(first.insertedCount, 20);
  assert.equal(second.insertedCount, 0);
  assert.equal(second.duplicatesCount, 20);
});

test('leads list limit/total + stage counts aggregate', async () => {
  __resetInMemoryTestState();
  const rows = Array.from({ length: 150 }, (_, i) => ({
    business_name: `List Biz ${i}`, phone: `+1 913 555 ${1000 + i}`, city: 'KC', state: 'KS',
    pipeline_stage: i < 100 ? 'New Lead' : 'Proposal Sent',
  }));
  await batchImportDbLeads(rows, { fileName: 'f.xlsx', organizationId: 1 });
  const page = await getDbLeads({ organizationId: 1, limit: 100, offset: 0 } as any);
  assert.equal(page.length, 100);
  assert.equal(await getDbLeadsCount({ organizationId: 1 }), 150);
  const stages: any = await getDbLeadStageCounts(1);
  assert.equal(stages['New Lead'], 100);
  assert.equal(stages['Proposal Sent'], 50);
});

test('source guards: import bucket sized, list default 100, no auto-archive in GET, 0020 indexes', () => {
  const sec = fs.readFileSync('src/middleware/security.ts', 'utf8');
  assert.match(sec, /name: 'import'[\s\S]{0,300}max: 180/);
  const routes = fs.readFileSync('src/routes/databaseRoutes.ts', 'utf8');
  const getLeads = routes.slice(routes.indexOf("router.get('/leads'"), routes.indexOf("router.get('/leads/count-diagnostics'"));
  assert.match(getLeads, /DEFAULT_LEADS_PAGE_SIZE = 100/);
  assert.doesNotMatch(getLeads, /runAutoArchiveNoReplySmsIfDue/);
  assert.match(getLeads, /stageCounts/);
  const mig = fs.readFileSync('drizzle/0020_leads_list_indexes.sql', 'utf8');
  assert.match(mig, /CREATE INDEX IF NOT EXISTS/);
  assert.match(mig, /organization_id/);
  assert.match(mig, /normalized_phone/);
  const runner = fs.readFileSync('src/server/migrationRunner.ts', 'utf8');
  assert.match(runner, /'0020':/);
});
