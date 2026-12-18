import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  addDbLeadCall,
  addDbLeadEmail,
  addDbLeadSms,
  addPhoneToSmsOptOuts,
  batchImportDbLeads,
  checkLeadDuplicate,
  createDbLead,
  deleteAllDbLeads,
  executeDbDuplicateCleanup,
  getDbAiContentForLead,
  getDbAutomationRuns,
  getDbLeadById,
  getDbLeads,
  getDbWebhookEvents,
  isPhoneInSmsOptOuts,
  listDbDuplicateBackups,
  recordDbAutomationRun,
  recordDbInboundSms,
  recordDbWebhookEvent,
  saveDbAiContent,
  restoreDbDuplicateCleanup,
  truncateAllLeads,
} from '../src/db/repository.js';
import {
  __resetInMemorySmsAnalyses,
  getSmsConversationAnalysisDetail,
  getSmsConversationAnalyzerOverview,
} from '../src/db/smsAnalysisRepository.js';
import { app } from '../server.js';
import {
  assertOrganizationContext,
  getCurrentOrganizationContext,
  runWithOrganizationContext,
} from '../src/db/rls.js';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
        .catch((err) => {
          server.closeAllConnections?.();
          server.close(() => reject(err));
        });
    });
  });
}

function resetAll() {
  __resetInMemorySmsTestState();
  __resetInMemorySmsAnalyses();
}

test('Tenant isolation: DELETE /api/leads wipes only caller organisation; truncate refused', async () => {
  resetAll();
  const auth = setupTestAuth({
    adminUid: 'uid-ti-org1-director',
    adminEmail: 'director@ti-org1.test',
    adminRole: 'AGENCY_DIRECTOR',
    organizationId: 1,
  });
  try {
    await createDbLead({
      lead_id: 'TI-ORG1-LEAD',
      business_name: 'Org1 Plumbing',
      phone: '+15035551001',
      organizationId: 1,
    });
    await createDbLead(
      { lead_id: 'TI-ORG2-LEAD', business_name: 'Org2 Roofing', phone: '+15035552001' },
      undefined,
      { organizationId: 2 }
    );

    await withServer(async (baseUrl) => {
      const truncateRes = await fetch(`${baseUrl}/api/leads?method=truncate`, {
        method: 'DELETE',
        headers: auth.authHeaders,
      });
      assert.equal(truncateRes.status, 400);

      const res = await fetch(`${baseUrl}/api/leads`, {
        method: 'DELETE',
        headers: auth.authHeaders,
      });
      assert.equal(res.status, 200);
      const body: any = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.organizationId, 1);
    });

    assert.equal(await getDbLeadById('TI-ORG1-LEAD'), null);
    const org2Lead = await getDbLeadById('TI-ORG2-LEAD');
    assert.ok(org2Lead, 'org 2 lead must survive org 1 delete-all');
    assert.equal(Number(org2Lead.organizationId), 2);
  } finally {
    auth.cleanup();
  }
});

test('Tenant isolation: repository delete/truncate fail closed without organisation', async () => {
  resetAll();
  await createDbLead({
    lead_id: 'TI-KEEP-LEAD',
    business_name: 'Keep Me HVAC',
    phone: '+15035551002',
    organizationId: 1,
  });

  const noOrg: any = await deleteAllDbLeads();
  assert.equal(noOrg.success, false);
  assert.equal(noOrg.status, 403);

  const truncated: any = await truncateAllLeads();
  assert.equal(truncated.success, false);

  assert.ok(await getDbLeadById('TI-KEEP-LEAD'));
});

test('Tenant isolation: dedup backups list/restore are organisation-scoped', async () => {
  resetAll();
  const primary: any = await createDbLead(
    { lead_id: 'TI-DUP-PRIMARY', business_name: 'Org2 Dup Co', phone: '+15035552002' },
    undefined,
    { organizationId: 2 }
  );
  const dup: any = await createDbLead(
    { lead_id: 'TI-DUP-SECOND', business_name: 'Org2 Dup Co', phone: '+15035552003' },
    undefined,
    { organizationId: 2 }
  );
  // Force a confirmed duplicate pair inside org 2.
  const dupRow = await getDbLeadById(dup.id);
  dupRow.phone = '+15035552002';
  dupRow.phoneE164 = '+15035552002';

  const cleanup: any = await executeDbDuplicateCleanup({
    executedBy: 'ti-test',
    organizationId: 2,
  });
  assert.equal(cleanup.success, true);
  assert.equal(cleanup.removedCount, 1);
  assert.ok(cleanup.batchId);

  assert.equal((await listDbDuplicateBackups(1)).length, 0);
  assert.equal((await listDbDuplicateBackups(2)).length, 1);
  assert.equal((await listDbDuplicateBackups()).length, 0);

  const crossRestore: any = await restoreDbDuplicateCleanup(cleanup.batchId, 1);
  assert.equal(crossRestore.success, false);
  assert.equal(crossRestore.status, 404);

  const ownRestore: any = await restoreDbDuplicateCleanup(cleanup.batchId, 2);
  assert.equal(ownRestore.success, true);
  assert.equal(ownRestore.restoredLeadsCount, 1);
  assert.ok(primary.id);
});

