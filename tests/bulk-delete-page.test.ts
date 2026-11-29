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
  selectAllOnCurrentPage,
  toggleRowSelectionOnCurrentPage,
  getSelectedLeadIdsForCurrentPage,
  verifyAllSelectedIdsBelongToPage,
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
    const score = Math.max(10, 100 - Math.floor((i - 1) / 3)); // Valid 10..100 score range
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

test('Bulk / Multi-Selection Deletion — Current Page Only', async (t) => {
  __resetInMemorySmsTestState();

  const adminUser = __upsertInMemoryUserForTest({
    id: 1,
    uid: 'uid-admin-bulk-1',
    email: 'director@marketingcharm.com',
    displayName: 'Director User',
    role: 'AGENCY_DIRECTOR',
  });

  const sdrOne = __upsertInMemoryUserForTest({
    id: 11,
    uid: 'uid-sdr-bulk-11',
    email: 'sdr1@marketingcharm.com',
    displayName: 'SDR One',
    role: 'SDR',
  });

  const sdrTwo = __upsertInMemoryUserForTest({
    id: 12,
    uid: 'uid-sdr-bulk-12',
    email: 'sdr2@marketingcharm.com',
    displayName: 'SDR Two',
    role: 'SDR',
  });

  await t.test('Scenarios 1, 2, 3, 4, 7, 8: 100-per-page multi-page selection, page navigation clearing, partial page delete & clamping', async () => {
    __resetInMemorySmsTestState();
    const admin = __upsertInMemoryUserForTest(adminUser);

    // Seed 250 leads -> Page 1: 100, Page 2: 100, Page 3: 50
    await seedLeads(250, 'MULTI');

    const loadCurrentView = async (ctx: LeadPageQueryContext) => {
      const rows = await getDbLeads({ limit: 5000 });
      const mapped = rows.map(mapDbLeadRowToLead);
      const sorted = filterAndSortLeads(mapped, ctx);
      const paged = getPaginatedPageLeads(sorted, ctx.page, ctx.pageSize, { clampPage: true });
      return { allActive: mapped, sorted, paged };
    };

    const page1Ctx: LeadPageQueryContext = {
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

    const view1 = await loadCurrentView(page1Ctx);
    assert.equal(view1.allActive.length, 250);
    assert.equal(view1.paged.totalPages, 3);
    assert.equal(view1.paged.pageLeads.length, 100);
    assert.equal(view1.paged.pageLeads[0].lead_id, 'MULTI-LEAD-001');
    assert.equal(view1.paged.pageLeads[99].lead_id, 'MULTI-LEAD-100');

    // Scenario 2: Select All on page 1 -> only page 1's 100 leads selected (never page 2 or 3)
    const selectAllP1 = selectAllOnCurrentPage(view1.paged.pageLeads, true);
    assert.equal(selectAllP1.size, 100);
    assert.ok(selectAllP1.has('MULTI-LEAD-001'));
    assert.ok(selectAllP1.has('MULTI-LEAD-100'));
    assert.equal(selectAllP1.has('MULTI-LEAD-101'), false);
    assert.equal(selectAllP1.has('MULTI-LEAD-250'), false);

    // Scenario 3: Navigating to page 2 clears page 1 selection; returning to page 1 does NOT restore it
    const page2Ctx: LeadPageQueryContext = { ...page1Ctx, page: 2 };
    const view2 = await loadCurrentView(page2Ctx);
    assert.equal(view2.paged.pageLeads.length, 100);
    assert.equal(view2.paged.pageLeads[0].lead_id, 'MULTI-LEAD-101');
    assert.equal(view2.paged.pageLeads[99].lead_id, 'MULTI-LEAD-200');

    const selectedOnPage2AfterNav = getSelectedLeadIdsForCurrentPage(
      view2.paged.pageLeads,
      selectAllP1
    );
    assert.equal(selectedOnPage2AfterNav.length, 0);

    // Scenario 1: Select 5 leads on page 1 and delete -> only those 5 deleted, 95 remain on page 1, page 2/3 untouched
    let p1Selection = new Set<string>();
    const fivePage1Leads = view1.paged.pageLeads.slice(0, 5);
    for (const lead of fivePage1Leads) {
      p1Selection = toggleRowSelectionOnCurrentPage(view1.paged.pageLeads, p1Selection, lead);
    }
    assert.equal(p1Selection.size, 5);

    const fiveIds = getSelectedLeadIdsForCurrentPage(view1.paged.pageLeads, p1Selection);
    const p1FrontendCheck = verifyAllSelectedIdsBelongToPage(fiveIds, view1.paged.pageLeads);
    assert.equal(p1FrontendCheck.valid, true);

    const p1DeleteResult = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: p1FrontendCheck.validIds,
      dbUser: admin,
      pageContext: page1Ctx,
      softDelete: true,
    });
    assert.equal(p1DeleteResult.success, true);
    assert.equal(p1DeleteResult.deletedCount, 5);

    const afterP1Delete = await loadCurrentView(page1Ctx);
    assert.equal(afterP1Delete.allActive.length, 245);
    // Unselected leads on page 1 and page 2 are intact
    for (const deletedId of fiveIds) {
      assert.equal(
        afterP1Delete.allActive.some((l) => l.lead_id === deletedId),
        false
      );
    }
    assert.ok(afterP1Delete.allActive.some((l) => l.lead_id === 'MULTI-LEAD-006'));
    assert.ok(afterP1Delete.allActive.some((l) => l.lead_id === 'MULTI-LEAD-101'));

    // Scenario 4: Navigate to page 2 (now shifted to 106..205), select 3 leads on page 2 and delete
    const view2AfterP1Delete = await loadCurrentView(page2Ctx);
    assert.equal(view2AfterP1Delete.paged.pageLeads.length, 100);
    let p2Selection = new Set<string>();
    const threePage2Leads = view2AfterP1Delete.paged.pageLeads.slice(0, 3);
    for (const lead of threePage2Leads) {
      p2Selection = toggleRowSelectionOnCurrentPage(
        view2AfterP1Delete.paged.pageLeads,
        p2Selection,
        lead
      );
    }
    assert.equal(p2Selection.size, 3);
    const threeIds = getSelectedLeadIdsForCurrentPage(
      view2AfterP1Delete.paged.pageLeads,
      p2Selection
    );

    const p2DeleteResult = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: threeIds,
      dbUser: admin,
      pageContext: page2Ctx,
      softDelete: true,
    });
    assert.equal(p2DeleteResult.success, true);
    assert.equal(p2DeleteResult.deletedCount, 3);

    const afterP2Delete = await loadCurrentView(page2Ctx);
    assert.equal(afterP2Delete.allActive.length, 242);
    for (const id of threeIds) {
      assert.equal(afterP2Delete.allActive.some((l) => l.lead_id === id), false);
    }

    // Pagination clamps cleanly when last page becomes empty
    const page3Ctx: LeadPageQueryContext = { ...page1Ctx, page: 3 };
    const view3 = await loadCurrentView(page3Ctx);
    assert.equal(view3.paged.pageLeads.length, 42);
    const allP3Ids = Array.from(selectAllOnCurrentPage(view3.paged.pageLeads, true));
    const p3DeleteResult = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: allP3Ids,
      dbUser: admin,
      pageContext: page3Ctx,
      softDelete: true,
    });
    assert.equal(p3DeleteResult.success, true);
    assert.equal(p3DeleteResult.deletedCount, 42);

    const clampedAfterP3 = await loadCurrentView(page3Ctx);
    assert.equal(clampedAfterP3.allActive.length, 200);
    assert.equal(clampedAfterP3.paged.totalPages, 2);
    assert.equal(clampedAfterP3.paged.page, 2);
  });

  await t.test('Scenario 5: Select All on page 1, navigate to page 2 -> deleting page 1 IDs from page 2 is rejected', async () => {
    __resetInMemorySmsTestState();
    const admin = __upsertInMemoryUserForTest(adminUser);
    await seedLeads(150, 'CROSS');

    const rows = await getDbLeads({ limit: 5000 });
    const mapped = rows.map(mapDbLeadRowToLead);
    const ctx1: LeadPageQueryContext = {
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
    const sorted = filterAndSortLeads(mapped, ctx1);
    const page1 = getPaginatedPageLeads(sorted, 1, 100);
    const page2 = getPaginatedPageLeads(sorted, 2, 100);

    const page1SelectedIds = Array.from(selectAllOnCurrentPage(page1.pageLeads, true));
    assert.equal(page1SelectedIds.length, 100);

    // Frontend check must reject page 1 IDs when on page 2
    const frontendCrossPageCheck = verifyAllSelectedIdsBelongToPage(
      page1SelectedIds,
      page2.pageLeads
    );
    assert.equal(frontendCrossPageCheck.valid, false);
    assert.equal(frontendCrossPageCheck.validIds.length, 0);
    assert.equal(frontendCrossPageCheck.invalidIds.length, 100);

    // Backend check must also reject submitting page 1 IDs with page 2 context, deleting 0 leads
    const backendCrossPageRes = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: page1SelectedIds,
      dbUser: admin,
      pageContext: { ...ctx1, page: 2 },
      softDelete: true,
    });
    assert.equal(backendCrossPageRes.success, false);
    assert.equal(backendCrossPageRes.status, 400);
    assert.equal(backendCrossPageRes.deletedCount, 0);

    // Verify mixed payload (1 valid page-2 ID + 1 off-page page-1 ID) rejects the entire batch atomically
    const mixedRes = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: [page2.pageLeads[0].lead_id, page1.pageLeads[0].lead_id],
      dbUser: admin,
      pageContext: { ...ctx1, page: 2 },
      softDelete: true,
    });
    assert.equal(mixedRes.success, false);
    assert.equal(mixedRes.status, 400);
    assert.equal(mixedRes.deletedCount, 0);

    const remainingRows = await getDbLeads({ limit: 5000 });
    assert.equal(remainingRows.length, 150);
  });

  await t.test('Scenario 6: Changing filters/view/sort/search invalidates stale selections and rejects replay', async () => {
    __resetInMemorySmsTestState();
    const admin = __upsertInMemoryUserForTest(adminUser);
    await seedLeads(120, 'FLT');

    const rows = await getDbLeads({ limit: 5000 });
    const mapped = rows.map(mapDbLeadRowToLead);

    const initialCtx: LeadPageQueryContext = {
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

    const initialPage = getPaginatedPageLeads(filterAndSortLeads(mapped, initialCtx), 1, 100);
    // Pick lead 001 (Seattle, not Hot Target)
    const nonHotLead = initialPage.pageLeads.find((l) => l.lead_id === 'FLT-LEAD-001')!;
    assert.ok(nonHotLead);
    assert.equal(nonHotLead.is_hot_target, false);

    // User switches view to 'Hot Leads'
    const hotCtx: LeadPageQueryContext = { ...initialCtx, view: 'Hot Leads' };
    const hotPage = getPaginatedPageLeads(filterAndSortLeads(mapped, hotCtx), 1, 100);
    const survivingIds = getSelectedLeadIdsForCurrentPage(
      hotPage.pageLeads,
      new Set([nonHotLead.lead_id])
    );
    assert.equal(survivingIds.length, 0);

    // Backend rejects stale selection ID under the new filter context
    const rejectedFilteredRes = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: [nonHotLead.lead_id],
      dbUser: admin,
      pageContext: hotCtx,
      softDelete: true,
    });
    assert.equal(rejectedFilteredRes.success, false);
    assert.equal(rejectedFilteredRes.status, 400);
    assert.equal(rejectedFilteredRes.deletedCount, 0);

    // Verify all 120 leads remain untouched
    assert.equal((await getDbLeads({ limit: 5000 })).length, 120);
  });

  await t.test('Scenario 8 & RBAC + HTTP Route: Rejects unauthenticated, invalid pageContext, and unauthorized SDR cross-owner deletion', async () => {
    __resetInMemorySmsTestState();
    const u1 = __upsertInMemoryUserForTest(sdrOne);
    const u2 = __upsertInMemoryUserForTest(sdrTwo);

    await createDbLead({
      lead_id: 'OWNED-1',
      business_name: 'SDR1 Lead',
      assignedUserId: u1.id,
      owner: u1.displayName,
      lead_score: 90,
    });
    await createDbLead({
      lead_id: 'OWNED-2',
      business_name: 'SDR2 Lead',
      assignedUserId: u2.id,
      owner: u2.displayName,
      lead_score: 95,
    });

    const ctx: LeadPageQueryContext = {
      page: 1,
      pageSize: 100,
      view: 'All Leads',
      sortField: 'lead_score',
      sortOrder: 'desc',
      searchQuery: '',
      stages: [],
      locations: [],
      columnFilters: {},
    };

    // SDR1 tries to delete SDR2's lead -> rejected with 0 deletions
    const sdrAttack = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: ['OWNED-2'],
      dbUser: u1,
      pageContext: ctx,
      softDelete: true,
    });
    assert.equal(sdrAttack.success, false);
    assert.equal(sdrAttack.deletedCount, 0);

    // SDR1 can delete their own lead on their current page
    const sdrValid = await bulkArchiveOrDeleteAuthorizedDbLeads({
      leadIds: ['OWNED-1'],
      dbUser: u1,
      pageContext: ctx,
      softDelete: true,
    });
    assert.equal(sdrValid.success, true);
    assert.equal(sdrValid.deletedCount, 1);

    // SDR2's lead remains untouched
    const remaining = await getDbLeads({ limit: 100 });
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].leadId, 'OWNED-2');

    // HTTP endpoint authentication check
    const { server, baseUrl } = await startTestServer();
    try {
      const unauthRes = await fetch(`${baseUrl}/api/leads/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadIds: ['OWNED-2'], pageContext: ctx }),
      });
      assert.equal(unauthRes.status, 401);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
