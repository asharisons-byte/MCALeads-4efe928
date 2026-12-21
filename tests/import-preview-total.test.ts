import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { previewImportDuplicatesPure, getDbLeadsCount, getDbLeadStageCounts, createDbLead } from '../src/db/repository.js';
import { analyzeImportRows } from '../src/services/importService.js';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test('preview hash: 3126 candidates vs 6678 existing completes fast, counts + capped sample', () => {
  const existing = Array.from({ length: 6678 }, (_, i) => ({
    id: i + 1, leadId: `MCA-${i}`, business_name: `Biz ${i}`, phone: `+1 555${String(1000000 + i)}`,
    city: 'Austin', state: 'TX', leadStatus: 'New Lead',
  }));
  const candidates = Array.from({ length: 3126 }, (_, i) => ({
    business_name: i < 500 ? `Biz ${i}` : `New Biz ${i}`,
    phone: i < 500 ? `+1 555${String(1000000 + i)}` : `+1 666${String(1000000 + i)}`,
    city: 'Austin', state: 'TX', website: '',
  }));
  const t0 = Date.now();
  const r = previewImportDuplicatesPure(candidates, existing);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 5000, `preview took ${elapsed}ms`);
  assert.equal(r.confirmedCount, 500);
  assert.equal(r.newRowIndices.length, 2626);
  assert.ok(r.sampleDuplicates.length <= 100);
});

test('local analyze hash + capped duplicate lists with true counts', () => {
  const existing: any[] = Array.from({ length: 2000 }, (_, i) => ({
    lead_id: `MCA-${i}`, business_name: `Biz ${i}`, phone: `+1555${String(1000000 + i)}`, city: 'Austin', state: 'TX',
  }));
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    'Business Name': `Biz ${i}`, Phone: `+1555${String(1000000 + i)}`, City: 'Austin', State: 'TX',
  }));
  const mappings: any[] = [
    { rawColumn: 'Business Name', mappedField: 'business_name', confidence: 1 },
    { rawColumn: 'Phone', mappedField: 'phone', confidence: 1 },
    { rawColumn: 'City', mappedField: 'city', confidence: 1 },
    { rawColumn: 'State', mappedField: 'state', confidence: 1 },
  ];
  const r = analyzeImportRows(rows, existing, mappings);
  assert.equal(r.confirmedDuplicateCount, 1000);
  assert.ok(r.confirmedDuplicates.length <= 100);
});

test('leads total > page and stage filter counts', async () => {
  const org = 991;
  for (let i = 0; i < 120; i++) {
    await createDbLead({ lead_id: `TOTAL-${i}`, business_name: `Total Biz ${i}`, phone: `(777) 555-${String(1000 + i)}`, pipeline_stage: i < 14 ? 'Proposal Sent' : 'New Lead' } as any, undefined, { organizationId: org } as any);
  }
  assert.equal(await getDbLeadsCount({ organizationId: org }), 120);
  assert.equal(await getDbLeadsCount({ organizationId: org, status: 'Proposal Sent' }), 14);
  const counts = await getDbLeadStageCounts(org);
  assert.equal(counts['Proposal Sent'], 14);
  assert.equal(counts['New Lead'], 106);
});

test('wiring: server preview endpoint, remote chunked preview, serverTotal table', () => {
  assert.match(read('src/routes/databaseRoutes.ts'), /\/leads\/import-preview/);
  assert.match(read('src/services/importService.ts'), /analyzeImportRowsRemote/);
  assert.match(read('src/components/ImportLeadsPage.tsx'), /analyzeImportRowsRemote/);
  assert.match(read('src/components/LeadsTable.tsx'), /displayTotal/);
  assert.match(read('src/App.tsx'), /serverTotal=\{leadsTotal\}/);
  assert.ok(!read('src/services/importService.ts').includes('findDuplicateMatches(candidateObj, sessionPool)'));
});
