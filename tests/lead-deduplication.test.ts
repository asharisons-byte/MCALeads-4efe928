import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as XLSX from 'xlsx';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  createDbLead,
  updateDbLead,
  LeadDuplicateConflictError,
  getDbLeads,
  getDbLeadById,
  batchImportDbLeads,
  bulkSaveNewDbLeads,
  checkLeadDuplicate,
  addDbLeadSms,
  addDbLeadNote,
  addDbLeadCall,
  addDbLeadEmail,
  addDbLeadTask,
  getDbLeadSmsHistory,
  getDbActivities,
  generateDbDuplicateReport,
  executeDbDuplicateCleanup,
  restoreDbDuplicateCleanup,
  listDbDuplicateBackups,
  mergeDbDuplicatePair,
  dismissDbPossibleDuplicatePair,
  unlinkDbMismatchedMapsUrl,
} from '../src/db/repository.js';
import {
  normalizePhoneForDedup,
  normalizeWebsiteForDedup,
  normalizeYelpUrlForDedup,
  extractGoogleMapsIdentity,
  evaluateLeadDuplicatePair,
  buildDuplicateAuditReport,
  computeLeadDedupKeys,
  areBusinessNamesCompatible,
} from '../src/utils/leadDeduplication.js';
import {
  parseTextToRawData,
  detectColumnMapping,
  analyzeImportRows,
  convertRowsToLeads,
} from '../src/services/importService.js';
import { app } from '../server.js';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('Scenario 6, 7, 8: Normalizers handle phone formats, area-code safety, websites, subdomains, and Google Maps IDs', () => {
  // Phone normalization across formats
  const p1 = normalizePhoneForDedup('(713) 641-6738');
  const p2 = normalizePhoneForDedup('+1 713-641-6738');
  const p3 = normalizePhoneForDedup('17136416738');
  const p4 = normalizePhoneForDedup('713.641.6738');
  const p5 = normalizePhoneForDedup('7136416738 x102');
  const p6 = normalizePhoneForDedup('7.136416738E+09');
  const pDiff = normalizePhoneForDedup('(713) 641-6739');

  assert.equal(p1.valid, true);
  assert.equal(p1.key, 'us:7136416738');
  assert.equal(p2.key, p1.key);
  assert.equal(p3.key, p1.key);
  assert.equal(p4.key, p1.key);
  assert.equal(p5.key, p1.key);
  assert.equal(p6.key, p1.key);
  assert.notEqual(pDiff.key, p1.key);

  // Website normalization ignores http/https/www/trailing slash/tracking params, preserves subdomains & social paths
  const w1 = normalizeWebsiteForDedup('http://www.acmeplumbing.com/');
  const w2 = normalizeWebsiteForDedup('https://acmeplumbing.com/contact?utm_source=ig&fbclid=xyz');
  const wShop = normalizeWebsiteForDedup('https://shop.acmeplumbing.com');
  const wBlog = normalizeWebsiteForDedup('https://blog.acmeplumbing.com');
  const wFb1 = normalizeWebsiteForDedup('https://www.facebook.com/acmeplumbing');
  const wFb2 = normalizeWebsiteForDedup('https://facebook.com/othercontractor');

  assert.equal(w1.identityKey, 'acmeplumbing.com');
  assert.equal(w2.identityKey, 'acmeplumbing.com');
  assert.notEqual(wShop.identityKey, wBlog.identityKey);
  assert.notEqual(wFb1.identityKey, wFb2.identityKey);

  // Google Maps identity matches real place_id/CID/ftid and ignores synthetic ?q= search fallback
  const m1 = extractGoogleMapsIdentity(
    'https://www.google.com/maps/search/?api=1&query=Acme&query_place_id=ChIJN1t_tDeuEmsRUsoyG83frY4'
  );
  const m2 = extractGoogleMapsIdentity(undefined, 'ChIJN1t_tDeuEmsRUsoyG83frY4');
  const mSynth1 = extractGoogleMapsIdentity('https://maps.google.com/?q=Acme+Portland');
  const mSynth2 = extractGoogleMapsIdentity('https://maps.google.com/?q=Acme+Portland');

  assert.equal(m1.valid, true);
  assert.equal(m1.profileKey, 'place_id:ChIJN1t_tDeuEmsRUsoyG83frY4');
  assert.equal(m2.profileKey, m1.profileKey);
  assert.equal(mSynth1.valid, false);
  assert.equal(mSynth1.isSyntheticFallback, true);
  assert.equal(mSynth2.valid, false);
});

