import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  serverTotalLeads,
  serverStageCount,
  serverStageSum,
  loadedPageLabel,
} from '../src/services/leadCounts.js';
import {
  batchImportDbLeads,
  getDbLeads,
  previewImportDuplicatesPure,
  resolveUniqueLeadIdForImport,
} from '../src/db/repository.js';
import { convertRowsToLeads, extractImportCandidates } from '../src/services/importService.js';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

// Production shape 22 Dec 2026: 100 loaded of 3,100, Proposal Sent 14.
const counts = { totalAll: 3100, stageCounts: { 'New Lead': 3086, 'Proposal Sent': 14 } };

test('headline counts use server aggregate, never loaded page', () => {
  assert.equal(serverTotalLeads(counts, 100), 3100);
  assert.equal(serverStageCount(counts, 'New Lead', 100), 3086);
  assert.equal(serverStageCount(counts, 'Proposal Sent', 0), 14);
  // Stage absent from GROUP BY aggregate = zero, not loaded fallback.
  assert.equal(serverStageCount(counts, 'Contacted', 5), 0);
  assert.equal(serverStageSum(counts, ['Contacted', 'Audit Sent', 'Proposal Sent'], 0), 14);
  assert.equal(loadedPageLabel(counts, 100), 'loaded page (100 of 3,100)');
  // Unknown aggregate falls back to loaded count (small CRM / first load).
  assert.equal(serverTotalLeads({}, 42), 42);
  assert.equal(serverStageCount({}, 'New Lead', 42), 42);
  assert.equal(loadedPageLabel({}, 42), null);
  // totalAll missing but stageCounts present: sum is the total.
  assert.equal(serverTotalLeads({ stageCounts: counts.stageCounts }, 100), 3100);
});

test('wiring: Dashboard/Import/CommandCenter/Analytics receive totalAll+stageCounts', () => {
  const app = read('src/App.tsx');
  for (const comp of ['<CommandCenter', '<Dashboard', '<ImportLeadsView', '<AnalyticsView', '<SophiaModal']) {
    const at = app.indexOf(comp);
    assert.ok(at >= 0, comp);
    assert.match(app.slice(at, at + 400), /totalAll=\{leadsTotalAll\}/, comp);
    assert.match(app.slice(at, at + 400), /stageCounts=\{leadStageCounts\}/, comp);
  }
  assert.match(read('src/components/command-center/ExecutiveTelemetryGrid.tsx'), /serverTotalLeads/);
  assert.doesNotMatch(read('src/components/command-center/ExecutiveTelemetryGrid.tsx'), /\{leads\.length\}/);
  assert.match(read('src/components/RouteSummaryViews.tsx'), /serverStageCount\(\{ totalAll, stageCounts \}, 'New Lead'/);
  assert.match(read('src/components/Dashboard.tsx'), /serverStageCount\(/);
  assert.match(read('src/components/command-center/ExecutivePipelineView.tsx'), /serverStageSum/);
});

const mappings: any[] = [
  { rawColumn: 'Business Name', mappedField: 'business_name', confidence: 1 },
  { rawColumn: 'Phone', mappedField: 'phone', confidence: 1 },
  { rawColumn: 'Address', mappedField: 'address', confidence: 1 },
  { rawColumn: 'City', mappedField: 'city', confidence: 1 },
  { rawColumn: 'State', mappedField: 'state', confidence: 1 },
  { rawColumn: 'Lead ID / License #', mappedField: 'lead_id', confidence: 1 },
];

test('preview-valid row with lead_id taken outside dedupe pool is created, not skipped', async () => {
  // leads.lead_id is globally unique; preview pool is org-scoped and
  // excludes soft-deleted rows. Same shape: lead_id exists in another org
  // (or on an archived record), candidate matches nothing active.
  const orgA = 994001;
  const orgB = 994002;
  const seed = await batchImportDbLeads(
    convertRowsToLeads(
      [{ 'Business Name': 'Archived Era Salon', Phone: '+1 312-555-9001', Address: '1 Old St', City: 'Chicago', State: 'IL', 'Lead ID / License #': 'US-HE-00999' }],
      mappings
    ),
    { fileName: 'seed.xlsx', organizationId: orgA }
  );
  assert.equal(seed.insertedCount, 1);

  const fileRows = [
    { 'Business Name': 'Fresh Valid Studio', Phone: '+1 773-555-9002', Address: '2 New Ave', City: 'Evanston', State: 'IL', 'Lead ID / License #': 'US-HE-00999' },
  ];
  const existingB = await getDbLeads({ organizationId: orgB, slim: true, limit: 10000 });
  const preview = previewImportDuplicatesPure(extractImportCandidates(fileRows, mappings), existingB);
  assert.equal(preview.newRowIndices.length, 1, 'preview predicts valid');

  const result: any = await batchImportDbLeads(convertRowsToLeads(fileRows, mappings), {
    fileName: 'file.xlsx',
    organizationId: orgB,
  });
  assert.equal(result.insertedCount, 1, 'import creates the preview-valid row');
  assert.equal(result.skippedCount, 0);
  assert.equal(result.failedCount, 0);
  assert.equal(result.leads[0].leadId, 'US-HE-00999-R2', 'collision suffixed, identity preserved');
});

test('resolveUniqueLeadIdForImport suffixes only collisions, case-insensitive', () => {
  const taken = new Set(['us-he-1', 'us-he-1-r2']);
  assert.equal(resolveUniqueLeadIdForImport('US-HE-2', taken), 'US-HE-2');
  assert.equal(resolveUniqueLeadIdForImport('US-HE-1', taken), 'US-HE-1-R3');
  assert.equal(resolveUniqueLeadIdForImport('us-he-1', taken), 'us-he-1-R4');
});
