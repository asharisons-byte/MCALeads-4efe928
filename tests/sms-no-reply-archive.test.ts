import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  getDbLeadById,
  addDbLeadSms,
  recordDbInboundSms,
  archiveNoReplySmsLeads,
  getNoReplySmsArchiveSummary,
  updateDbNoReplySmsArchiveSettings,
  runAutoArchiveNoReplySmsIfDue,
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

test('No-Reply SMS Archive & 3-Day Auto-Archive Automation', async (t) => {
  await t.test('Auto-archives leads with no reply >= 3 days after 1st outbound SMS, preserves recent & replied leads, ignores failed SMS & progressed stages', async () => {
    __resetInMemorySmsTestState();

    const admin = __upsertInMemoryUserForTest({
      id: 1,
      uid: 'uid-nra-admin',
      email: 'director@marketingcharm.com',
      displayName: 'Director Admin',
      role: 'AGENCY_DIRECTOR',
    });

    const nowMs = Date.now();
    const fourDaysAgoIso = new Date(nowMs - 4 * 86400000).toISOString();
    const threeDaysOneHourAgoIso = new Date(nowMs - (3 * 86400000 + 3600000)).toISOString();
    const twelveHoursAgoIso = new Date(nowMs - 12 * 3600000).toISOString();
    const twoDaysAgoIso = new Date(nowMs - 2 * 86400000).toISOString();

    // 1. Eligible for both 3-day auto-archive AND archive-all (sent 4 days ago, no inbound reply)
    await createDbLead({
      lead_id: 'NRA-OLD-NO-REPLY',
      business_name: 'Old Silent Plumbing',
      phone: '(503) 555-3101',
      phone_e164: '+15035553101',
      pipeline_stage: 'New Lead',
    });
    await addDbLeadSms('NRA-OLD-NO-REPLY', {
      phone: '+15035553101',
      message: '1st outbound SMS 4 days ago',
      direction: 'Outbound',
      status: 'SENT',
      externalMessageId: 'ext_nra_1',
      sentAt: fourDaysAgoIso,
    });

    // 2. Recent outbound SMS (12h ago, no reply) -> NOT eligible for 3-day auto, IS eligible for immediate "Archive All"
    await createDbLead({
      lead_id: 'NRA-RECENT-NO-REPLY',
      business_name: 'Recent Silent Roofing',
      phone: '(503) 555-3102',
      phone_e164: '+15035553102',
      pipeline_stage: 'Contacted',
    });
    await addDbLeadSms('NRA-RECENT-NO-REPLY', {
      phone: '+15035553102',
      message: '1st outbound SMS 12h ago',
      direction: 'Outbound',
      status: 'SENT',
      externalMessageId: 'ext_nra_2',
      sentAt: twelveHoursAgoIso,
    });

    // 3. Old outbound SMS WITH an inbound reply -> NEVER archived
    await createDbLead({
      lead_id: 'NRA-REPLIED',
      business_name: 'Replied Electrical Co',
      phone: '(503) 555-3103',
      phone_e164: '+15035553103',
      pipeline_stage: 'Contacted',
    });
    await addDbLeadSms('NRA-REPLIED', {
      phone: '+15035553103',
      message: '1st outbound SMS 4 days ago',
      direction: 'Outbound',
      status: 'SENT',
      externalMessageId: 'ext_nra_3',
      sentAt: fourDaysAgoIso,
    });
    await recordDbInboundSms({
      phone: '+15035553103',
      message: 'Yes, send me details!',
      externalMessageId: 'ext_nra_3_in',
      receivedAt: twoDaysAgoIso,
    });

    // 4. Lead with ONLY a FAILED outbound SMS >= 3 days ago -> NEVER archived
    await createDbLead({
      lead_id: 'NRA-FAILED-ONLY',
      business_name: 'Failed SMS HVAC',
      phone: '(503) 555-3104',
      phone_e164: '+15035553104',
      pipeline_stage: 'New Lead',
    });
    await addDbLeadSms('NRA-FAILED-ONLY', {
      phone: '+15035553104',
      message: 'Failed attempt',
      direction: 'Outbound',
      status: 'FAILED',
      externalMessageId: 'ext_nra_4',
      sentAt: fourDaysAgoIso,
    });

    // 5. Progressed stage lead (Audit Sent) with no inbound reply -> NEVER auto-archived
    await createDbLead({
      lead_id: 'NRA-PROGRESSED',
      business_name: 'Audit Sent Builders',
      phone: '(503) 555-3105',
      phone_e164: '+15035553105',
      pipeline_stage: 'Audit Sent',
    });
    await addDbLeadSms('NRA-PROGRESSED', {
      phone: '+15035553105',
      message: 'Sent audit link',
      direction: 'Outbound',
      status: 'SENT',
      externalMessageId: 'ext_nra_5',
      sentAt: threeDaysOneHourAgoIso,
    });

    // Verify preview summary before running archive
    const summaryBefore = await getNoReplySmsArchiveSummary(admin);
    assert.equal(summaryBefore.settings.enabled, true);
    assert.equal(summaryBefore.settings.afterDays, 3);
    assert.equal(summaryBefore.autoEligibleCount, 1);
    assert.equal(summaryBefore.allNoReplyCount, 2);
    assert.deepEqual(
      summaryBefore.autoEligibleCandidates.map((c) => c.leadId),
      ['NRA-OLD-NO-REPLY']
    );
    assert.deepEqual(
      summaryBefore.allCandidates.map((c) => c.leadId).sort(),
      ['NRA-OLD-NO-REPLY', 'NRA-RECENT-NO-REPLY']
    );

    // Run 3-day automatic sweep
    const autoRun = await runAutoArchiveNoReplySmsIfDue({ force: true });
    assert.ok(autoRun);
    assert.equal(autoRun.archivedCount, 1);
    assert.deepEqual(autoRun.archivedIds, ['NRA-OLD-NO-REPLY']);

    const archivedOld = (await getDbLeadById('NRA-OLD-NO-REPLY')) as any;
    assert.equal(archivedOld.leadStatus, 'Archived');
    assert.ok(archivedOld.archivedAt);
    assert.equal(archivedOld.deletedAt ?? null, null);
    assert.equal(archivedOld.statusHistory[0].newStatus, 'Archived');

    // Recent no-reply still active until immediate archive-all runs
    const recentBeforeAll = (await getDbLeadById('NRA-RECENT-NO-REPLY')) as any;
    assert.equal(recentBeforeAll.leadStatus, 'Contacted');

    // Idempotency check: second 3-day auto sweep should archive 0
    const autoRunSecond = await runAutoArchiveNoReplySmsIfDue({ force: true });
    assert.ok(autoRunSecond);
    assert.equal(autoRunSecond.archivedCount, 0);

    // Run immediate "Archive All No-Reply After 1st SMS" (minAgeDays = 0)
    const archiveAllRes = await archiveNoReplySmsLeads({
      minAgeDays: 0,
      dbUser: admin,
      changedBy: admin.displayName,
      changeSource: 'User',
    });
    assert.equal(archiveAllRes.archivedCount, 1);
    assert.deepEqual(archiveAllRes.archivedIds, ['NRA-RECENT-NO-REPLY']);

    const recentAfterAll = (await getDbLeadById('NRA-RECENT-NO-REPLY')) as any;
    assert.equal(recentAfterAll.leadStatus, 'Archived');
    assert.ok(recentAfterAll.archivedAt);
    assert.equal(recentAfterAll.deletedAt ?? null, null);

    // Replied, Failed-only, and Progressed leads remain protected from no-reply archiving
    assert.equal(((await getDbLeadById('NRA-REPLIED')) as any).leadStatus, 'Contacted');
    assert.equal(((await getDbLeadById('NRA-FAILED-ONLY')) as any).leadStatus, 'Fail SMS');
    assert.equal(((await getDbLeadById('NRA-PROGRESSED')) as any).leadStatus, 'Audit Sent');

    // Summary now shows 0 remaining candidates
    const summaryAfter = await getNoReplySmsArchiveSummary(admin);
    assert.equal(summaryAfter.autoEligibleCount, 0);
    assert.equal(summaryAfter.allNoReplyCount, 0);
  });

  await t.test('Enforces SDR RBAC ownership scoping and pause/enable settings toggle', async () => {
    __resetInMemorySmsTestState();

    const sdr1 = __upsertInMemoryUserForTest({
      id: 11,
      uid: 'uid-nra-sdr1',
      email: 'sdr1@marketingcharm.com',
      displayName: 'SDR One',
      role: 'SDR',
    });
    const sdr2 = __upsertInMemoryUserForTest({
      id: 12,
      uid: 'uid-nra-sdr2',
      email: 'sdr2@marketingcharm.com',
      displayName: 'SDR Two',
      role: 'SDR',
    });

    const fourDaysAgoIso = new Date(Date.now() - 4 * 86400000).toISOString();

    await createDbLead({
      lead_id: 'NRA-SDR1-LEAD',
      business_name: 'SDR1 Prospect',
      phone: '(503) 555-4101',
      phone_e164: '+15035554101',
      assignedUserId: sdr1.id,
      owner: sdr1.displayName,
      pipeline_stage: 'Contacted',
    });
    await addDbLeadSms('NRA-SDR1-LEAD', {
      phone: '+15035554101',
      message: 'First touch from SDR1',
      direction: 'Outbound',
      status: 'SENT',
      sentAt: fourDaysAgoIso,
    });

    await createDbLead({
      lead_id: 'NRA-SDR2-LEAD',
      business_name: 'SDR2 Prospect',
      phone: '(503) 555-4102',
      phone_e164: '+15035554102',
      assignedUserId: sdr2.id,
      owner: sdr2.displayName,
      pipeline_stage: 'Contacted',
    });
    await addDbLeadSms('NRA-SDR2-LEAD', {
      phone: '+15035554102',
      message: 'First touch from SDR2',
      direction: 'Outbound',
      status: 'SENT',
      sentAt: fourDaysAgoIso,
    });

    // SDR1 preview & archive only touches SDR1's lead
    const sdr1Summary = await getNoReplySmsArchiveSummary(sdr1);
    assert.equal(sdr1Summary.allNoReplyCount, 1);
    assert.deepEqual(
      sdr1Summary.allCandidates.map((c) => c.leadId),
      ['NRA-SDR1-LEAD']
    );

    const sdr1Archive = await archiveNoReplySmsLeads({
      minAgeDays: 0,
      dbUser: sdr1,
    });
    assert.equal(sdr1Archive.archivedCount, 1);
    assert.deepEqual(sdr1Archive.archivedIds, ['NRA-SDR1-LEAD']);
    assert.equal(((await getDbLeadById('NRA-SDR2-LEAD')) as any).leadStatus, 'Contacted');

    // Disabling auto-archive prevents scheduled sweep from running
    const updatedSettings = await updateDbNoReplySmsArchiveSettings({
      enabled: false,
      afterDays: 3,
      updatedBy: 'Director Admin',
    });
    assert.equal(updatedSettings.enabled, false);

    const skippedSweep = await runAutoArchiveNoReplySmsIfDue({ force: true });
    assert.equal(skippedSweep, null);
    assert.equal(((await getDbLeadById('NRA-SDR2-LEAD')) as any).leadStatus, 'Contacted');
  });

  await t.test('Enforces authentication & CRON_SECRET verification on HTTP endpoints', async () => {
    __resetInMemorySmsTestState();
    const { server, baseUrl } = await startTestServer();
    const prevCronSecret = process.env.CRON_SECRET;
    process.env.CRON_SECRET = 'test-cron-secret-value';

    try {
      const rPreview = await fetch(`${baseUrl}/api/sms/no-reply-archive/preview`);
      assert.equal(rPreview.status, 401);

      const rRun = await fetch(`${baseUrl}/api/sms/no-reply-archive/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ minAgeDays: 0 }),
      });
      assert.equal(rRun.status, 401);

      const rSettings = await fetch(`${baseUrl}/api/sms/no-reply-archive/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(rSettings.status, 401);

      const rCronUnauth = await fetch(`${baseUrl}/api/cron/auto-archive-sms`);
      assert.equal(rCronUnauth.status, 401);

      const rCronWrong = await fetch(`${baseUrl}/api/cron/auto-archive-sms`, {
        headers: { Authorization: 'Bearer wrong-secret' },
      });
      assert.equal(rCronWrong.status, 401);

      const rCronValid = await fetch(`${baseUrl}/api/cron/auto-archive-sms`, {
        headers: { Authorization: 'Bearer test-cron-secret-value' },
      });
      assert.equal(rCronValid.status, 200);
      const cronBody = (await rCronValid.json()) as { success: boolean; archivedCount: number };
      assert.equal(cronBody.success, true);
      assert.equal(cronBody.archivedCount, 0);
    } finally {
      if (prevCronSecret === undefined) {
        delete process.env.CRON_SECRET;
      } else {
        process.env.CRON_SECRET = prevCronSecret;
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