test('Tenant isolation: SMS analysis detail/overview do not cross organisations', async () => {
  resetAll();
  const org1User = __upsertInMemoryUserForTest({
    id: 11,
    uid: 'uid-ti-org1-admin',
    email: 'admin@ti-org1.test',
    role: 'ADMIN',
    organizationId: 1,
  });
  const org2User = __upsertInMemoryUserForTest({
    id: 12,
    uid: 'uid-ti-org2-admin',
    email: 'admin@ti-org2.test',
    role: 'ADMIN',
    organizationId: 2,
  });

  const org1Lead: any = await createDbLead({
    lead_id: 'TI-SMS-ORG1',
    business_name: 'Org1 SMS Co',
    phone: '+15035551003',
    organizationId: 1,
  });
  await addDbLeadSms(org1Lead.id, {
    phone: '+15035551003',
    message: 'Yes, send me a quote please',
    direction: 'Inbound',
    status: 'RECEIVED',
    externalMessageId: 'ti_sms_1',
  });

  // Unlinked conversation (legacy, belongs to org 1).
  await recordDbInboundSms({
    phone: '+15035551999',
    message: 'Interested in a website',
    externalMessageId: 'ti-unlinked-1',
  });

  const key = `lead:${org1Lead.id}`;
  const ownDetail = await getSmsConversationAnalysisDetail({
    user: org1User,
    conversationKey: key,
  });
  assert.equal(ownDetail.status, 'ok');

  const crossDetail = await getSmsConversationAnalysisDetail({
    user: org2User,
    conversationKey: key,
  });
  assert.notEqual(crossDetail.status, 'ok');

  const org2Overview = await getSmsConversationAnalyzerOverview({ user: org2User });
  assert.equal(
    org2Overview.conversations.some((c) => c.conversationKey === key),
    false
  );
  assert.equal(
    org2Overview.conversations.some((c) => c.conversationKey === 'phone:5035551999'),
    false,
    'org 1 unlinked conversation must not appear for org 2'
  );

  const org1Overview = await getSmsConversationAnalyzerOverview({ user: org1User });
  assert.equal(
    org1Overview.conversations.some((c) => c.conversationKey === 'phone:5035551999'),
    true
  );
});

test('Tenant isolation: opt-outs are org-scoped, legacy global rows still suppress', async () => {
  resetAll();
  await addPhoneToSmsOptOuts('+15035553001', 'inbound_stop', 2);
  assert.equal((await isPhoneInSmsOptOuts('+15035553001', 1)).optedOut, false);
  assert.equal((await isPhoneInSmsOptOuts('+15035553001', 2)).optedOut, true);

  // Legacy/global opt-out (no organisation) suppresses for everyone.
  await addPhoneToSmsOptOuts('+15035553002', 'inbound_stop');
  assert.equal((await isPhoneInSmsOptOuts('+15035553002', 1)).optedOut, true);
  assert.equal((await isPhoneInSmsOptOuts('+15035553002', 2)).optedOut, true);
});

