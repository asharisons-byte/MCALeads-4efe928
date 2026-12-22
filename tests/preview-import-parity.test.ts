import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildDedupIndex,
  findDuplicateMatches,
  findDuplicateMatchesIndexed,
  simulateImportDedupe,
} from '../src/utils/leadDeduplication.js';
import { batchImportDbLeads, getDbLeads, previewImportDuplicatesPure } from '../src/db/repository.js';
import { convertRowsToLeads, extractImportCandidates } from '../src/services/importService.js';
import { batchImportLeadsToServer } from '../src/services/leadService.js';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test('indexed matcher equals pairwise matcher on every classification path', () => {
  const existing: any[] = [
    // similar name + same street, different phone (the 262-row gap shape)
    { id: 1, businessName: 'Glam Studio by Ben', phone: '+1 773-490-4916', address: '4202 S Western Ave', city: 'Chicago', state: 'IL', postalCode: '60609' },
    // leading-the exact name + city
    { id: 2, businessName: 'The Hair Loft', phone: '+1 312-555-0102', city: 'Chicago', state: 'IL', postalCode: '60614' },
    // exact name, existing city blank, same postal
    { id: 3, businessName: 'Postal Only Salon', phone: '+1 312-555-0103', state: 'IL', postalCode: '60657' },
    // alternate phoneE164 distinct from phone
    { id: 4, businessName: 'Alt Phone Cuts', phone: '+1 312-555-0104', phoneE164: '+13125550199', city: 'Evanston', state: 'IL' },
    // explicit place id vs maps URL carrying it
    { id: 5, businessName: 'Place Id Studio', phone: '+1 312-555-0105', googlePlaceId: 'ChIJ1234567890abc', city: 'Oak Park', state: 'IL' },
    // shared phone, different business name
    { id: 6, businessName: 'Shared Line One', phone: '+1 312-555-0106', city: 'Chicago', state: 'IL' },
  ];
  const candidates: any[] = [
    { business_name: 'Glam Studios by Ben', phone: '+1 773-555-7777', address: '4202 S Western Ave', city: 'Chicago', state: 'IL', postal_code: '60609' },
    { business_name: 'Hair Loft', city: 'Chicago', state: 'IL', postal_code: '60614' },
    { business_name: 'Postal Only Salon', city: 'Chicago', state: 'IL', postal_code: '60657' },
    { business_name: 'Alt Phone Cuts', phone: '(312) 555-0199', city: 'Evanston', state: 'IL' },
    { business_name: 'Place Id Studio', phone: '+1 312-555-9999', google_maps_url: 'https://www.google.com/maps/place/?q=place_id:ChIJ1234567890abc', city: 'Oak Park', state: 'IL' },
    { business_name: 'Totally Different Name', phone: '+1 312-555-0106', city: 'Chicago', state: 'IL' },
    { business_name: 'Brand New Biz', phone: '+1 312-555-4242', address: '1 New St', city: 'Chicago', state: 'IL', postal_code: '60601' },
  ];
  const idx = buildDedupIndex(existing);
  for (const c of candidates) {
    const pairwise = findDuplicateMatches(c, existing);
    const indexed = findDuplicateMatchesIndexed(c, idx);
    assert.equal(indexed.classification, pairwise.classification, c.business_name);
    assert.equal(indexed.confirmedMatch?.serialNo, pairwise.confirmedMatch?.serialNo, c.business_name);
    assert.equal(indexed.possibleMatches.length, pairwise.possibleMatches.length, c.business_name);
  }
  // The similar-name/street row is confirmed, not preview-new.
  assert.equal(findDuplicateMatchesIndexed(candidates[0], idx).classification, 'confirmed');
});

const mappings: any[] = [
  { rawColumn: 'Business Name', mappedField: 'business_name', confidence: 1 },
  { rawColumn: 'Phone', mappedField: 'phone', confidence: 1 },
  { rawColumn: 'Email', mappedField: 'email', confidence: 1 },
  { rawColumn: 'Website URL', mappedField: 'website', confidence: 1 },
  { rawColumn: 'Address', mappedField: 'address', confidence: 1 },
  { rawColumn: 'City', mappedField: 'city', confidence: 1 },
  { rawColumn: 'State', mappedField: 'state', confidence: 1 },
  { rawColumn: 'Postal Code / ZIP', mappedField: 'postal_code', confidence: 1 },
  { rawColumn: 'Lead ID / License #', mappedField: 'lead_id', confidence: 1 },
];

