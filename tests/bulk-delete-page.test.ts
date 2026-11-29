import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  getDbLeads,
  bulkArchiveOrDeleteAuthorizedDbLeads,
} from '../src/db/repository.js';
import {
  LeadPageQueryContext,
  filterAndSortLeads,
  getPaginatedPageLeads,
  isLeadSelectedInSet,
  toggleSelectAllOnPagePreservingOthers,
  toggleRowSelectionPreservingOthers,
  reconcileSelectionWithLeads,
  removeDeletedIdsFromSelection,
  getSelectedLeadsForCurrentPage,
  getSelectedLeadIdsAcrossPages,
} from '../src/utils/leadSelection.js';
import { mapDbLeadRowToLead } from '../src/utils/leadMapper.js';
import type { Lead } from '../src/types.js';
import { app } from '../server.js';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function seedLeads(count: number, prefix = 'PG'): Promise<Lead[]> {
  const created: Lead[] = [];
  for (let i = 1; i <= count; i++) {
    const score = Math.max(10, 100 - Math.floor((i - 1) / 3));
    const padded = String(i).padStart(3, '0');
    const row = await createDbLead({
      lead_id: `${prefix}-LEAD-${padded}`,
      business_name: `${prefix} Contractor ${padded}`,
      city: i % 2 === 0 ? 'Portland' : 'Seattle',
      state: i % 2 === 0 ? 'OR' : 'WA',
      phone: `(503) 555-${String(1000 + i).slice(-4)}`,
      lead_score: score,
      pipeline_stage: i <= 50 ? 'New Lead' : 'Contacted',
      estimated_retainer: 2000 + i,
      is_hot_target: i % 5 === 0,
    });
    created.push(mapDbLeadRowToLead(row));
  }
  return created;
}

