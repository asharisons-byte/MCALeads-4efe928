import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  createDbLead,
  getDbLeadById,
} from '../src/db/repository.js';
import {
  __resetMemoryAuditForTest,
  getAuditStore,
} from '../src/db/sprint2Repository.js';
import {
  __resetMemoryBillingForTest,
  __seedMemorySubscriptionForTest,
} from '../src/db/billingRepository.js';
import { __resetMemoryLeadManagementForTest } from '../src/db/leadManagementRepository.js';
import { hasPermission } from '../src/utils/permissions.js';
import {
  leadMatchesSegment,
  matchAssignmentCriteria,
  normalizeLead,
  pickRoundRobin,
  slaDueAtFor,
  slaStateFor,
  validateCustomFieldValue,
  validateSegmentRules,
} from '../src/server/leadManagementService.js';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => server.close(() => resolve()))
        .catch((err) => server.close(() => reject(err)));
    });
    server.on('error', reject);
  });
}

const headersFor = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});
const admin = () => headersFor('test-admin-token');
const org2 = () => headersFor('org2-token');
const sdr = () => headersFor('sdr-token');
const manager = () => headersFor('manager-token');

async function call(base: string, method: string, pathName: string, headers: any, body?: any) {
  const res = await fetch(`${base}${pathName}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = {};
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

/**
 * Org 1: director(1) manager(2) sdr(3) sdr2(4, suspended later in one
 * test via role only) — assignees 2 and 3.
 * Org 2: director(10). Org 5: director(30) on a canceled subscription
 * (plan-gate denial).
 * Leads org 1: Portland OR New Lead (assigned sdr 3), Seattle WA
 * Contacted, Portland OR Proposal Sent. Org 2: one Portland lead.
 */
async function setup() {
  __resetInMemoryTestState();
  __resetMemoryLeadManagementForTest();
  __resetMemoryAuditForTest();
  __resetMemoryBillingForTest();
  setupTestAuth({
    extraUsers: [
      { token: 'manager-token', id: 2, uid: 'uid-lm-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-lm-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'sdr2-token', id: 4, uid: 'uid-lm-sdr2', email: 'sdr2@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-lm-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
      { token: 'org5-token', id: 30, uid: 'uid-lm-org5', email: 'director@org5.test', role: 'AGENCY_DIRECTOR', organizationId: 5 },
    ],
  });
  __seedMemorySubscriptionForTest({
    organizationId: 5, planId: 'starter', status: 'canceled',
  });
  const leadA: any = await createDbLead({
    lead_id: 'LM-A', business_name: 'Alpha Roofing', city: 'Portland', state: 'OR',
    postal_code: '97201', niche: 'Roofing', phone: '(503) 555-0101',
    pipeline_stage: 'New Lead', lead_score: 80, assignedUserId: 3,
  }, undefined, { organizationId: 1 });
  const leadB: any = await createDbLead({
    lead_id: 'LM-B', business_name: 'Beta Plumbing', city: 'Seattle', state: 'WA',
    postal_code: '98101', niche: 'Plumbing', phone: '(206) 555-0102',
    pipeline_stage: 'Contacted', lead_score: 40,
  }, undefined, { organizationId: 1 });
  const leadC: any = await createDbLead({
    lead_id: 'LM-C', business_name: 'Gamma Roofing', city: 'Portland', state: 'OR',
    postal_code: '97202', niche: 'Roofing', phone: '(503) 555-0103',
    pipeline_stage: 'Proposal Sent', lead_score: 65,
  }, undefined, { organizationId: 1 });
  const leadOrg2: any = await createDbLead({
    lead_id: 'LM-ORG2', business_name: 'Other Org Roofing', city: 'Portland', state: 'OR',
    phone: '(503) 555-0199', pipeline_stage: 'New Lead', lead_score: 90,
  }, undefined, { organizationId: 2 });
  return { leadA, leadB, leadC, leadOrg2 };
}

test('MCA-031/032 pure logic: values, segment rules, round-robin, territory, SLA', () => {
  const select = { fieldType: 'select' as const, options: ['Hot', 'Cold'], isRequired: false, label: 'Temp' };
  assert.equal(validateCustomFieldValue(select, 'Hot'), 'Hot');
  assert.throws(() => validateCustomFieldValue(select, 'Warm'), /must be one of/);
  assert.throws(
    () => validateCustomFieldValue({ ...select, isRequired: true }, null),
    /required/
  );
  assert.equal(
    validateCustomFieldValue({ fieldType: 'date', options: [], isRequired: false, label: 'D' }, '2026-02-28'),
    '2026-02-28'
  );
  assert.throws(
    () => validateCustomFieldValue({ fieldType: 'date', options: [], isRequired: false, label: 'D' }, '2026-02-30'),
    /not a real/
  );
  assert.deepEqual(
    validateCustomFieldValue({ fieldType: 'multi_select', options: ['A', 'B'], isRequired: false, label: 'M' }, ['A', 'A', 'B']),
    ['A', 'B']
  );

  assert.throws(() => validateSegmentRules([{ field: 'nope', operator: 'eq', value: 1 }]), /unknown field/);
  assert.throws(() => validateSegmentRules([{ field: 'tag', operator: 'eq', value: 'x' }]), /has/);
  assert.throws(() => validateSegmentRules([{ field: 'city', operator: 'in', value: 'Portland' }]), /list/);

  const lead = normalizeLead({
    id: 1, organizationId: 1, businessName: 'Alpha', city: 'Portland',
    stateRegion: 'OR', postalCode: '97201', niche: 'Roofing',
    leadStatus: 'New Lead', leadScore: 80,
  });
  const ctx = {
    tagKeys: new Set(['vip']),
    customValues: new Map<string, unknown>([['budget', 5000], ['services', ['SEO', 'Ads']]]),
  };
  assert.equal(leadMatchesSegment(lead, [
    { field: 'city', operator: 'eq', value: 'portland' },
    { field: 'tag', operator: 'has', value: 'vip' },
    { field: 'custom:budget', operator: 'gte', value: 1000 },
    { field: 'custom:services', operator: 'contains', value: 'seo' },
  ], 'all', ctx), true);
  assert.equal(leadMatchesSegment(lead, [
    { field: 'city', operator: 'eq', value: 'Seattle' },
    { field: 'lead_score', operator: 'gt', value: 50 },
  ], 'any', ctx), true);
  assert.equal(leadMatchesSegment(lead, [
    { field: 'custom:missing', operator: 'is_not_empty' },
  ], 'all', ctx), false);

  assert.equal(pickRoundRobin([2, 3, 4], new Set([2, 3, 4]), null), 2);
  assert.equal(pickRoundRobin([2, 3, 4], new Set([2, 3, 4]), 2), 3);
  assert.equal(pickRoundRobin([2, 3, 4], new Set([2, 4]), 2), 4); // skips ineligible
  assert.equal(pickRoundRobin([2, 3], new Set(), 2), null);
  assert.equal(matchAssignmentCriteria(lead, { states: ['OR'], postalPrefixes: ['972'] }), true);
  assert.equal(matchAssignmentCriteria(lead, { states: ['WA'] }), false);
  assert.equal(matchAssignmentCriteria(lead, {}), true);

  const stage = { slaHours: 48, isTerminal: false };
  const entered = new Date('2026-12-01T00:00:00Z');
  assert.equal(slaDueAtFor(stage, entered)?.toISOString(), '2026-12-03T00:00:00.000Z');
  assert.equal(slaDueAtFor({ slaHours: 48, isTerminal: true }, entered), null);
  const assignment = { slaDueAt: new Date('2026-12-03T00:00:00Z'), escalatedAt: null };
  assert.equal(slaStateFor(assignment, stage, new Date('2026-12-01T12:00:00Z')).state, 'on_track');
  assert.equal(slaStateFor(assignment, stage, new Date('2026-12-02T20:00:00Z')).state, 'due_soon');
  assert.equal(slaStateFor(assignment, stage, new Date('2026-12-04T00:00:00Z')).state, 'breached');
  assert.equal(
    slaStateFor({ ...assignment, escalatedAt: new Date() }, stage, new Date('2026-12-04T00:00:00Z')).state,
    'escalated'
  );

  // RBAC matrix: leads.manage is director + sales manager only.
  assert.equal(hasPermission('AGENCY_DIRECTOR', 'leads.manage'), true);
  assert.equal(hasPermission('SALES_MANAGER', 'leads.manage'), true);
  assert.equal(hasPermission('SDR', 'leads.manage'), false);
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'leads.manage'), false);
});

test('MCA-031 custom fields + values + tags: CRUD, validation, counts, cross-org 404', async () => {
  const { leadA, leadB } = await setup();
  await withServer(async (base) => {
    const created = await call(base, 'POST', '/api/lead-management/custom-fields', admin(), {
      label: 'Budget', fieldType: 'number', isRequired: true,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.field.key, 'budget');
    const fieldId = created.body.field.id;

    const dup = await call(base, 'POST', '/api/lead-management/custom-fields', admin(), {
      label: 'Budget', fieldType: 'number',
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'CUSTOM_FIELD_KEY_EXISTS');

    // SDR can set values (leads.write) on own lead, not build fields.
    const sdrBuild = await call(base, 'POST', '/api/lead-management/custom-fields', sdr(), {
      label: 'Nope', fieldType: 'text',
    });
    assert.equal(sdrBuild.status, 403);
    const set = await call(base, 'PUT', `/api/lead-management/leads/${leadA.id}/custom-values`, sdr(), {
      values: { budget: 5000 },
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.fields[0].value, 5000);
    assert.equal(set.body.fields[0].missingRequired, false);

    const badValue = await call(base, 'PUT', `/api/lead-management/leads/${leadA.id}/custom-values`, admin(), {
      values: { budget: 'lots' },
    });
    assert.equal(badValue.status, 400);
    const clearRequired = await call(base, 'PUT', `/api/lead-management/leads/${leadA.id}/custom-values`, admin(), {
      values: { budget: null },
    });
    assert.equal(clearRequired.status, 400);

    // SDR cannot see another rep's / unassigned lead values.
    const sdrOther = await call(base, 'GET', `/api/lead-management/leads/${leadB.id}/custom-values`, sdr());
    assert.equal(sdrOther.status, 404);

    const fields = await call(base, 'GET', '/api/lead-management/custom-fields', admin());
    assert.equal(fields.body.fields[0].valueCount, 1);
    assert.equal(fields.body.storeAvailable, true);

    // Hard delete refused while values exist; archive keeps values.
    const hardDelete = await call(base, 'DELETE', `/api/lead-management/custom-fields/${fieldId}?hard=true`, admin());
    assert.equal(hardDelete.status, 409);

    // Tags + assignment + counts.
    const tag = await call(base, 'POST', '/api/lead-management/tags', manager(), { name: 'VIP Client' });
    assert.equal(tag.status, 201, JSON.stringify(tag.body));
    assert.equal(tag.body.tag.slug, 'vip-client');
    const assign = await call(base, 'POST', '/api/lead-management/tags/assign', admin(), {
      leadIds: [leadA.id, leadB.id], tagIds: [tag.body.tag.id], action: 'add',
    });
    assert.equal(assign.body.changed, 2);
    const assignAgain = await call(base, 'POST', '/api/lead-management/tags/assign', admin(), {
      leadIds: [leadA.id], tagIds: [tag.body.tag.id], action: 'add',
    });
    assert.equal(assignAgain.body.changed, 0, 'idempotent re-assign');
    const tags = await call(base, 'GET', '/api/lead-management/tags', admin());
    assert.equal(tags.body.tags[0].leadCount, 2);
    // SDR count scope: only own lead is visible.
    const tagsSdr = await call(base, 'GET', '/api/lead-management/tags', sdr());
    assert.equal(tagsSdr.body.tags[0].leadCount, 1);

    // Cross-org: org2 sees none of org1's fields/tags, ids 404.
    const org2Fields = await call(base, 'GET', '/api/lead-management/custom-fields', org2());
    assert.deepEqual(org2Fields.body.fields, []);
    const org2Patch = await call(base, 'PATCH', `/api/lead-management/custom-fields/${fieldId}`, org2(), { label: 'Hijack' });
    assert.equal(org2Patch.status, 404);
    const org2TagAssign = await call(base, 'POST', '/api/lead-management/tags/assign', org2(), {
      leadIds: [leadA.id], tagIds: [tag.body.tag.id], action: 'add',
    });
    assert.equal(org2TagAssign.status, 404);

    // Audit rows exist for mutations.
    const audit = await getAuditStore().list(1, { limit: 100 });
    const actions = audit.entries.map((e) => e.action);
    assert.ok(actions.includes('lead.custom_field.create'));
    assert.ok(actions.includes('lead.tag.assign'));
  });
});

test('MCA-031 segments/smart lists + saved views: live counts, preview, visibility', async () => {
  const { leadA } = await setup();
  await withServer(async (base) => {
    await call(base, 'POST', '/api/lead-management/custom-fields', admin(), {
      label: 'Budget', fieldType: 'number',
    });
    await call(base, 'PUT', `/api/lead-management/leads/${leadA.id}/custom-values`, admin(), {
      values: { budget: 5000 },
    });
    const tag = await call(base, 'POST', '/api/lead-management/tags', admin(), { name: 'VIP' });
    await call(base, 'POST', '/api/lead-management/tags/assign', admin(), {
      leadIds: [leadA.id], tagIds: [tag.body.tag.id], action: 'add',
    });

    const preview = await call(base, 'POST', '/api/lead-management/segments/evaluate', sdr(), {
      rules: [{ field: 'city', operator: 'eq', value: 'Portland' }],
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.count, 1, 'SDR preview counts only visible leads');

    const segment = await call(base, 'POST', '/api/lead-management/segments', admin(), {
      name: 'Portland roofing, budget known',
      matchType: 'all',
      rules: [
        { field: 'city', operator: 'eq', value: 'Portland' },
        { field: 'niche', operator: 'eq', value: 'Roofing' },
        { field: 'custom:budget', operator: 'is_not_empty' },
        { field: 'tag', operator: 'has', value: 'vip' },
      ],
    });
    assert.equal(segment.status, 201, JSON.stringify(segment.body));
    assert.equal(segment.body.segment.count, 1);
    assert.equal(segment.body.segment.isSmartList, true);

    const list = await call(base, 'GET', '/api/lead-management/segments', admin());
    assert.equal(list.body.segments[0].count, 1);
    assert.equal(list.body.scannedLeads, 3, 'org1 leads only, org2 lead excluded');

    const leads = await call(base, 'GET', `/api/lead-management/segments/${segment.body.segment.id}/leads`, admin());
    assert.equal(leads.body.count, 1);
    assert.equal(leads.body.leads[0].businessName, 'Alpha Roofing');

    // Saved view backed by the segment = smart list; private view hidden from others.
    const view = await call(base, 'POST', '/api/lead-management/views', admin(), {
      name: 'My Portland list', visibility: 'private', segmentId: segment.body.segment.id,
    });
    assert.equal(view.status, 201, JSON.stringify(view.body));
    assert.equal(view.body.view.isSmartList, true);
    const managerViews = await call(base, 'GET', '/api/lead-management/views', manager());
    assert.deepEqual(managerViews.body.views, [], 'private view not visible to manager');
    const orgView = await call(base, 'POST', '/api/lead-management/views', admin(), {
      name: 'Team Portland list', visibility: 'org', segmentId: segment.body.segment.id,
    });
    const managerViews2 = await call(base, 'GET', '/api/lead-management/views', manager());
    assert.equal(managerViews2.body.views.length, 1);
    assert.equal(managerViews2.body.views[0].count, 1);
    const viewLeads = await call(base, 'GET', `/api/lead-management/views/${orgView.body.view.id}/leads`, manager());
    assert.equal(viewLeads.body.count, 1);

    // Cross-org segment id 404s.
    const cross = await call(base, 'GET', `/api/lead-management/segments/${segment.body.segment.id}/leads`, org2());
    assert.equal(cross.status, 404);
  });
});

test('MCA-032 pipelines: default mirrors lead_status, non-default does not rewrite it, SLA + escalation', async () => {
  const { leadA, leadB } = await setup();
  await withServer(async (base) => {
    const listing = await call(base, 'GET', '/api/lead-management/pipelines', admin());
    assert.equal(listing.status, 200, JSON.stringify(listing.body));
    assert.equal(listing.body.storeAvailable, true);
    const def = listing.body.pipelines.find((p: any) => p.isDefault);
    assert.ok(def, 'default pipeline seeded');
    assert.deepEqual(
      def.stages.map((s: any) => s.name),
      ['New Lead', 'Contacted', 'Audit Sent', 'Proposal Sent', 'Won', 'Retainer', 'Fail SMS', 'Archived']
    );
    // Implicit counts from lead_status: New 1, Contacted 1, Proposal 1.
    const countOf = (name: string) => def.stages.find((s: any) => s.name === name).leadCount;
    assert.equal(countOf('New Lead'), 1);
    assert.equal(countOf('Contacted'), 1);
    assert.equal(countOf('Proposal Sent'), 1);
    assert.equal(listing.body.implicitDefaultLeads, 3);

    // Implicit assignment view for an untouched lead.
    const implicit = await call(base, 'GET', `/api/lead-management/leads/${leadA.id}/pipeline`, admin());
    assert.equal(implicit.body.assignment.implicit, true);
    assert.equal(implicit.body.assignment.stageName, 'New Lead');
    assert.equal(implicit.body.assignment.sla.state, 'none');

    // Move inside default pipeline syncs lead_status + starts SLA.
    const contacted = def.stages.find((s: any) => s.name === 'Contacted');
    const moved = await call(base, 'PUT', `/api/lead-management/leads/${leadA.id}/pipeline`, admin(), {
      pipelineId: def.id, stageId: contacted.id,
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.legacyStageSynced, 'Contacted');
    assert.equal(moved.body.assignment.sla.state, 'on_track');
    assert.ok(moved.body.assignment.sla.dueAt);
    const leadAAfter: any = await getDbLeadById(leadA.id);
    assert.equal(leadAAfter.leadStatus, 'Contacted');

    // Second pipeline: assignment there must not rewrite lead_status.
    const custom = await call(base, 'POST', '/api/lead-management/pipelines', manager(), {
      name: 'Onboarding',
      stages: [{ name: 'Kickoff', slaHours: 1 }, { name: 'Live', isTerminal: true }],
    });
    assert.equal(custom.status, 201, JSON.stringify(custom.body));
    const kickoff = custom.body.pipeline.stages[0];
    const movedCustom = await call(base, 'PUT', `/api/lead-management/leads/${leadB.id}/pipeline`, admin(), {
      pipelineId: custom.body.pipeline.id, stageId: kickoff.id,
    });
    assert.equal(movedCustom.body.legacyStageSynced, null);
    const leadBAfter: any = await getDbLeadById(leadB.id);
    assert.equal(leadBAfter.leadStatus, 'Contacted', 'non-default move leaves lead_status alone');

    // Board counts: default now New 0 / Contacted 1 (A explicit) / Proposal 1 (C implicit); B left default.
    const board = await call(base, 'GET', `/api/lead-management/pipelines/${def.id}/board`, admin());
    const boardCount = (name: string) =>
      board.body.columns.find((c: any) => c.stage.name === name).count;
    assert.equal(boardCount('New Lead'), 0);
    assert.equal(boardCount('Contacted'), 1);
    assert.equal(boardCount('Proposal Sent'), 1);
    assert.equal(board.body.totalLeads, 2);

    // Stage reorder + delete guard.
    const stages = custom.body.pipeline.stages;
    const reordered = await call(base, 'POST', `/api/lead-management/pipelines/${custom.body.pipeline.id}/stages/reorder`, admin(), {
      stageIds: [stages[1].id, stages[0].id],
    });
    assert.equal(reordered.status, 200, JSON.stringify(reordered.body));
    assert.equal(reordered.body.stages[0].name, 'Live');
    const deleteInUse = await call(base, 'DELETE',
      `/api/lead-management/pipelines/${custom.body.pipeline.id}/stages/${kickoff.id}`, admin());
    assert.equal(deleteInUse.status, 409);
    assert.equal(deleteInUse.body.code, 'STAGE_IN_USE');

    // SLA list + escalation: force breach by shrinking stage SLA is not
    // retroactive, so move B again after backdating via a 1h stage and
    // escalate with the service clock through a second move + sweep is
    // not breached yet; assert sweep is a no-op and honest.
    const sla = await call(base, 'GET', '/api/lead-management/sla', admin());
    assert.equal(sla.body.items.length, 2);
    const sweep = await call(base, 'POST', '/api/lead-management/sla/escalate', admin(), {});
    assert.equal(sweep.body.escalatedCount, 0);
    assert.equal(sweep.body.notificationSent, false);

    // Default pipeline cannot be deleted/archived; cross-org 404.
    const deleteDefault = await call(base, 'DELETE', `/api/lead-management/pipelines/${def.id}`, admin());
    assert.equal(deleteDefault.status, 409);
    const crossBoard = await call(base, 'GET', `/api/lead-management/pipelines/${def.id}/board`, org2());
    assert.equal(crossBoard.status, 404);
    const org2Pipelines = await call(base, 'GET', '/api/lead-management/pipelines', org2());
    assert.equal(org2Pipelines.body.pipelines.length, 1, 'org2 gets only its own default');
    assert.notEqual(org2Pipelines.body.pipelines[0].id, def.id);
  });
});

test('MCA-032 SLA breach escalation flags once per 24h (service clock)', async () => {
  const { leadA } = await setup();
  const {
    assignLeadToPipeline,
    escalateSlaBreaches,
    listPipelinesWithStages,
    listSlaAssignments,
  } = await import('../src/server/leadManagementService.js');
  const actor = { userId: 1, email: 'admin@mcaleads.test', role: 'AGENCY_DIRECTOR' };
  const listing = await listPipelinesWithStages(1, actor);
  const def = listing.pipelines.find((p: any) => p.isDefault)!;
  const newLeadStage = def.stages.find((s: any) => s.name === 'New Lead')!;
  await assignLeadToPipeline(1, actor, {}, leadA.id, {
    pipelineId: def.id, stageId: newLeadStage.id,
  });
  const afterSla = new Date(Date.now() + 49 * 3_600_000); // New Lead SLA is 48h
  const breached = await listSlaAssignments(1, actor, { state: 'breached', now: afterSla });
  assert.equal(breached.items.length, 1);
  const first = await escalateSlaBreaches(1, actor, {}, afterSla);
  assert.equal(first.escalatedCount, 1);
  assert.equal(first.escalated[0].escalationLevel, 1);
  assert.equal(first.notificationSent, false);
  const second = await escalateSlaBreaches(1, actor, {}, new Date(afterSla.getTime() + 3_600_000));
  assert.equal(second.escalatedCount, 0, 'no re-escalation within 24h');
  assert.equal(second.alreadyEscalated, 1);
  const third = await escalateSlaBreaches(1, actor, {}, new Date(afterSla.getTime() + 25 * 3_600_000));
  assert.equal(third.escalatedCount, 1);
  assert.equal(third.escalated[0].escalationLevel, 2);
});

test('MCA-032 assignment rules: territory priority, round-robin rotation, dry-run, cross-org assignee rejected', async () => {
  const { leadA, leadB, leadC } = await setup();
  await withServer(async (base) => {
    // Territory rule for WA -> manager(2); round-robin fallback -> 3,4.
    const territory = await call(base, 'POST', '/api/lead-management/assignment-rules', admin(), {
      name: 'WA territory', ruleType: 'territory', priority: 10,
      matchCriteria: { states: ['WA'] }, assigneeUserIds: [2],
    });
    assert.equal(territory.status, 201, JSON.stringify(territory.body));
    const roundRobin = await call(base, 'POST', '/api/lead-management/assignment-rules', admin(), {
      name: 'Everyone else', ruleType: 'round_robin', priority: 20,
      assigneeUserIds: [3, 4],
    });
    assert.equal(roundRobin.status, 201, JSON.stringify(roundRobin.body));

    const foreign = await call(base, 'POST', '/api/lead-management/assignment-rules', admin(), {
      name: 'Foreign assignee', ruleType: 'round_robin', assigneeUserIds: [10],
    });
    assert.equal(foreign.status, 400, 'org2 user cannot be an org1 assignee');

    const dry = await call(base, 'POST', '/api/lead-management/assignment-rules/apply', admin(), {
      leadIds: [leadA.id, leadB.id, leadC.id], dryRun: true,
    });
    assert.equal(dry.body.assignedCount, 3);
    assert.deepEqual(
      dry.body.results.map((r: any) => r.assignedUserId),
      [3, 2, 4],
      'A round-robin first, B territory, C round-robin next'
    );
    const leadAAfterDry: any = await getDbLeadById(leadA.id);
    assert.equal(Number(leadAAfterDry.assignedUserId), 3, 'dry run persisted nothing (A was already 3)');
    const rulesAfterDry = await call(base, 'GET', '/api/lead-management/assignment-rules', admin());
    assert.equal(
      rulesAfterDry.body.rules.find((r: any) => r.id === roundRobin.body.rule.id).lastAssignedUserId,
      null,
      'dry run does not move the cursor'
    );

    const applied = await call(base, 'POST', '/api/lead-management/assignment-rules/apply', admin(), {
      leadIds: [leadA.id, leadB.id, leadC.id],
    });
    assert.deepEqual(applied.body.results.map((r: any) => r.assignedUserId), [3, 2, 4]);
    const leadCAfter: any = await getDbLeadById(leadC.id);
    assert.equal(Number(leadCAfter.assignedUserId), 4);
    const leadBAfter: any = await getDbLeadById(leadB.id);
    assert.equal(Number(leadBAfter.assignedUserId), 2);

    // Cursor persisted: next round-robin lead goes back to 3.
    const again = await call(base, 'POST', '/api/lead-management/assignment-rules/apply', admin(), {
      leadIds: [leadC.id],
    });
    assert.equal(again.body.results[0].assignedUserId, 3);

    // SDR cannot build rules; cross-org apply 404s on the lead.
    const sdrBuild = await call(base, 'POST', '/api/lead-management/assignment-rules', sdr(), {
      name: 'Nope', ruleType: 'round_robin', assigneeUserIds: [3],
    });
    assert.equal(sdrBuild.status, 403);
  });
});

test('MCA-031/032 plan gate: canceled subscription mutations 402, reads still work', async () => {
  await setup();
  await withServer(async (base) => {
    const org5 = headersFor('org5-token');
    const read = await call(base, 'GET', '/api/lead-management/tags', org5);
    assert.equal(read.status, 200, 'own-data reads are never plan-gated');
    const mutate = await call(base, 'POST', '/api/lead-management/tags', org5, { name: 'Blocked' });
    assert.equal(mutate.status, 402);
    assert.equal(mutate.body.code, 'SUBSCRIPTION_INACTIVE');
    const audit = await getAuditStore().list(5, { limit: 20 });
    assert.ok(audit.entries.some((e) => e.action === 'billing.plan_gate' && e.outcome === 'denied'));
  });
});

test('MCA-031/032 migration 0012: additive, org NOT NULL + FORCE RLS on every new table', () => {
  const sqlText = fs.readFileSync(
    path.join(process.cwd(), 'drizzle/0012_sprint4_lead_management.sql'),
    'utf8'
  );
  const tables = [
    'custom_field_definitions', 'lead_custom_field_values', 'lead_tags',
    'lead_tag_assignments', 'lead_segments', 'lead_saved_views', 'pipelines',
    'pipeline_stages', 'lead_pipeline_assignments', 'assignment_rules',
    // Batch B (MCA-033/034) appended to the same migration file.
    'lead_import_runs', 'lead_contact_verifications',
    'lead_enrichments', 'lead_merge_records',
    // Batch C (MCA-035/039/046) appended to the same migration file.
    'call_recordings', 'org_sender_assignments', 'campaigns',
    'campaign_recipients', 'email_consents', 'email_suppressions',
    'email_send_attempts',
  ];
  for (const table of tables) {
    assert.match(sqlText, new RegExp(`CREATE TABLE IF NOT EXISTS "${table}"`), table);
    assert.match(sqlText, new RegExp(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`), table);
  }
  assert.equal((sqlText.match(/CREATE POLICY "tenant_isolation"/g) || []).length, tables.length);
  assert.equal((sqlText.match(/"organization_id" integer NOT NULL/g) || []).length, tables.length);
  assert.equal(/\bDROP TABLE\b/i.test(sqlText), false);
  assert.equal(/\bDELETE FROM\b/i.test(sqlText), false);
});