test('preview counts predict import counts; processed sums to file rows', async () => {
  const org = 992001;
  const seedRows = [
    { 'Business Name': 'Glam Studio by Ben', Phone: '+1 773-490-4916', Email: '', 'Website URL': '', Address: '4202 S Western Ave', City: 'Chicago', State: 'IL', 'Postal Code / ZIP': '60609', 'Lead ID / License #': 'US-HE-00001' },
    { 'Business Name': 'Merge Me Salon', Phone: '+1 312-555-0200', Email: '', 'Website URL': '', Address: '10 Merge St', City: 'Chicago', State: 'IL', 'Postal Code / ZIP': '60610', 'Lead ID / License #': 'US-HE-00002' },
    { 'Business Name': 'Possible Pixie Cuts', Phone: '+1 512-555-0300', Email: '', 'Website URL': '', Address: '', City: 'Austin', State: 'TX', 'Postal Code / ZIP': '78701', 'Lead ID / License #': 'US-HE-00003' },
  ];
  const seed = await batchImportDbLeads(convertRowsToLeads(seedRows, mappings), { fileName: 'seed.xlsx', organizationId: org });
  assert.equal(seed.insertedCount, 3);

  const fileRows = [
    // similar name + same street, different phone -> confirmed skip
    { 'Business Name': 'Glam Studios by Ben', Phone: '+1 773-555-7777', Email: '', 'Website URL': '', Address: '4202 S Western Ave', City: 'Chicago', State: 'IL', 'Postal Code / ZIP': '60609', 'Lead ID / License #': 'US-HE-10001' },
    // same phone as seed + new website -> confirmed merge (enrichment)
    { 'Business Name': 'Merge Me Salon', Phone: '+1 312-555-0200', Email: '', 'Website URL': 'https://mergeme.example.com', Address: '10 Merge St', City: 'Chicago', State: 'IL', 'Postal Code / ZIP': '60610', 'Lead ID / License #': 'US-HE-10002' },
    // exact name + city, no phone -> possible, withheld locally
    { 'Business Name': 'Possible Pixie Cuts', Phone: '', Email: 'pixie@example.com', 'Website URL': '', Address: '', City: 'Austin', State: 'TX', 'Postal Code / ZIP': '78701', 'Lead ID / License #': 'US-HE-10003' },
    // fatal: no business name
    { 'Business Name': '', Phone: '+1 312-555-0400', Email: '', 'Website URL': '', Address: '', City: 'Chicago', State: 'IL', 'Postal Code / ZIP': '60601', 'Lead ID / License #': 'US-HE-10004' },
    // new
    { 'Business Name': 'Fresh Extensions Co', Phone: '+1 312-555-0500', Email: '', 'Website URL': '', Address: '50 Fresh Ave', City: 'Chicago', State: 'IL', 'Postal Code / ZIP': '60611', 'Lead ID / License #': 'US-HE-10005' },
    // intra-batch duplicate of the new row
    { 'Business Name': 'Fresh Extensions Co', Phone: '+1 312-555-0500', Email: '', 'Website URL': '', Address: '50 Fresh Ave', City: 'Chicago', State: 'IL', 'Postal Code / ZIP': '60611', 'Lead ID / License #': 'US-HE-10006' },
    // new
    { 'Business Name': 'Second Fresh Studio', Phone: '+1 312-555-0600', Email: '', 'Website URL': '', Address: '60 Fresh Ave', City: 'Chicago', State: 'IL', 'Postal Code / ZIP': '60612', 'Lead ID / License #': 'US-HE-10007' },
  ];

  const existing = await getDbLeads({ organizationId: org, slim: true, limit: 10000 });
  const preview = previewImportDuplicatesPure(extractImportCandidates(fileRows, mappings), existing);
  assert.equal(preview.newRowIndices.length, 2, 'preview valid');
  assert.equal(preview.confirmedCount, 3);
  assert.equal(preview.mergedCount, 1);
  assert.equal(preview.possibleCount, 1);
  assert.equal(preview.fatalCount, 1);
  assert.deepEqual(preview.possibleRowIndices, [2]);
  assert.deepEqual(preview.fatalRowIndices, [3]);
  assert.equal(
    preview.newRowIndices.length + preview.confirmedCount + preview.possibleCount + preview.fatalCount,
    fileRows.length
  );

  // Execute exactly as the UI does: withhold unapproved possible + fatal.
  const withheld = new Set([...preview.possibleRowIndices, ...preview.fatalRowIndices]);
  const submitted = fileRows.filter((_, i) => !withheld.has(i));
  const result: any = await batchImportDbLeads(convertRowsToLeads(submitted, mappings), {
    fileName: 'file.xlsx',
    organizationId: org,
  });
  assert.equal(result.insertedCount, preview.newRowIndices.length, 'preview valid = created');
  assert.equal(result.mergedCount, preview.mergedCount, 'preview merged = merged');
  assert.equal(
    preview.newRowIndices.length + preview.mergedCount,
    result.insertedCount + result.mergedCount,
    'preview valid + merged = created + merged'
  );
  const totalSkipped = result.skippedCount + preview.possibleCount;
  const totalErrors = result.failedCount + preview.fatalCount;
  assert.equal(result.insertedCount + totalSkipped + result.mergedCount + totalErrors, fileRows.length);
  assert.equal(result.processedRows, submitted.length);
  assert.equal(result.totalRows, submitted.length);

  // Re-upload the same file: preview now predicts zero new, import creates zero.
  const existing2 = await getDbLeads({ organizationId: org, slim: true, limit: 10000 });
  const preview2 = previewImportDuplicatesPure(extractImportCandidates(fileRows, mappings), existing2);
  assert.equal(preview2.newRowIndices.length, 0);
  const withheld2 = new Set([...preview2.possibleRowIndices, ...preview2.fatalRowIndices]);
  const result2: any = await batchImportDbLeads(
    convertRowsToLeads(fileRows.filter((_, i) => !withheld2.has(i)), mappings),
    { fileName: 'file.xlsx', organizationId: org }
  );
  assert.equal(result2.insertedCount, 0);
  assert.equal(result2.mergedCount, preview2.mergedCount);
});

