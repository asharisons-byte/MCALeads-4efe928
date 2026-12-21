import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  getDbLeadById,
  getDbActivities,
  bulkUpdateDbLeadStage,
} from '../src/db/repository.js';

test('stage change Contacted -> Proposal Sent carries organizationId (single + bulk, cross-org blocked)', async () => {
  __resetInMemorySmsTestState();
  const admin = __upsertInMemoryUserForTest({
    id: 31, uid: 'uid-stage-org-admin', email: 'org-admin@example.com',
    displayName: 'Org Admin', role: 'AGENCY_DIRECTOR', organizationId: 7,
  } as any);
  let n = 100;
  const mk = async (id: string, org: number) => createDbLead({
    lead_id: id, business_name: `Biz ${id}`, phone: `(503) 555-0${n++}`,
    pipeline_stage: 'Contacted',
  } as any, undefined, { organizationId: org } as any) as Promise<any>;
  const a = await mk('ORG-A', 7);
  const b = await mk('ORG-B', 7);
  const c = await mk('ORG-C', 7);
  const other = await mk('ORG-OTHER', 8);

  // Single (same endpoint/function, one id)
  const single = await bulkUpdateDbLeadStage({ leadIds: [a.leadId], stage: 'Proposal Sent', dbUser: admin as any });
  assert.equal(single.success, true, JSON.stringify(single));
  assert.equal(single.updatedCount, 1);

  // Bulk incl. cross-org attempt
  const bulk = await bulkUpdateDbLeadStage({
    leadIds: [b.leadId, c.leadId, other.leadId], stage: 'Proposal Sent', dbUser: admin as any,
  });
  assert.equal(bulk.updatedCount, 2, JSON.stringify(bulk));
  assert.deepEqual(bulk.unauthorizedIds, ['ORG-OTHER']);

  for (const id of ['ORG-A', 'ORG-B', 'ORG-C']) {
    const lead: any = await getDbLeadById(id);
    assert.equal(lead.leadStatus, 'Proposal Sent');
    assert.equal(lead.statusHistory[0].previousStatus, 'Contacted');
    assert.equal(lead.statusHistory[0].newStatus, 'Proposal Sent');
    assert.equal(lead.statusHistory[0].organizationId, 7, `${id} history org`);
  }
  const otherAfter: any = await getDbLeadById('ORG-OTHER');
  assert.equal(otherAfter.leadStatus, 'Contacted');

  const acts: any[] = await getDbActivities(50);
  const stageActs = acts.filter((x) => x.activityType === 'stage_changed');
  assert.equal(stageActs.length, 3);
  for (const act of stageActs) assert.equal(act.organizationId, 7, 'activity org');
});

test('DB insert payloads include organizationId (bulk-stage + no-reply archive) and route logs sanitized pg error', () => {
  const repo = fs.readFileSync(new URL('../src/db/repository.ts', import.meta.url), 'utf8');
  const bulk = repo.slice(repo.indexOf('export async function bulkUpdateDbLeadStage'));
  const bulkFn = bulk.slice(0, bulk.indexOf('\nexport ', 10));
  assert.match(bulkFn, /changedHistoryRows[\s\S]*?organizationId:/);
  assert.match(bulkFn, /changedActivityRows[\s\S]*?organizationId:/);
  const noReply = fs.readFileSync(new URL('../src/db/noReplyArchiveRepository.ts', import.meta.url), 'utf8');
  assert.match(noReply, /historyValues\.push\(\{\s*organizationId:/);
  assert.match(noReply, /activityValues\.push\(\{\s*organizationId: Number\(/);
  const routes = fs.readFileSync(new URL('../src/routes/databaseRoutes.ts', import.meta.url), 'utf8');
  assert.match(routes, /POST \/leads\/bulk-stage error:', formatSmsPersistErrorForLog\(err\)/);
});