test('Tenant isolation: missing organisation fails closed (auth, duplicate check, import)', async () => {
  resetAll();
  const auth = setupTestAuth({
    adminUid: 'uid-ti-no-org',
    adminEmail: 'noorg@ti.test',
    adminRole: 'AGENCY_DIRECTOR',
    organizationId: 1,
  });
  try {
    const user: any = __upsertInMemoryUserForTest({
      uid: 'uid-ti-no-org',
      email: 'noorg@ti.test',
      role: 'AGENCY_DIRECTOR',
    });
    user.organizationId = null;

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/leads`, { headers: auth.authHeaders });
      assert.equal(res.status, 403);
      const body: any = await res.json();
      assert.equal(body.code, 'NO_ORGANIZATION');
    });
  } finally {
    auth.cleanup();
  }

  await createDbLead({
    lead_id: 'TI-NOORG-CHECK',
    business_name: 'No Org Check Co',
    phone: '+15035551004',
    organizationId: 1,
  });
  const check = await checkLeadDuplicate({
    businessName: 'No Org Check Co',
    phone: '+15035551004',
  });
  assert.equal(check.isDuplicate, false);
  assert.equal(check.matches.length, 0);

  await assert.rejects(
    () => batchImportDbLeads([{ business_name: 'X' }], { fileName: 'x.csv' }),
    /organizationId is required/
  );

  const leads = await getDbLeads({});
  assert.equal(leads.length, 1);
});


test('Tenant isolation: lead read/write/SMS/call/email/AI stamp and scope organisation', async () => {
  resetAll();
  const org1Lead: any = await createDbLead({
    lead_id: 'TI6-ORG1',
    business_name: 'TI6 Org1 Co',
    phone: '+15035553001',
    organizationId: 1,
  });
  const org2Lead: any = await createDbLead(
    { lead_id: 'TI6-ORG2', business_name: 'TI6 Org2 Co', phone: '+15035553001' },
    undefined,
    { organizationId: 2 }
  );

  // Same phone may exist in two organisations; org-filtered reads stay separate.
  const org1List: any = await getDbLeads({ organizationId: 1 });
  const org1Rows = Array.isArray(org1List) ? org1List : org1List.leads;
  assert.ok(org1Rows.some((l: any) => l.leadId === 'TI6-ORG1'));
  assert.equal(org1Rows.some((l: any) => l.leadId === 'TI6-ORG2'), false);
  const org2List: any = await getDbLeads({ organizationId: 2 });
  const org2Rows = Array.isArray(org2List) ? org2List : org2List.leads;
  assert.ok(org2Rows.some((l: any) => l.leadId === 'TI6-ORG2'));
  assert.equal(org2Rows.some((l: any) => l.leadId === 'TI6-ORG1'), false);

  // SMS / call / email writes stamp the lead organisation.
  const sms: any = await addDbLeadSms(org2Lead.id, {
    phone: '+15035553001',
    message: 'TI6 org2 sms',
    direction: 'Outbound',
    status: 'SENT',
    externalMessageId: 'ti6-sms-org2',
  });
  assert.equal(Number(sms.organizationId), 2);
  const call: any = await addDbLeadCall(org2Lead.id, { phone: '+15035553001' });
  assert.equal(Number(call.organizationId), 2);
  const email: any = await addDbLeadEmail(org2Lead.id, {
    subject: 'TI6 org2 email',
    body: 'hello',
  });
  assert.equal(Number(email.organizationId), 2);
  assert.ok(org1Lead.id);

  // AI content stamps org and cross-tenant read returns nothing.
  const ai: any = await saveDbAiContent({
    leadId: org2Lead.id,
    contentType: 'AI Pitch',
    title: 'TI6 org2 pitch',
    content: 'pitch',
  });
  assert.equal(Number(ai.organizationId), 2);
  assert.equal((await getDbAiContentForLead(org2Lead.id, 1)).length, 0);
  assert.ok((await getDbAiContentForLead(org2Lead.id, 2)).length >= 1);
});

test('Tenant isolation: webhook/automation records filter by organisation', async () => {
  resetAll();
  await recordDbWebhookEvent({
    organizationId: 2,
    provider: 'Telnyx',
    eventType: 'ti6.event',
    externalEventId: 'ti6-wh-org2',
  });
  await recordDbAutomationRun({
    organizationId: 2,
    workflowName: 'ti6-workflow-org2',
  });
  assert.equal((await getDbWebhookEvents({ organizationId: 1 })).length, 0);
  assert.equal((await getDbWebhookEvents({ organizationId: 2 })).length, 1);
  assert.equal((await getDbAutomationRuns(50, 1)).length, 0);
  assert.equal((await getDbAutomationRuns(50, 2)).length, 1);
});

test('Tenant isolation: RLS organisation context fails closed and does not leak', async () => {
  assert.throws(() => assertOrganizationContext(null));
  assert.throws(() => assertOrganizationContext(0));
  assert.throws(() => assertOrganizationContext(''));
  assert.equal(getCurrentOrganizationContext(), null);
  const seen = await Promise.all([
    runWithOrganizationContext(1, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return getCurrentOrganizationContext();
    }),
    runWithOrganizationContext(2, async () => getCurrentOrganizationContext()),
    runWithOrganizationContext('service', async () => getCurrentOrganizationContext()),
  ]);
  assert.deepEqual(seen, [1, 2, 'service']);
  assert.equal(getCurrentOrganizationContext(), null);
});