test('chunked preview with priorCandidates equals whole-file preview', () => {
  const existing: any[] = [
    { id: 1, businessName: 'Chunk Seed', phone: '+1 312-555-0700', address: '7 Chunk St', city: 'Chicago', state: 'IL', postalCode: '60607' },
  ];
  const candidates: any[] = [
    { business_name: 'Chunk New One', phone: '+1 312-555-0701', address: '71 Chunk St', city: 'Chicago', state: 'IL', postal_code: '60607' },
    { business_name: 'Chunk Seed', phone: '+1 312-555-0700', website: 'https://chunkseed.example.com', address: '7 Chunk St', city: 'Chicago', state: 'IL', postal_code: '60607' },
    // duplicates the row created in chunk 1 (intra-batch across chunks)
    { business_name: 'Chunk New One', phone: '+1 312-555-0701', address: '71 Chunk St', city: 'Chicago', state: 'IL', postal_code: '60607' },
    // matches only via the website merged onto the seed in chunk 1
    { business_name: 'Chunk Seed', phone: '+1 312-555-0799', website: 'https://chunkseed.example.com', address: '9 Other St', city: 'Chicago', state: 'IL', postal_code: '60608' },
  ];
  const whole = simulateImportDedupe(candidates, existing);
  const first = simulateImportDedupe(candidates.slice(0, 2), existing);
  const second = simulateImportDedupe(candidates.slice(2), existing, { offset: 2, priorCandidates: candidates.slice(0, 2) });
  assert.equal(first.newRowIndices.length + second.newRowIndices.length, whole.newRowIndices.length);
  assert.equal(first.confirmedCount + second.confirmedCount, whole.confirmedCount);
  assert.equal(first.mergedCount + second.mergedCount, whole.mergedCount);
  assert.deepEqual([...first.newRowIndices, ...second.newRowIndices], whole.newRowIndices);
});

test('converted leads preserve mapped lead_id (preview/import same identity)', () => {
  const [lead] = convertRowsToLeads(
    [{ 'Business Name': 'Identity Biz', Phone: '+1 312-555-0800', 'Lead ID / License #': 'US-HE-00939' }],
    mappings
  );
  assert.equal(lead.lead_id, 'US-HE-00939');
});

test('processed counter: bucket sum over file rows, not chunk offset', async () => {
  // 3,098 submitted of a 3,126-row file (28 withheld locally): the complete
  // screen must be able to show 3,126 of 3,126, never 3,108 of 3,108.
  const rows = Array.from({ length: 3098 }, (_, i) => ({ business_name: `B${i}` }));
  const result: any = await batchImportLeadsToServer({
    rows,
    meta: { fileName: 'f.xlsx', rowsCount: 3126 },
    fetchImpl: async (_u: any, init: any) => {
      const body = JSON.parse(String(init?.body));
      const n = body.rows.length;
      return new Response(
        JSON.stringify({
          success: true, validCount: n, insertedCount: n, skippedCount: 0, mergedCount: 0,
          duplicatesCount: 0, skippedConfirmedCount: 0, possibleDuplicatesCount: 0,
          failedCount: 0, leads: [], mergedLeads: [], skippedDuplicates: [],
          possibleDuplicates: [], failures: [], processedRows: n, totalRows: n,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  } as any);
  assert.equal(result.totalRows, 3126);
  assert.equal(result.processedRows, 3098);
  assert.equal(result.processedRows + 28, result.totalRows);
});

test('wiring: shared simulation, full index sets, processed formula in UI', () => {
  assert.match(read('src/db/repository.ts'), /simulateImportDedupe/);
  assert.match(read('src/db/repository.ts'), /findDuplicateMatchesIndexed\(payload, sessionIndex\)/);
  assert.match(read('src/services/importService.ts'), /simulateImportDedupe/);
  for (const f of ['src/components/ImportLeadsPage.tsx', 'src/components/ImportModal.tsx', 'src/components/ExcelColumnConverterModal.tsx']) {
    assert.match(read(f), /possibleRowIndices/, f);
    assert.match(read(f), /fatalRowIndices/, f);
  }
});