test('Scenarios 1, 2, 3, 4, 5, 11: Repeated Excel/CSV/pasted imports, intra-batch duplicates, manual-vs-import cross-checks, and pagination global checks', async () => {
  __resetInMemoryTestState();

  // Seed a manually created lead first (Scenario 4)
  const manual: any = await createDbLead({
    lead_id: 'MANUAL-1001',
    business_name: 'Cascade Summit Roofing',
    phone: '(503) 555-0199',
    website: 'https://cascadesummit.com',
    address: '1420 SE Powell Blvd',
    city: 'Portland',
    state: 'OR',
    postal_code: '97202',
  });
  assert.equal(manual.businessName, 'Cascade Summit Roofing');

  // Seed >105 unique leads so Page 1 vs Page 2+ pagination boundary is exercised (Scenario 11)
  const pagedBatch = Array.from({ length: 105 }, (_, i) => ({
    business_name: `Unique Contractor ${i + 1}`,
    phone: `(503) 400-${String(1000 + i).padStart(4, '0')}`,
    website: `https://uniquecontractor${i + 1}.com`,
    city: 'Portland',
    state: 'OR',
  }));
  const pagedRes = await batchImportDbLeads(pagedBatch, { fileName: 'page_seed.csv', organizationId: 1 });
  assert.equal(pagedRes.insertedCount, 105);

  // Scenario 1: Excel workbook round-trip + repeated import
  const ws = XLSX.utils.json_to_sheet([
    {
      'Business Name': 'Apex Pacific HVAC',
      Phone: '713-641-6738',
      Website: 'http://www.apexpacifichvac.com/',
      City: 'Houston',
      State: 'TX',
    },
    {
      'Business Name': 'Cascade Summit Roofing LLC',
      Phone: '5035550199',
      Website: 'https://cascadesummit.com?utm_medium=cpc',
      City: 'Portland',
      State: 'OR',
    },
    // Duplicate of Page 1 lead (Unique Contractor 1)
    {
      'Business Name': 'Unique Contractor 1',
      Phone: '1-503-400-1000',
      Website: 'https://www.uniquecontractor1.com/',
      City: 'Portland',
      State: 'OR',
    },
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Leads');
  const xlsxRows = XLSX.utils.sheet_to_json<Record<string, any>>(wb.Sheets['Leads']);
  const excelMappings = Object.keys(xlsxRows[0]).map((col) => {
    const det = detectColumnMapping(col);
    return { rawColumn: col, mappedField: det.field, confidence: det.confidence };
  });

  const existingDb = await getDbLeads({});
  const analysis1 = analyzeImportRows(xlsxRows, existingDb, excelMappings);
  assert.equal(analysis1.newRowIndices.length, 1); // Only Apex Pacific HVAC is new
  assert.equal(analysis1.confirmedDuplicates.length, 2); // Cascade Summit + Unique Contractor 1

  const leadsToImport1 = convertRowsToLeads(
    xlsxRows.filter((_, idx) => analysis1.newRowIndices.includes(idx)),
    excelMappings
  );
  const excelImport1 = await batchImportDbLeads(leadsToImport1, { fileName: 'leads.xlsx', organizationId: 1 });
  assert.equal(excelImport1.insertedCount, 1);

  // Re-import the exact same Excel rows directly at repository layer -> 0 inserted, 3 skipped
  const excelImportRepeat = await batchImportDbLeads(
    convertRowsToLeads(xlsxRows, excelMappings),
    { fileName: 'leads_repeat.xlsx', organizationId: 1 }
  );
  assert.equal(excelImportRepeat.insertedCount, 0);
  assert.equal(excelImportRepeat.duplicatesCount, 3);

  // Scenario 2 & 3: Repeated CSV / pasted lead list with intra-batch duplicates
  const pastedCsv = [
    'Business Name,Phone,Website,City,State',
    'Northwind Solar LLC,(541) 555-7700,https://northwindsolar.io,Bend,OR',
    'Northwind Solar,541.555.7700,http://www.northwindsolar.io/,Bend,OR', // intra-batch dup!
    'Apex Pacific HVAC,(713) 641-6738 x204,https://apexpacifichvac.com,Houston,TX', // already in DB!
  ].join('\n');
  const { headers: pasteHeaders, rows: pasteRows } = parseTextToRawData(pastedCsv);
  const pasteMappings = pasteHeaders.map((col) => {
    const det = detectColumnMapping(col);
    return { rawColumn: col, mappedField: det.field, confidence: det.confidence };
  });
  const pasteAnalysis = analyzeImportRows(pasteRows, await getDbLeads({}), pasteMappings);
  assert.equal(pasteAnalysis.newRowIndices.length, 1);
  assert.equal(pasteAnalysis.confirmedDuplicates.length, 2);
  assert.equal(pasteAnalysis.confirmedDuplicates.some((d) => d.isIntraBatch), true);

  // Even without UI pre-filtering, backend batchImportDbLeads blocks intra-batch & DB duplicates
  const pasteServerRes = await batchImportDbLeads(
    convertRowsToLeads(pasteRows, pasteMappings),
    { fileName: 'pasted.csv', organizationId: 1 }
  );
  assert.equal(pasteServerRes.insertedCount, 1);
  assert.equal(pasteServerRes.duplicatesCount, 2);

  // Scenario 5: Manually creating a lead that was already imported is blocked with existing Serial No.
  const manualDupAttempt: any = await createDbLead({
    lead_id: 'MANUAL-DUP-999',
    business_name: 'Northwind Solar Inc',
    phone: '15415557700',
    website: 'https://northwindsolar.io/about',
  });
  assert.equal(manualDupAttempt._duplicate, true);
  assert.equal(manualDupAttempt.classification, 'confirmed');
  assert.ok(manualDupAttempt.serialNo);
});

test('Scenarios 9 & 10: Similar names at different street addresses are preserved, and distinct businesses sharing a phone are flagged as Possible Duplicates without auto-deletion', async () => {
  __resetInMemoryTestState();

  // Scenario 9: Similar names at different street addresses
  const branchA: any = await createDbLead({
    lead_id: 'BRANCH-A',
    business_name: 'Acme Plumbing',
    address: '100 Main Street',
    city: 'Portland',
    state: 'OR',
    postal_code: '97201',
    phone: '(503) 555-1001',
  });
  const branchB: any = await createDbLead({
    lead_id: 'BRANCH-B',
    business_name: 'Acme Plumbing',
    address: '900 Oak Avenue',
    city: 'Portland',
    state: 'OR',
    postal_code: '97205',
    phone: '(503) 555-1002',
  });
  assert.equal(branchA._duplicate, undefined);
  assert.equal(branchB._duplicate, undefined);

  // Scenario 10: Two clearly different businesses sharing a phone number
  await createDbLead({
    lead_id: 'SHARED-PHONE-1',
    business_name: 'Alpha Electric Services',
    phone: '(503) 555-8888',
    city: 'Eugene',
    state: 'OR',
  });

  // Attempting manual creation without allowPossibleDuplicate -> flagged as 'possible'
  const possibleAttempt: any = await createDbLead({
    lead_id: 'SHARED-PHONE-2',
    business_name: 'Zeta Gourmet Catering',
    phone: '503.555.8888',
    city: 'Eugene',
    state: 'OR',
  });
  assert.equal(possibleAttempt._duplicate, true);
  assert.equal(possibleAttempt.classification, 'possible');

  // If user explicitly confirms it is a distinct business, both exist and cleanup MUST NOT delete either
  const allowedDistinct: any = await createDbLead(
    {
      lead_id: 'SHARED-PHONE-2',
      business_name: 'Zeta Gourmet Catering',
      phone: '503.555.8888',
      city: 'Eugene',
      state: 'OR',
    },
    undefined,
    { allowPossibleDuplicate: true }
  );
  assert.equal(allowedDistinct._duplicate, undefined);

  const report = await generateDbDuplicateReport(1);
  assert.equal(report.confirmedDuplicateGroupCount, 0);
  assert.equal(report.possibleDuplicatesCount, 1);

  const cleanupRes = await executeDbDuplicateCleanup({ executedBy: 'test-suite', organizationId: 1 });
  assert.equal(cleanupRes.removedCount, 0);
  const allAfter = await getDbLeads({});
  assert.equal(allAfter.length, 4); // Branch A, Branch B, Alpha Electric, Zeta Catering all preserved
});

test('Scenarios 12 & 13: Cleanup keeps unique leads untouched, preserves SMS/notes/calls/emails/activities/tasks on primary record, and supports full rollback restore', async () => {
  __resetInMemoryTestState();

  // Unique lead that must remain untouched
  await createDbLead({
    lead_id: 'UNIQUE-KEEP-1',
    business_name: 'Evergreen Masonry',
    phone: '(503) 555-3333',
    website: 'https://evergreenmasonry.com',
  });

  // Create two duplicate rows directly via bulk/legacy shape or force two confirmed duplicates
  // We construct a confirmed duplicate pair in-memory by inserting one via createDbLead and one via allowPossible?
  // Wait: confirmed duplicates are blocked on insert, so let's insert a lead with only name, then a second with matching phone+name? No, createDbLead blocks that too!
  // Let's seed two pre-existing historical rows directly using repository's inMemoryLeads via bulk? No, bulk blocks too!
  // Let's test buildDuplicateAuditReport + historical DB consolidation by inserting one with phone only ("Rowan Alterations")
  // and one with different initial phone that later shares normalized website, OR using inMemoryLeads via createDbLead + mutating the 2nd row to simulate pre-existing legacy duplicates in Neon.
  const primary: any = await createDbLead({
    lead_id: 'HIST-PRIMARY',
    business_name: 'Rowan Alterations',
    phone: '(503) 555-9000',
    email: '',
    website: '',
    pipeline_stage: 'New Lead',
  });
  const dupRow: any = await createDbLead({
    lead_id: 'HIST-DUP',
    business_name: 'Rowan Alterations LLC',
    phone: '(503) 555-9001',
    email: 'owner@rowanalterations.com',
    website: 'https://rowanalterations.com',
    address: '450 Burnside St',
    city: 'Portland',
    state: 'OR',
    postal_code: '97209',
    pipeline_stage: 'Contacted',
  });
  // Simulate pre-existing legacy duplicate phone in database before deduplication rules were added
  const liveDup = await getDbLeadById('HIST-DUP');
  assert.ok(liveDup);
  liveDup.phone = '+1 503-555-9000';
  liveDup.phoneE164 = '+15035559000';

  // Attach SMS, Note, Call, Email, Task, and Activity to HIST-DUP (the secondary or whichever gets consolidated)
  await addDbLeadSms('HIST-DUP', {
    phone: '+15035559000',
    message: 'Hi Rowan Alterations, following up!',
    direction: 'Outbound',
    status: 'SENT',
    externalMessageId: 'sms_hist_1',
  });
  await addDbLeadNote('HIST-DUP', {
    content: 'Owner prefers afternoon callbacks.',
    activityType: 'Note',
    author: 'Tester',
  });
  await addDbLeadCall('HIST-DUP', {
    phone: '+15035559000',
    outcome: 'Voicemail',
    durationSeconds: 32,
  });
  await addDbLeadEmail('HIST-DUP', {
    to: 'owner@rowanalterations.com',
    subject: 'Website Demo',
    body: 'Here is your demo.',
  });
  await addDbLeadTask('HIST-DUP', {
    title: 'Follow up Friday',
    priority: 'High',
  });

  // Also attach an SMS on primary so both histories combine
  await addDbLeadSms('HIST-PRIMARY', {
    phone: '+15035559000',
    message: 'Initial intro text',
    direction: 'Outbound',
    status: 'SENT',
    externalMessageId: 'sms_hist_2',
  });

  // Dry-run report detects 1 confirmed duplicate group
  const dryRun = await generateDbDuplicateReport(1);
  assert.equal(dryRun.totalLeadsScanned, 3);
  assert.equal(dryRun.confirmedDuplicateGroupCount, 1);
  assert.equal(dryRun.totalDuplicateRecordsToRemove, 1);

  const retainedId = dryRun.confirmedDuplicateGroups[0].primaryLead.leadId;
  const removedId = dryRun.confirmedDuplicateGroups[0].duplicateLeads[0].leadId;

  // Execute reversible cleanup
  const cleanup = await executeDbDuplicateCleanup({ executedBy: 'admin@mca.test', organizationId: 1 });
  assert.equal(cleanup.success, true);
  assert.equal(cleanup.removedCount, 1);
  assert.ok(cleanup.batchId);

  const activeAfter = await getDbLeads({});
  assert.equal(activeAfter.length, 2); // Unique + 1 consolidated Rowan Alterations
  assert.ok(activeAfter.some((l) => l.leadId === 'UNIQUE-KEEP-1'));

  const retainedLead = await getDbLeadById(retainedId);
  assert.ok(retainedLead);
  assert.equal(retainedLead?.email, 'owner@rowanalterations.com');
  assert.equal(retainedLead?.website, 'https://rowanalterations.com');
  assert.equal(retainedLead?.leadStatus, 'Contacted'); // Never downgraded from Contacted to New Lead
  assert.equal((retainedLead?.sms || []).length, 2);
  assert.equal((retainedLead?.notes || []).length, 1);
  assert.equal((retainedLead?.calls || []).length, 1);
  assert.equal((retainedLead?.emails || []).length, 1);
  assert.equal((retainedLead?.tasks || []).length, 1);
  const retainedActivities = await getDbActivities(retainedLead!.id);
  assert.ok(retainedActivities.length >= 1);

  const backups = await listDbDuplicateBackups(1);
  assert.equal(backups.length, 1);
  assert.equal(backups[0].batchId, cleanup.batchId);

  // Restore backup batch -> all 3 leads restored, removed lead un-archived
  const restored: any = await restoreDbDuplicateCleanup(cleanup.batchId!, 1);
  assert.equal(restored.success, true);
  assert.equal(restored.restoredLeadsCount, 1);

  const activeRestored = await getDbLeads({});
  assert.equal(activeRestored.length, 3);
  const restoredDup = await getDbLeadById(removedId);
  assert.ok(restoredDup);
  assert.equal(restoredDup?.deletedAt, null);
});

test('HTTP routes: /api/leads/check-duplicate, /api/leads/batch-import (no skipDuplicateCheck bypass), /api/leads/bulk, and auth guard on /api/leads/duplicates/*', async () => {
  __resetInMemoryTestState();
  const auth = setupTestAuth();
  const { server, baseUrl } = await startTestServer();

  try {
    // 1. Batch import creates 1 unique lead and blocks repeat even if skipDuplicateCheck=true is sent
    const import1Res = await fetch(`${baseUrl}/api/leads/batch-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        rows: [
          {
            business_name: 'Summit Roofers',
            phone: '(503) 555-4411',
            website: 'https://summitroofers.com',
          },
        ],
        meta: { fileName: 'http_test.csv' },
      }),
    });
    assert.equal(import1Res.status, 200);
    const import1Data = await import1Res.json();
    assert.equal(import1Data.insertedCount, 1);

    const import2Res = await fetch(`${baseUrl}/api/leads/batch-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        rows: [
          {
            business_name: 'Summit Roofers LLC',
            phone: '+1 503-555-4411',
            website: 'http://www.summitroofers.com/?utm_source=test',
          },
        ],
        meta: { fileName: 'http_test_repeat.csv' },
        skipDuplicateCheck: true, // MUST BE IGNORED
      }),
    });
    assert.equal(import2Res.status, 200);
    const import2Data = await import2Res.json();
    assert.equal(import2Data.insertedCount, 0);
    assert.equal(import2Data.duplicatesCount, 1);

    // 2. /api/leads/check-duplicate detects normalized match and returns serialNo
    const chkRes = await fetch(`${baseUrl}/api/leads/check-duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        businessName: 'Summit Roofers',
        phone: '503.555.4411',
      }),
    });
    assert.equal(chkRes.status, 200);
    const chkData = await chkRes.json();
    assert.equal(chkData.isDuplicate, true);
    assert.equal(chkData.classification, 'confirmed');
    assert.ok(chkData.serialNo);

    // 3. /api/leads/bulk cannot insert duplicates
    const bulkRes = await fetch(`${baseUrl}/api/leads/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        leads: [
          { business_name: 'Summit Roofers', phone: '5035554411' },
          { business_name: 'Fresh Paint Pros', phone: '(503) 555-7722' },
        ],
      }),
    });
    assert.equal(bulkRes.status, 200);
    const bulkData = await bulkRes.json();
    assert.equal(bulkData.insertedCount, 1);
    assert.equal(bulkData.duplicatesCount, 1);

    // 4. Duplicate report/cleanup/restore endpoints require authentication
    const unauthReport = await fetch(`${baseUrl}/api/leads/duplicates/report`);
    assert.equal(unauthReport.status, 401);
    const unauthCleanup = await fetch(`${baseUrl}/api/leads/duplicates/cleanup`, { method: 'POST' });
    assert.equal(unauthCleanup.status, 401);
  } finally {
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('6th Sense historical cleanup (3 records -> 1), missing-state same-city detection, normalized keys, and updateDbLead duplicate guard', async () => {
  __resetInMemoryTestState();

  // Seed 3 historical records simulating 6th Sense (IDs 48722, 48726, 48728)
  await createDbLead({
    lead_id: '48722',
    business_name: '6th Sense',
    city: 'Houston',
    phone: '(713) 498-0001', // temporarily distinct to simulate legacy un-deduped rows
    pipeline_stage: 'New Lead',
  });
  await createDbLead({
    lead_id: '48726',
    business_name: '6th Sense',
    city: 'Houston',
    state: 'TX',
    phone: '(713) 498-0002',
    email: 'hello@6thsensehouston.com',
    pipeline_stage: 'New Lead',
  });
  await createDbLead({
    lead_id: '48728',
    business_name: '6th Sense LLC',
    city: 'Houston',
    phone: '(713) 498-0003',
    website: 'https://www.6thsensehouston.com/?utm_source=import',
    pipeline_stage: 'Contacted',
  });

  // Mutate to exact conflicting legacy phone 7134980033 as reported in Neon
  for (const [id, phoneVal] of [
    ['48722', '7134980033'],
    ['48726', '(713) 498-0033'],
    ['48728', '+1 713-498-0033'],
  ] as const) {
    const rec = await getDbLeadById(id);
    assert.ok(rec);
    rec.phone = phoneVal;
    rec.phoneE164 = '+17134980033';
  }

  await addDbLeadSms('48722', {
    phone: '+17134980033',
    message: 'Hi, is this 6th Sense?',
    direction: 'Outbound',
    status: 'SENT',
    externalMessageId: 'sms_6thsense_1',
  });
  await addDbLeadNote('48726', {
    content: 'Verified Houston owner number.',
    activityType: 'Note',
    author: 'System',
  });

  const report = await generateDbDuplicateReport(1);
  assert.equal(report.confirmedDuplicateGroupCount, 1);
  assert.equal(report.totalDuplicateRecordsToRemove, 2);

  const cleanup = await executeDbDuplicateCleanup({ executedBy: 'system-auto-dedup', organizationId: 1 });
  assert.equal(cleanup.removedCount, 2);
  assert.equal(cleanup.uniqueLeadsRetained, 1);

  const remaining = await getDbLeads({});
  assert.equal(remaining.length, 1);
  const kept = remaining[0];
  assert.equal(kept.email, 'hello@6thsensehouston.com');
  assert.equal(kept.website, 'https://www.6thsensehouston.com/?utm_source=import');
  assert.equal(kept.leadStatus, 'Contacted');
  assert.equal((kept.sms || []).length, 1);
  assert.equal((kept.notes || []).length, 1);

  const keys = computeLeadDedupKeys(kept);
  assert.equal(keys.normalizedPhone, 'us:7134980033');
  assert.equal(keys.normalizedDomain, '6thsensehouston.com');
  assert.equal(keys.normalizedNameCity, '6th sense|houston');

  // Same business name + same city WITHOUT state -> caught as possible duplicate
  const sameNameCityCheck = await checkLeadDuplicate({
    businessName: '6th Sense',
    city: 'Houston',
    organizationId: 1,
  });
  assert.equal(sameNameCityCheck.isDuplicate, true);
  assert.equal(sameNameCityCheck.classification, 'possible');

  // updateDbLead blocks editing another lead's phone/website to collide with 6th Sense
  const secondLead: any = await createDbLead({
    lead_id: 'OTHER-BIZ-1',
    business_name: 'Other Houston Builder',
    city: 'Houston',
    phone: '(713) 555-9999',
  });
  await assert.rejects(
    () => updateDbLead(secondLead.id, { phone: '713-498-0033' }),
    (err: any) => err instanceof LeadDuplicateConflictError && err.statusCode === 409
  );
});

test('Simultaneous concurrent requests prevent race-condition duplicates and batchImport reports exact Imported / Skipped / Merged counts', async () => {
  __resetInMemoryTestState();
  const auth = setupTestAuth();
  const { server, baseUrl } = await startTestServer();

  try {
    // 1. Fire 6 simultaneous createDbLead calls + 3 simultaneous batch-import HTTP calls for the same business
    const parallelCreates = Array.from({ length: 6 }, (_, i) =>
      createDbLead({
        lead_id: `RACE-C-${i}`,
        business_name: 'Concurrent Plumbing LLC',
        phone: '(503) 555-3131',
        website: 'https://concurrentplumbing.com',
        city: 'Portland',
        state: 'OR',
      })
    );
    const parallelImports = Array.from({ length: 3 }, (_, i) =>
      fetch(`${baseUrl}/api/leads/batch-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({
          rows: [
            {
              business_name: 'Concurrent Plumbing',
              phone: '+1 503-555-3131',
              website: `http://www.concurrentplumbing.com/?utm_campaign=race${i}`,
              city: 'Portland',
            },
          ],
          meta: { fileName: `race_${i}.csv` },
        }),
      }).then((r) => r.json())
    );

    await Promise.all([...parallelCreates, ...parallelImports]);
    const allAfterRace = await getDbLeads({});
    assert.equal(allAfterRace.length, 1);
    assert.equal(allAfterRace[0].normalizedPhone, 'us:5035553131');
    assert.equal(allAfterRace[0].normalizedDomain, 'concurrentplumbing.com');

    // 2. Non-destructive enrichment & exact Imported / Skipped / Merged breakdown
    await createDbLead({
      lead_id: 'ENRICH-BASE',
      business_name: 'Horizon Solar',
      phone: '(503) 555-6100',
      city: 'Bend',
      state: 'OR',
    });

    const mixedRes = await fetch(`${baseUrl}/api/leads/batch-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        rows: [
          {
            business_name: 'Horizon Solar LLC',
            phone: '5035556100',
            email: 'owner@horizonsolar.com',
            website: 'https://horizonsolar.com',
          },
          {
            business_name: 'Horizon Solar',
            phone: '+1 (503) 555-6100',
          },
          {
            business_name: 'Fresh Crest Builders',
            phone: '(503) 555-6200',
            city: 'Salem',
          },
        ],
        meta: { fileName: 'mixed_enrichment.csv' },
      }),
    });
    assert.equal(mixedRes.status, 200);
    const mixedData = await mixedRes.json();
    assert.equal(mixedData.insertedCount, 1); // Fresh Crest Builders
    assert.equal(mixedData.mergedCount, 1); // Horizon Solar enriched with email + website
    assert.equal(mixedData.skippedCount, 1); // Second Horizon Solar row skipped cleanly
    assert.equal(mixedData.mergedLeads.length, 1);
    assert.equal(mixedData.skippedDuplicates.length, 1);

    const enrichedLead = await getDbLeadById('ENRICH-BASE');
    assert.equal(enrichedLead?.email, 'owner@horizonsolar.com');
    assert.equal(enrichedLead?.website, 'https://horizonsolar.com');
  } finally {
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Re-importing spreadsheet with Niche / Industry backfills missed/generic Lead Category without creating duplicates or overwriting specific categories', async () => {
  __resetInMemoryTestState();

  // 1. Simulate initial import where Lead Category column was not mapped (defaulting to Local Business / General Contractor)
  const initialCsv = [
    'Business Name,Phone,Yelp URL,City,State,Postal Code / ZIP',
    'Everlasting Granite & Marble,7067336140,https://www.yelp.com/biz/everlasting-granite-and-marble-augusta,Augusta,GA,30904',
    'Hometown Threads,7066519668,https://www.yelp.com/biz/hometown-threads-evans,Evans,GA,30809',
  ].join('\n');

  const parsedInitial = parseTextToRawData(initialCsv);
  const initialMappings = parsedInitial.headers.map((col) => {
    const det = detectColumnMapping(col);
    return { rawColumn: col, mappedField: det.field, confidence: det.confidence };
  });
  const initialLeads = convertRowsToLeads(parsedInitial.rows, initialMappings);
  const res1 = await batchImportDbLeads(initialLeads, { fileName: 'initial_no_category.csv', organizationId: 1 });
  assert.equal(res1.insertedCount, 2);

  // Add a 3rd lead that already has an explicit specific category (must NOT be overwritten)
  await createDbLead({
    lead_id: 'EXPLICIT-CAT-1',
    business_name: 'Willie\'s Sewing',
    phone: '9127419521',
    city: 'Savannah',
    state: 'GA',
    niche: 'Custom Bridal Alterations',
  });

  // 2. Re-import the corrected CSV that includes Niche / Industry
  const updatedCsv = [
    'Not Mapped / Do Not Import,Business Name,Phone,Yelp URL,City,State,Postal Code / ZIP,Niche / Industry,GMB Status,Lead ID / License #',
    ',Everlasting Granite & Marble,7067336140,https://www.yelp.com/biz/everlasting-granite-and-marble-augusta,Augusta,GA,30904,Tailors & Alterations,No GMB,Y-144',
    ',Hometown Threads,7066519668,https://www.yelp.com/biz/hometown-threads-evans,Evans,GA,30809,Cobblers / Shoe Repair,No GMB,Y-155',
    ',Willie\'s Sewing,9127419521,https://www.yelp.com/biz/willies-sewing-savannah,Savannah,GA,31404,Tailors & Alterations,No GMB,Y-173',
  ].join('\n');

  const parsedUpdated = parseTextToRawData(updatedCsv);
  const updatedMappings = parsedUpdated.headers.map((col) => {
    const det = detectColumnMapping(col);
    return { rawColumn: col, mappedField: det.field, confidence: det.confidence };
  });
  const nicheMap = updatedMappings.find((m) => m.rawColumn === 'Niche / Industry');
  assert.equal(nicheMap?.mappedField, 'niche');
  assert.equal(nicheMap?.confidence, 0.99);

  const updatedLeadsPayload = convertRowsToLeads(parsedUpdated.rows, updatedMappings);
  const res2 = await batchImportDbLeads(updatedLeadsPayload, { fileName: 'with_categories.csv', organizationId: 1 });

  // Zero duplicates created; all 3 existing leads enriched non-destructively
  assert.equal(res2.insertedCount, 0);
  assert.equal(res2.mergedCount, 3);

  const allLeads = await getDbLeads({});
  assert.equal(allLeads.length, 3);

  const everlasting = allLeads.find((l) => l.businessName === 'Everlasting Granite & Marble');
  const hometown = allLeads.find((l) => l.businessName === 'Hometown Threads');
  const willies = allLeads.find((l) => l.businessName === "Willie's Sewing");

  assert.equal(everlasting?.niche, 'Tailors & Alterations');
  assert.equal(hometown?.niche, 'Cobblers / Shoe Repair');
  // Explicit specific category preserved, while missing yelpUrl backfilled
  assert.equal(willies?.niche, 'Custom Bridal Alterations');
  assert.equal(willies?.yelpUrl, 'https://www.yelp.com/biz/willies-sewing-savannah');
});

test('Upgraded dedup rules: Yelp URL normalization, phone-less Yelp duplicates, DBA prefix matching, and cross-city Google Maps mismatches', async () => {
  __resetInMemoryTestState();

  // 1. Yelp URL normalization across US, UK, and mobile subdomains
  const y1 = normalizeYelpUrlForDedup('https://www.yelp.com/biz/lais-martins-boston?osq=Tailor');
  const y2 = normalizeYelpUrlForDedup('https://m.yelp.co.uk/biz/lais-martins-boston/');
  const yOther = normalizeYelpUrlForDedup('https://www.yelp.com/search?find_desc=tailor');
  assert.equal(y1.valid, true);
  assert.equal(y1.slugKey, 'biz:lais-martins-boston');
  assert.equal(y2.slugKey, y1.slugKey);
  assert.equal(yOther.valid, false);

  // 2. Live intake now blocks phone-less duplicate with matching Yelp URL & DBA duplicate with matching phone
  await createDbLead({
    lead_id: 'YELP-DUP-1',
    business_name: 'Lais Martins',
    phone: 'Not provided',
    city: 'Boston',
    state: 'NY',
    postal_code: '14025',
    niche: 'Tailor/Dressmaker',
    yelp_url: 'https://www.yelp.com/biz/lais-martins-boston',
  });
  const blockedYelp: any = await createDbLead({
    lead_id: 'YELP-DUP-LIVE-BLOCKED',
    business_name: 'Lais Martins',
    phone: 'Not provided',
    city: 'Boston',
    state: 'NY',
    postal_code: '14025',
    niche: 'Zipper Repair',
    yelp_url: 'https://www.yelp.co.uk/biz/lais-martins-boston?utm_source=test',
  });
  assert.equal(blockedYelp._duplicate, true);
  assert.equal(blockedYelp.classification, 'confirmed');

  // Create pre-existing historical phone-less duplicate before Yelp dedup rule existed
  await createDbLead(
    {
      lead_id: 'YELP-DUP-2',
      business_name: 'Lais Martins',
      phone: 'Not provided',
      city: 'Boston',
      state: 'NY',
      postal_code: '14025',
      niche: 'Zipper Repair',
      yelp_url: 'https://www.yelp.com/biz/temp-placeholder-slug',
    },
    undefined,
    { allowPossibleDuplicate: true }
  );
  const liveYelpDup = await getDbLeadById('YELP-DUP-2');
  assert.ok(liveYelpDup);
  liveYelpDup.yelpUrl = 'https://www.yelp.co.uk/biz/lais-martins-boston?utm_source=test';

  // 3. DBA / prefix-variant name match ("One Hour S & H Cleaners" vs "S & H Cleaners") + matching phone
  assert.equal(areBusinessNamesCompatible('One Hour S & H Cleaners', 'S & H Cleaners'), 'similar');
  assert.equal(areBusinessNamesCompatible('Alpha Plumbing', 'Beta Plumbing'), 'different');

  await createDbLead({
    lead_id: 'DBA-1',
    business_name: 'One Hour S & H Cleaners',
    phone: '2814639830',
    city: 'Houston',
    state: 'TX',
  });
  const blockedDba: any = await createDbLead({
    lead_id: 'DBA-LIVE-BLOCKED',
    business_name: 'S & H Cleaners',
    phone: '(281) 463-9830',
    city: 'Houston',
    state: 'TX',
  });
  assert.equal(blockedDba._duplicate, true);
  assert.equal(blockedDba.classification, 'confirmed');

  // Create historical DBA duplicate row
  await createDbLead({
    lead_id: 'DBA-2',
    business_name: 'S & H Cleaners',
    phone: '2814639999',
    city: 'Houston',
    state: 'TX',
  });
  const liveDbaDup = await getDbLeadById('DBA-2');
  assert.ok(liveDbaDup);
  liveDbaDup.phone = '(281) 463-9830';
  liveDbaDup.phoneE164 = '+12814639830';

  // 4. Cross-city Google Maps collision flagged as maps_mismatch with accurate unlink suggestion
  const needleKing = await createDbLead({
    lead_id: 'MAPS-MISMATCH-A',
    business_name: 'Needle King Custom Clothing',
    phone: '(214) 555-8801',
    city: 'Dallas',
    state: 'TX',
    google_maps_url:
      'https://www.google.com/maps/place/Lee+Alterations+%26+Tailoring/@29.705,-95.554,17z/data=!4m6!3m5!1s0x8640c3456789abcd:0x1234567890abcdef',
  });
  const leeAlt = await createDbLead(
    {
      lead_id: 'MAPS-MISMATCH-B',
      business_name: 'Lee Alterations & Tailoring',
      phone: '(713) 555-8802',
      city: 'Houston',
      state: 'TX',
      google_maps_url:
        'https://www.google.com/maps/place/Lee+Alterations+%26+Tailoring/@29.705,-95.554,17z/data=!4m6!3m5!1s0x8640c3456789abcd:0x1234567890abcdef',
    },
    undefined,
    { allowPossibleDuplicate: true }
  );

  const report = await generateDbDuplicateReport(1);
  assert.equal(report.confirmedDuplicateGroupCount, 2);
  assert.equal(report.possibleDuplicatesCount, 1);

  const mapsPair = report.possibleDuplicatesForReview[0];
  assert.equal(mapsPair.conflictKind, 'maps_mismatch');
  const expectedUnlinkSide = mapsPair.leadA.leadId === 'MAPS-MISMATCH-A' ? 'leadA' : 'leadB';
  assert.equal(mapsPair.suggestedMapsUnlinkSide, expectedUnlinkSide); // Needle King doesn't match "Lee Alterations & Tailoring"

  // Cleanup confirmed groups (Lais Martins + S & H Cleaners)
  const cleanupRes = await executeDbDuplicateCleanup({ executedBy: 'test-runner', organizationId: 1 });
  assert.equal(cleanupRes.consolidatedGroupsCount, 2);
  assert.equal(cleanupRes.removedCount, 2);

  // Unlink wrong Maps URL on Needle King -> possible duplicates drops to 0
  const unlinkRes = await unlinkDbMismatchedMapsUrl({
    leadId: Number(needleKing.id),
    executedBy: 'test-runner',
  });
  assert.equal(unlinkRes.success, true);

  const afterUnlink = await generateDbDuplicateReport(1);
  assert.equal(afterUnlink.confirmedDuplicateGroupCount, 0);
  assert.equal(afterUnlink.possibleDuplicatesCount, 0);

  const updatedLee = await getDbLeadById(leeAlt.id);
  assert.ok(updatedLee?.googleMapsUrl?.includes('Lee+Alterations'));
});

test('Manual pair merge + reversible restore (including categories) and persistent possible-pair dismissal + HTTP auth checks', async () => {
  __resetInMemoryTestState();

  const leadA = await createDbLead({
    lead_id: 'PAIR-A',
    business_name: 'Studio One Hair Salon',
    phone: '(716) 555-1001',
    city: 'Buffalo',
    state: 'NY',
    niche: 'Local Business',
  });
  const leadB = await createDbLead(
    {
      lead_id: 'PAIR-B',
      business_name: 'Executive Barber Shop',
      phone: '(716) 555-1001',
      city: 'Buffalo',
      state: 'NY',
      niche: 'Barber Shop',
      email: 'book@execbarber.com',
    },
    undefined,
    { allowPossibleDuplicate: true }
  );
  await addDbLeadNote(leadB.id, { content: 'Existing client referral note', author: 'Sophia' });

  const initialReport = await generateDbDuplicateReport(1);
  assert.equal(initialReport.possibleDuplicatesCount, 1);

  // 1. Dismiss pair -> persists across reports
  const dismissRes = await dismissDbPossibleDuplicatePair({
    leadAId: Number(leadA.id),
    leadBId: Number(leadB.id),
    reason: 'Co-located suites sharing salon reception phone',
    dismissedBy: 'Manager',
    organizationId: 1,
  });
  assert.equal(dismissRes.success, true);

  const reportAfterDismiss = await generateDbDuplicateReport(1);
  assert.equal(reportAfterDismiss.possibleDuplicatesCount, 0);

  // 2. Manual pair merge keeping leadA & merging leadB -> backfills category + preserves notes
  const mergeRes: any = await mergeDbDuplicatePair({
    primaryId: Number(leadA.id),
    duplicateId: Number(leadB.id),
    executedBy: 'Director',
    organizationId: 1,
  });
  assert.equal(mergeRes.success, true);
  assert.equal(mergeRes.removedCount, 1);

  const activeAfterMerge = await getDbLeads({});
  assert.equal(activeAfterMerge.length, 1);
  assert.equal(activeAfterMerge[0].id, leadA.id);
  assert.equal(activeAfterMerge[0].niche, 'Barber Shop');
  assert.equal(activeAfterMerge[0].email, 'book@execbarber.com');

  // 3. Restore manual pair merge batch -> restores both records cleanly
  const restoreRes: any = await restoreDbDuplicateCleanup(mergeRes.batchId, 1);
  assert.equal(restoreRes.success, true);
  assert.equal(restoreRes.restoredLeadsCount, 1);

  const activeAfterRestore = await getDbLeads({});
  assert.equal(activeAfterRestore.length, 2);

  // 4. Verify new endpoints enforce auth (401 without token)
  const { server, baseUrl } = await startTestServer();
  try {
    for (const ep of ['merge-pair', 'dismiss-pair', 'unlink-maps']) {
      const r = await fetch(`${baseUrl}/api/leads/duplicates/${ep}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ primaryId: 1, duplicateId: 2, leadAId: 1, leadBId: 2, leadId: 1 }),
      });
      assert.equal(r.status, 401);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});



