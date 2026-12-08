import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  getDbLeads,
  getDbLeadById,
  archiveOrDeleteDbLead,
  bulkUpdateDbLeadStage,
  normalizePipelineStageInput,
} from '../src/db/repository.js';
import { app } from '../server.js';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('Bulk Stage Update (New Lead -> Archived & Pipeline Transitions)', async (t) => {
  await t.test('normalizePipelineStageInput handles Archive/Archived and rejects invalid stages', () => {
    assert.equal(normalizePipelineStageInput('Archive'), 'Archived');
    assert.equal(normalizePipelineStageInput('archived'), 'Archived');
    assert.equal(normalizePipelineStageInput('new_lead'), 'New Lead');
    assert.equal(normalizePipelineStageInput('Audit Sent'), 'Audit Sent');
    assert.equal(normalizePipelineStageInput('Proposal Sent'), 'Proposal Sent');
    assert.equal(normalizePipelineStageInput('Retainer'), 'Retainer');
    assert.equal(normalizePipelineStageInput('Nonexistent Stage'), null);
  });

  await t.test('Converts multiple New Lead rows to Archived atomically without soft-deleting', async () => {
    __resetInMemorySmsTestState();
    const admin = __upsertInMemoryUserForTest({
      id: 1,
      uid: 'uid-stage-admin-1',
      email: 'director@marketingcharm.com',
      displayName: 'Director User',
      role: 'AGENCY_DIRECTOR',
    });

    const createdIds: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const row = (await createDbLead({
        lead_id: `STG-${String(i).padStart(3, '0')}`,
        business_name: `Stage Lead ${i}`,
        phone: `(503) 555-${String(2000 + i).slice(-4)}`,
        pipeline_stage: 'New Lead',
      })) as { leadId: string };
      createdIds.push(row.leadId);
    }

    const targetIds = createdIds.slice(0, 15);
    const res = await bulkUpdateDbLeadStage({
      leadIds: targetIds,
      stage: 'Archive',
      dbUser: admin,
    });

    assert.equal(res.success, true);
    assert.equal(res.status, 200);
    assert.equal(res.stage, 'Archived');
    assert.equal(res.updatedCount, 15);
    assert.equal(res.failedCount, 0);
    assert.deepEqual(res.updatedIds.sort(), [...targetIds].sort());

    const activeLeads = await getDbLeads({ limit: 500 });
    assert.equal(activeLeads.length, 25);

    const archivedLead = (await getDbLeadById(targetIds[0])) as {
      leadStatus?: string;
      deletedAt?: Date | null;
      statusHistory?: Array<{ previousStatus: string; newStatus: string }>;
    };
    assert.equal(archivedLead.leadStatus, 'Archived');
    assert.equal(archivedLead.deletedAt ?? null, null);
    assert.ok(Array.isArray(archivedLead.statusHistory) && archivedLead.statusHistory.length >= 1);
    assert.equal(archivedLead.statusHistory[0].previousStatus, 'New Lead');
    assert.equal(archivedLead.statusHistory[0].newStatus, 'Archived');

    const untouchedLead = (await getDbLeadById(createdIds[20])) as { leadStatus?: string };
    assert.equal(untouchedLead.leadStatus, 'New Lead');
  });

  await t.test('Enforces RBAC ownership checks, partial failure reporting, and excludes soft-deleted leads', async () => {
    __resetInMemorySmsTestState();
    const sdr1 = __upsertInMemoryUserForTest({
      id: 21,
      uid: 'uid-stage-sdr-21',
      email: 'sdr21@marketingcharm.com',
      displayName: 'SDR 21',
      role: 'SDR',
    });
    const sdr2 = __upsertInMemoryUserForTest({
      id: 22,
      uid: 'uid-stage-sdr-22',
      email: 'sdr22@marketingcharm.com',
      displayName: 'SDR 22',
      role: 'SDR',
    });

    const ownLead = (await createDbLead({
      lead_id: 'STG-OWN-1',
      business_name: 'Own Lead 1',
      assignedUserId: sdr1.id,
      owner: sdr1.displayName,
      pipeline_stage: 'New Lead',
    })) as { id: number; leadId: string };

    const otherLead = (await createDbLead({
      lead_id: 'STG-OTHER-1',
      business_name: 'Other Lead 1',
      assignedUserId: sdr2.id,
      owner: sdr2.displayName,
      pipeline_stage: 'New Lead',
    })) as { id: number; leadId: string };

    const deletedLead = (await createDbLead({
      lead_id: 'STG-DEL-1',
      business_name: 'Deleted Lead 1',
      assignedUserId: sdr1.id,
      owner: sdr1.displayName,
      pipeline_stage: 'New Lead',
    })) as { id: number; leadId: string };
    await archiveOrDeleteDbLead(deletedLead.leadId, true);

    const mixedRes = await bulkUpdateDbLeadStage({
      leadIds: [String(ownLead.id), otherLead.leadId, deletedLead.leadId],
      stage: 'Archived',
      dbUser: sdr1,
    });
    assert.equal(mixedRes.success, true);
    assert.equal(mixedRes.partialSuccess, true);
    assert.equal(mixedRes.updatedCount, 1);
    assert.equal(mixedRes.failedCount, 2);
    assert.deepEqual(mixedRes.updatedIds, ['STG-OWN-1']);
    assert.deepEqual(mixedRes.unauthorizedIds, ['STG-OTHER-1']);
    assert.deepEqual(mixedRes.notFoundIds, ['STG-DEL-1']);

    const otherLeadAfter = (await getDbLeadById(otherLead.leadId)) as { leadStatus?: string };
    assert.equal(otherLeadAfter.leadStatus, 'New Lead');

    const forbiddenOnly = await bulkUpdateDbLeadStage({
      leadIds: [otherLead.leadId],
      stage: 'Archived',
      dbUser: sdr1,
    });
    assert.equal(forbiddenOnly.success, false);
    assert.equal(forbiddenOnly.status, 403);

    const deletedOnly = await bulkUpdateDbLeadStage({
      leadIds: [deletedLead.leadId],
      stage: 'Archived',
      dbUser: sdr1,
    });
    assert.equal(deletedOnly.success, false);
    assert.equal(deletedOnly.status, 404);
  });

  await t.test('Rejects invalid stage input with HTTP 400 status and enforces auth on /api/leads/bulk-stage', async () => {
    __resetInMemorySmsTestState();
    const admin = __upsertInMemoryUserForTest({
      id: 1,
      uid: 'uid-stage-admin-2',
      email: 'director2@marketingcharm.com',
      displayName: 'Director Two',
      role: 'AGENCY_DIRECTOR',
    });

    const invalidRes = await bulkUpdateDbLeadStage({
      leadIds: ['ANY-ID'],
      stage: 'Bogus Stage',
      dbUser: admin,
    });
    assert.equal(invalidRes.success, false);
    assert.equal(invalidRes.status, 400);

    const { server, baseUrl } = await startTestServer();
    try {
      const unauthRes = await fetch(`${baseUrl}/api/leads/bulk-stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadIds: ['ANY-ID'], stage: 'Archived' }),
      });
      assert.equal(unauthRes.status, 401);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