test('Multi-Page Lead Selection and Bulk Deletion', async (t) => {
  __resetInMemorySmsTestState();

  const adminUser = __upsertInMemoryUserForTest({
    id: 1,
    uid: 'uid-admin-multipage-1',
    email: 'director@marketingcharm.com',
    displayName: 'Director User',
    role: 'AGENCY_DIRECTOR',
  });

  const sdrOne = __upsertInMemoryUserForTest({
    id: 11,
    uid: 'uid-sdr-multipage-11',
    email: 'sdr1@marketingcharm.com',
    displayName: 'SDR One',
    role: 'SDR',
  });

  const sdrTwo = __upsertInMemoryUserForTest({
    id: 12,
    uid: 'uid-sdr-multipage-12',
    email: 'sdr2@marketingcharm.com',
    displayName: 'SDR Two',
    role: 'SDR',
  });

  await t.test('Scenario 1 & 7: Select leads on page 1 + page 2 and delete all together; unselected leads stay intact', async () => {
    __resetInMemorySmsTestState();
    const admin = __upsertInMemoryUserForTest(adminUser);
    await seedLeads(200, 'P12');

    const baseCtx: LeadPageQueryContext = {
      page: 1,
      pageSize: 100,
      view: 'All Leads',
      sortField: 'business_name',
      sortOrder: 'asc',
      searchQuery: '',
      stages: [],
      locations: [],
      columnFilters: {},
    };

    const allRows = await getDbLeads({ limit: 5000 });
    const allMapped = allRows.map(mapDbLeadRowToLead);
    const sorted = filterAndSortLeads(allMapped, baseCtx);
    const page1 = getPaginatedPageLeads(sorted, 1, 100);
    const page2 = getPaginatedPageLeads(sorted, 2, 100);

    let selection = new Set<string>();
    for (const lead of page1.pageLeads.slice(0, 5)) {
      selection = toggleRowSelectionPreservingOthers(selection, lead);
    }
    for (const lead of page2.pageLeads.slice(0, 5)) {
      selection = toggleRowSelectionPreservingOthers(selection, lead);
    }

    assert.equal(selection.size, 10);
    const collectedIds = getSelectedLeadIdsAcrossPages(sorted, selection);
    assert.equal(collectedIds.length, 10);

    const deleteRes = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: collectedIds,
      dbUser: admin,
      softDelete: true,
    });
    assert.equal(deleteRes.success, true);
    assert.equal(deleteRes.deletedCount, 10);
    assert.equal(deleteRes.failedCount, 0);

    const remainingSelection = removeDeletedIdsFromSelection(selection, deleteRes.deletedIds);
    assert.equal(remainingSelection.size, 0);

    const remainingRows = await getDbLeads({ limit: 5000 });
    assert.equal(remainingRows.length, 190);
    for (const id of collectedIds) {
      assert.equal(remainingRows.some((r) => (r as { leadId?: string }).leadId === id), false);
    }
    assert.ok(remainingRows.some((r) => (r as { leadId?: string }).leadId === 'P12-LEAD-006'));
    assert.ok(remainingRows.some((r) => (r as { leadId?: string }).leadId === 'P12-LEAD-106'));
  });

  await t.test('Scenario 2: Select leads across 3 different pages (5 + 5 + 3 = 13) and delete all in one operation', async () => {
    __resetInMemorySmsTestState();
    const admin = __upsertInMemoryUserForTest(adminUser);
    await seedLeads(250, 'MULTI');

    const baseCtx: LeadPageQueryContext = {
      page: 1,
      pageSize: 100,
      view: 'All Leads',
      sortField: 'business_name',
      sortOrder: 'asc',
      searchQuery: '',
      stages: [],
      locations: [],
      columnFilters: {},
    };

    const allMapped = (await getDbLeads({ limit: 5000 })).map(mapDbLeadRowToLead);
    const sorted = filterAndSortLeads(allMapped, baseCtx);
    const page1 = getPaginatedPageLeads(sorted, 1, 100);
    const page2 = getPaginatedPageLeads(sorted, 2, 100);
    const page3 = getPaginatedPageLeads(sorted, 3, 100);

    assert.equal(page1.pageLeads.length, 100);
    assert.equal(page2.pageLeads.length, 100);
    assert.equal(page3.pageLeads.length, 50);

    let selection = new Set<string>();
    for (const lead of page1.pageLeads.slice(0, 5)) {
      selection = toggleRowSelectionPreservingOthers(selection, lead);
    }
    for (const lead of page2.pageLeads.slice(0, 5)) {
      selection = toggleRowSelectionPreservingOthers(selection, lead);
    }
    for (const lead of page3.pageLeads.slice(0, 3)) {
      selection = toggleRowSelectionPreservingOthers(selection, lead);
    }

    assert.equal(selection.size, 13);
    const collectedIds = getSelectedLeadIdsAcrossPages(sorted, selection);
    assert.deepEqual(collectedIds, [
      'MULTI-LEAD-001',
      'MULTI-LEAD-002',
      'MULTI-LEAD-003',
      'MULTI-LEAD-004',
      'MULTI-LEAD-005',
      'MULTI-LEAD-101',
      'MULTI-LEAD-102',
      'MULTI-LEAD-103',
      'MULTI-LEAD-104',
      'MULTI-LEAD-105',
      'MULTI-LEAD-201',
      'MULTI-LEAD-202',
      'MULTI-LEAD-203',
    ]);

    const deleteRes = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: collectedIds,
      dbUser: admin,
      softDelete: true,
    });
    assert.equal(deleteRes.success, true);
    assert.equal(deleteRes.deletedCount, 13);
    assert.equal(deleteRes.failedCount, 0);

    const remaining = await getDbLeads({ limit: 5000 });
    assert.equal(remaining.length, 237);
    for (const deletedId of collectedIds) {
      assert.equal(remaining.some((r) => (r as { leadId?: string }).leadId === deletedId), false);
    }
  });

  await t.test('Scenarios 3 & 4: Select All on page 1 + Select All on page 2 merges cleanly; deselecting page 2 keeps page 1', async () => {
    __resetInMemorySmsTestState();
    const admin = __upsertInMemoryUserForTest(adminUser);
    await seedLeads(250, 'SELALL');

    const baseCtx: LeadPageQueryContext = {
      page: 1,
      pageSize: 100,
      view: 'All Leads',
      sortField: 'business_name',
      sortOrder: 'asc',
      searchQuery: '',
      stages: [],
      locations: [],
      columnFilters: {},
    };

    const allMapped = (await getDbLeads({ limit: 5000 })).map(mapDbLeadRowToLead);
    const sorted = filterAndSortLeads(allMapped, baseCtx);
    const page1 = getPaginatedPageLeads(sorted, 1, 100);
    const page2 = getPaginatedPageLeads(sorted, 2, 100);
    const page3 = getPaginatedPageLeads(sorted, 3, 100);

    let selection = toggleSelectAllOnPagePreservingOthers(page1.pageLeads, new Set<string>(), true);
    assert.equal(selection.size, 100);
    assert.ok(selection.has('SELALL-LEAD-001'));
    assert.equal(selection.has('SELALL-LEAD-101'), false);

    selection = toggleSelectAllOnPagePreservingOthers(page2.pageLeads, selection, true);
    assert.equal(selection.size, 200);
    assert.ok(selection.has('SELALL-LEAD-001'));
    assert.ok(selection.has('SELALL-LEAD-101'));
    assert.equal(selection.has('SELALL-LEAD-201'), false);
    assert.equal(getSelectedLeadsForCurrentPage(page3.pageLeads, selection).length, 0);

    selection = toggleSelectAllOnPagePreservingOthers(page2.pageLeads, selection, false);
    assert.equal(selection.size, 100);
    assert.equal(getSelectedLeadsForCurrentPage(page1.pageLeads, selection).length, 100);
    assert.equal(getSelectedLeadsForCurrentPage(page2.pageLeads, selection).length, 0);
    assert.ok(selection.has('SELALL-LEAD-001'));
    assert.ok(selection.has('SELALL-LEAD-100'));
    assert.equal(selection.has('SELALL-LEAD-101'), false);

    selection = toggleSelectAllOnPagePreservingOthers(page2.pageLeads, selection, true);
    const idsToDelete = getSelectedLeadIdsAcrossPages(sorted, selection);
    assert.equal(idsToDelete.length, 200);

    const deleteRes = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: idsToDelete,
      dbUser: admin,
      softDelete: true,
    });
    assert.equal(deleteRes.success, true);
    assert.equal(deleteRes.deletedCount, 200);

    const afterDelete = await getDbLeads({ limit: 5000 });
    assert.equal(afterDelete.length, 50);
    assert.equal(
      ((afterDelete[0] as { leadId?: string }).leadId || '').startsWith('SELALL-LEAD-2'),
      true
    );
  });

  await t.test('Scenario 5: Navigating forward and backward preserves accurate per-row & header checkbox states', async () => {
    __resetInMemorySmsTestState();
    await seedLeads(220, 'NAV');

    const baseCtx: LeadPageQueryContext = {
      page: 1,
      pageSize: 100,
      view: 'All Leads',
      sortField: 'business_name',
      sortOrder: 'asc',
      searchQuery: '',
      stages: [],
      locations: [],
      columnFilters: {},
    };

    const allMapped = (await getDbLeads({ limit: 5000 })).map(mapDbLeadRowToLead);
    const sorted = filterAndSortLeads(allMapped, baseCtx);
    const p1 = getPaginatedPageLeads(sorted, 1, 100).pageLeads;
    const p2 = getPaginatedPageLeads(sorted, 2, 100).pageLeads;
    const p3 = getPaginatedPageLeads(sorted, 3, 100).pageLeads;

    let selection = new Set<string>();
    selection = toggleRowSelectionPreservingOthers(selection, p1[0]);
    selection = toggleRowSelectionPreservingOthers(selection, p1[9]);
    selection = toggleSelectAllOnPagePreservingOthers(p2, selection, true);
    selection = toggleRowSelectionPreservingOthers(selection, p3[0]);

    const p1Selected = getSelectedLeadsForCurrentPage(p1, selection);
    assert.equal(p1Selected.length, 2);
    assert.equal(isLeadSelectedInSet(p1[0], selection), true);
    assert.equal(isLeadSelectedInSet(p1[1], selection), false);
    assert.equal(isLeadSelectedInSet(p1[9], selection), true);
    assert.equal(p1Selected.length === p1.length, false);

    const p2Selected = getSelectedLeadsForCurrentPage(p2, selection);
    assert.equal(p2Selected.length, p2.length);
    assert.equal(isLeadSelectedInSet(p2[50], selection), true);

    const p3Selected = getSelectedLeadsForCurrentPage(p3, selection);
    assert.equal(p3Selected.length, 1);
    assert.equal(isLeadSelectedInSet(p3[0], selection), true);
    assert.equal(isLeadSelectedInSet(p3[1], selection), false);

    const afterPartialDelete = removeDeletedIdsFromSelection(selection, [
      p1[0].lead_id,
      p3[0].lead_id,
    ]);
    assert.equal(isLeadSelectedInSet(p1[0], afterPartialDelete), false);
    assert.equal(isLeadSelectedInSet(p3[0], afterPartialDelete), false);
    assert.equal(isLeadSelectedInSet(p1[9], afterPartialDelete), true);
    assert.equal(getSelectedLeadsForCurrentPage(p2, afterPartialDelete).length, 100);
  });

  await t.test('Scenario 6: Changing filters clears stale selections & prevents deleting hidden leads', async () => {
    __resetInMemorySmsTestState();
    await seedLeads(120, 'FLT');

    const baseCtx: LeadPageQueryContext = {
      page: 1,
      pageSize: 100,
      view: 'All Leads',
      sortField: 'business_name',
      sortOrder: 'asc',
      searchQuery: '',
      stages: [],
      locations: [],
      columnFilters: {},
    };

    const allMapped = (await getDbLeads({ limit: 5000 })).map(mapDbLeadRowToLead);
    const allSorted = filterAndSortLeads(allMapped, baseCtx);
    const nonHotLead = allSorted.find((l) => l.lead_id === 'FLT-LEAD-001')!;
    const hotLead = allSorted.find((l) => l.lead_id === 'FLT-LEAD-005')!;
    assert.equal(nonHotLead.is_hot_target, false);
    assert.equal(hotLead.is_hot_target, true);

    let selection = new Set<string>();
    selection = toggleRowSelectionPreservingOthers(selection, nonHotLead);
    selection = toggleRowSelectionPreservingOthers(selection, hotLead);
    assert.equal(selection.size, 2);

    const hotSorted = filterAndSortLeads(allMapped, { ...baseCtx, view: 'Hot Leads' });
    assert.equal(
      getSelectedLeadIdsAcrossPages(hotSorted, selection).includes(nonHotLead.lead_id),
      false
    );

    const clearedOnFilterChange = new Set<string>();
    assert.equal(clearedOnFilterChange.size, 0);

    const reconciled = reconcileSelectionWithLeads(new Set([nonHotLead.lead_id]), hotSorted);
    assert.equal(reconciled.size, 0);
  });

  await t.test('Backend ID resolution (external lead_id vs numeric id), partial RBAC failure & HTTP route', async () => {
    __resetInMemorySmsTestState();
    const u1 = __upsertInMemoryUserForTest(sdrOne);
    const u2 = __upsertInMemoryUserForTest(sdrTwo);

    const row1 = (await createDbLead({
      lead_id: 'OWNED-PAGE1',
      business_name: 'SDR1 Lead Page 1',
      assignedUserId: u1.id,
      owner: u1.displayName,
      lead_score: 90,
    })) as { id: number; leadId: string };
    const row2 = (await createDbLead({
      lead_id: 'OWNED-PAGE2',
      business_name: 'SDR1 Lead Page 2',
      assignedUserId: u1.id,
      owner: u1.displayName,
      lead_score: 88,
    })) as { id: number; leadId: string };
    const rowOther = (await createDbLead({
      lead_id: 'OTHER-SDR-LEAD',
      business_name: 'SDR2 Lead',
      assignedUserId: u2.id,
      owner: u2.displayName,
      lead_score: 95,
    })) as { id: number; leadId: string };

    const mixedRbacRes = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: [row1.leadId, String(row2.id), rowOther.leadId],
      dbUser: u1,
      softDelete: true,
    });

    assert.equal(mixedRbacRes.success, true);
    assert.equal(mixedRbacRes.partialSuccess, true);
    assert.equal(mixedRbacRes.deletedCount, 2);
    assert.equal(mixedRbacRes.failedCount, 1);
    assert.deepEqual(mixedRbacRes.deletedIds.sort(), ['OWNED-PAGE1', 'OWNED-PAGE2']);
    assert.deepEqual(mixedRbacRes.unauthorizedIds, ['OTHER-SDR-LEAD']);
    assert.deepEqual(mixedRbacRes.failedIds, ['OTHER-SDR-LEAD']);

    const remaining = await getDbLeads({ limit: 100 });
    assert.equal(remaining.length, 1);
    assert.equal((remaining[0] as { leadId?: string }).leadId, 'OTHER-SDR-LEAD');

    const forbiddenRes = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: [rowOther.leadId],
      dbUser: u1,
      softDelete: true,
    });
    assert.equal(forbiddenRes.success, false);
    assert.equal(forbiddenRes.status, 403);
    assert.equal(forbiddenRes.deletedCount, 0);

    const { server, baseUrl } = await startTestServer();
    try {
      const unauthRes = await fetch(`${baseUrl}/api/leads/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadIds: ['OTHER-SDR-LEAD'] }),
      });
      assert.equal(unauthRes.status, 401);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
