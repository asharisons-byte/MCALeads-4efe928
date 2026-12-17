import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  createDbLead,
  getDbLeadById,
  getDbLeads,
  addDbLeadSms,
  recordDbInboundSms,
  updateDbSmsDeliveryStatus,
  markDbLeadContacted,
  reconcileDbContactedFromSms,
  archiveOrDeleteDbLead,
  getDbAllSmsMessages,
  getDbLeadSmsHistory,
  getDbActivities,
} from '../src/db/repository.js';
import { mapDbLeadRowToLead } from '../src/utils/leadMapper.js';
import { app } from '../server.js';
import { setupTestAuth, setupTestTelnyxWebhookKeys } from './helpers/testAuthHelper.js';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('SMS outreach advances New Lead -> Contacted, reconciles historical records (including Interurban Signs), preserves later stages, and exposes chronological SMS history', async () => {
  __resetInMemorySmsTestState();

  // 1. Outbound SMS advances New Lead -> Contacted and sets SMS-1 + 1st connection + last_contacted_at
  const freshLead: any = await createDbLead({
    lead_id: 'LEAD-SMS-001',
    business_name: 'Cascade Plumbing Co',
    phone: '(503) 555-1100',
    phone_e164: '+15035551100',
    pipeline_stage: 'New Lead',
  });

  await addDbLeadSms(freshLead.leadId, {
    phone: '+15035551100',
    message: 'Hi, is this Cascade Plumbing Co?',
    direction: 'Outbound',
    status: 'SENT',
    externalMessageId: 'ext_cascade_1',
    sentAt: '2026-11-28T10:00:00.000Z',
  });

  // Multiple outbound SMS sends keep Contacted and appear chronologically
  await addDbLeadSms(freshLead.leadId, {
    phone: '+15035551100',
    message: 'Following up on your quote link.',
    direction: 'Outbound',
    status: 'SENT',
    externalMessageId: 'ext_cascade_2',
    sentAt: '2026-11-28T11:00:00.000Z',
  });

  const updatedLead = await getDbLeadById('LEAD-SMS-001');
  assert.equal(updatedLead?.leadStatus, 'Contacted');
  assert.ok(updatedLead?.firstConnectionAttempt);
  assert.equal((updatedLead?.rawPayload as any)?.first_connection_label, 'SMS-1');
  assert.equal((updatedLead?.rawPayload as any)?.last_contact_method, 'SMS');
  assert.ok((updatedLead?.rawPayload as any)?.last_contacted_at);

  const mapped = mapDbLeadRowToLead(updatedLead);
  assert.equal(mapped.pipeline_stage, 'Contacted');
  assert.equal(mapped.first_connection_label, 'SMS-1');
  assert.equal(mapped.last_contact_method, 'SMS');
  assert.ok(mapped.last_contacted_at);

  // 2. Later stages (Audit Sent, Proposal Sent, Won) are NEVER downgraded on outbound or inbound SMS
  const auditLead: any = await createDbLead({
    lead_id: 'LEAD-SMS-002',
    business_name: 'Summit Electrical',
    phone: '(503) 555-1200',
    phone_e164: '+15035551200',
    pipeline_stage: 'Audit Sent',
  });

  const wonLead: any = await createDbLead({
    lead_id: 'LEAD-SMS-WON',
    business_name: 'Apex Roofing & Solar',
    phone: '(503) 555-2200',
    phone_e164: '+15035552200',
    pipeline_stage: 'Won',
  });

  await addDbLeadSms(auditLead.leadId, {
    phone: '+15035551200',
    message: 'Following up on your audit',
    direction: 'Outbound',
    status: 'SENT',
  });
  await recordDbInboundSms({
    phone: '+15035552200',
    message: 'Thanks! Looking forward to kickoff.',
    externalMessageId: 'ext_won_in_1',
  });

  const afterAuditSms = await getDbLeadById('LEAD-SMS-002');
  assert.equal(afterAuditSms?.leadStatus, 'Audit Sent');
  const afterWonReply = await getDbLeadById('LEAD-SMS-WON');
  assert.equal(afterWonReply?.leadStatus, 'Won');
  assert.ok((afterWonReply?.rawPayload as any)?.last_activity_at);

  // 3. Historical Interurban Signs scenario: orphan outbound SMS stored prior to active lead link
  // (or on an earlier import row), and active lead has unformatted 10-digit phone "7136416738" stuck at "New Lead"
  await addDbLeadSms(null, {
    phone: '+17136416738',
    message: 'Hi, is this Interurban Signs?',
    direction: 'Outbound',
    status: 'SENT',
    externalMessageId: 'ext_interurban_1',
    sentAt: '2026-11-29T18:00:00.000Z',
  });

  const interurban: any = await createDbLead({
    lead_id: 'MCA-5578173',
    business_name: 'Interurban Signs',
    phone: '7136416738',
    phone_e164: '7136416738',
    pipeline_stage: 'New Lead',
  });

  // Also lead with existing SMS-1 label stuck in New Lead
  const stuckLead: any = await createDbLead({
    lead_id: 'LEAD-SMS-003',
    business_name: 'Willamette Roofing',
    phone: '(503) 555-1300',
    phone_e164: '+15035551300',
    pipeline_stage: 'New Lead',
    first_connection_label: 'SMS-1',
    original_data: {
      first_connection_label: 'SMS-1',
      pipeline_stage: 'New Lead',
    },
  });

  // Also test a lead where ONLY a FAILED outbound SMS was logged transitions to Fail SMS (never Contacted)
  const failedSmsLead: any = await createDbLead({
    lead_id: 'LEAD-SMS-004',
    business_name: 'Failed Send Roofing',
    phone: '(503) 555-1400',
    phone_e164: '+15035551400',
    pipeline_stage: 'New Lead',
  });
  await addDbLeadSms(failedSmsLead.leadId, {
    phone: '+15035551400',
    message: 'Should move to Fail SMS on failure',
    direction: 'Outbound',
    status: 'FAILED',
    externalMessageId: 'ext_failed_1',
  });

  // Reconcile historical SMS -> Contacted
  const report1 = await reconcileDbContactedFromSms(true);
  assert.ok(report1.correctedLeads >= 2, 'Should reconcile Interurban Signs and stuck SMS-1 lead');
  assert.ok(report1.linkedOrphanSms >= 1, 'Should relink phone-matched orphan SMS to Interurban Signs');

  // Re-running reconciliation must be idempotent (0 new corrections, 0 duplicate activities)
  const report2 = await reconcileDbContactedFromSms(true);
  assert.equal(report2.correctedLeads, 0);
  assert.equal(report2.activitiesCreated, 0);

  const allLeads = await getDbLeads({});

  const reconciledInterurban = allLeads.find((l: any) => l.leadId === interurban.leadId);
  assert.equal(reconciledInterurban?.leadStatus, 'Contacted');
  assert.equal(mapDbLeadRowToLead(reconciledInterurban).first_connection_label, 'SMS-1');
  assert.equal(mapDbLeadRowToLead(reconciledInterurban).last_contact_method, 'SMS');

  const reconciledStuck = allLeads.find((l: any) => l.leadId === stuckLead.leadId);
  assert.equal(reconciledStuck?.leadStatus, 'Contacted');
  assert.equal(mapDbLeadRowToLead(reconciledStuck).pipeline_stage, 'Contacted');

  const failedLeadAfter = allLeads.find((l: any) => l.leadId === failedSmsLead.leadId);
  assert.equal(failedLeadAfter?.leadStatus, 'Fail SMS');

  // Failed SMS attempt is recorded in sms_send_attempts (not sms_messages) and counted in counts.failed
  const failedHistory = await getDbLeadSmsHistory({ leadIdentifier: failedSmsLead.leadId });
  assert.equal(failedHistory.status, 'ok');
  assert.equal(failedHistory.messages?.length, 0);
  assert.equal(failedHistory.attempts?.length, 1);
  assert.equal(failedHistory.attempts?.[0].errorMessage, 'Should move to Fail SMS on failure');
  assert.equal(failedHistory.counts?.failed, 1);

  // Interurban Signs history contains its relinked message
  const interurbanHistory = await getDbLeadSmsHistory({ leadIdentifier: 'MCA-5578173' });
  assert.equal(interurbanHistory.status, 'ok');
  assert.equal(interurbanHistory.messages?.length, 1);
  assert.equal(interurbanHistory.messages?.[0].message, 'Hi, is this Interurban Signs?');

  // Delivery webhook updates SENT -> DELIVERED
  await updateDbSmsDeliveryStatus({
    externalMessageId: 'ext_cascade_1',
    providerStatus: 'delivered',
  });
  const cascadeHistory = await getDbLeadSmsHistory({ leadIdentifier: 'LEAD-SMS-001' });
  assert.equal(cascadeHistory.status, 'ok');
  assert.equal(cascadeHistory.messages?.length, 2);
  assert.equal(cascadeHistory.messages?.[0].status, 'DELIVERED');
  assert.equal(cascadeHistory.messages?.[1].status, 'SENT');

  // Verify no duplicate activities created on idempotent webhook delivery
  const acts = await getDbActivities(50);
  const cascadeSentActs = acts.filter(
    (a: any) => a.leadId === freshLead.id && a.activityType === 'sms_sent'
  );
  assert.equal(cascadeSentActs.length, 2);

  // 4. Lead with firstConnectionAttempt already present gets first_connection_label='SMS-1' and Contacted
  const preAttemptLead: any = await createDbLead({
    lead_id: 'LEAD-SMS-005',
    business_name: 'Pacific Concrete',
    phone: '(503) 555-1500',
    phone_e164: '+15035551500',
    pipeline_stage: 'new_lead',
    first_connection_attempt: '2026-12-01T10:00:00.000Z',
  });

  const markRes = await markDbLeadContacted(preAttemptLead.leadId, { channel: 'SMS' });
  assert.equal(markRes.changed, true);
  assert.equal(markRes.status, 'Contacted');
  assert.equal(markRes.firstConnectionLabel, 'SMS-1');

  // 5. Soft-deleted leads are not modified by markDbLeadContacted
  await createDbLead({
    lead_id: 'LEAD-SMS-DEL',
    business_name: 'Deleted Co',
    phone: '(503) 555-1999',
    pipeline_stage: 'New Lead',
  });
  await archiveOrDeleteDbLead('LEAD-SMS-DEL', true);
  const delMark = await markDbLeadContacted('LEAD-SMS-DEL', { channel: 'SMS' });
  assert.equal(delMark.changed, false);

  // 6. All SMS feed includes both inbound & outbound
  const allFeed = await getDbAllSmsMessages({});
  assert.ok(allFeed.some((m: any) => m.externalMessageId === 'ext_interurban_1'));
  assert.ok(allFeed.some((m: any) => m.externalMessageId === 'ext_won_in_1'));

  // 7. HTTP Endpoints: /api/leads/:id/contacted + /webhooks/telnyx/sms (inbound & outbound finalized)
  const auth = setupTestAuth();
  const signer = setupTestTelnyxWebhookKeys();
  const { server, baseUrl } = await startTestServer();
  try {
    await createDbLead({
      lead_id: 'LEAD-SMS-HTTP',
      business_name: 'HTTP Dispatch HVAC',
      phone: '(503) 555-1600',
      pipeline_stage: 'New Lead',
    });

    const resp = await fetch(`${baseUrl}/api/leads/LEAD-SMS-HTTP/contacted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({ channel: 'SMS' }),
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.changed, true);
    assert.equal(body.status, 'Contacted');
    assert.equal(body.firstConnectionLabel, 'SMS-1');

    // Simulate inbound SMS webhook against Interurban Signs
    const inboundWebhookBody = JSON.stringify({
      data: {
        event_type: 'message.received',
        payload: {
          id: 'webhook_in_interurban_1',
          direction: 'inbound',
          from: { phone_number: '+17136416738' },
          to: [{ phone_number: '+15035550000' }],
          text: 'Yes, this is Interurban Signs!',
        },
      },
    });
    const webhookRes = await fetch(`${baseUrl}/api/sms/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signer.signBody(inboundWebhookBody) },
      body: inboundWebhookBody,
    });
    assert.equal(webhookRes.status, 200);

    // Simulate outbound finalized delivery webhook
    const finalizedWebhookBody = JSON.stringify({
      data: {
        event_type: 'message.finalized',
        payload: {
          id: 'ext_interurban_1',
          direction: 'outbound',
          to: [{ phone_number: '+17136416738', status: 'delivered' }],
        },
      },
    });
    const deliveredWebhook = await fetch(`${baseUrl}/webhooks/telnyx/sms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signer.signBody(finalizedWebhookBody) },
      body: finalizedWebhookBody,
    });
    assert.equal(deliveredWebhook.status, 200);

    const updatedInterurbanHist = await getDbLeadSmsHistory({ leadIdentifier: 'MCA-5578173' });
    assert.equal(updatedInterurbanHist.messages?.length, 2);
    assert.equal(updatedInterurbanHist.messages?.[0].direction, 'Outbound');
    assert.equal(updatedInterurbanHist.messages?.[0].status, 'DELIVERED');
    assert.equal(updatedInterurbanHist.messages?.[1].direction, 'Inbound');
    assert.equal(updatedInterurbanHist.messages?.[1].message, 'Yes, this is Interurban Signs!');

    // Auth-gated endpoints return 401 when unauthenticated
    const unauthHist = await fetch(`${baseUrl}/api/sms/history/MCA-5578173`);
    assert.equal(unauthHist.status, 401);
    const unauthReconcile = await fetch(`${baseUrl}/api/sms/reconcile`, { method: 'POST' });
    assert.equal(unauthReconcile.status, 401);

    // 8. Time-window deduplication + GET /api/activities?leadId= + historical POST /api/leads/:id/sms backfill
    const dupSmsRes = await fetch(`${baseUrl}/api/leads/LEAD-SMS-001/sms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        phone: '+15035551100',
        message: 'Hi, is this Cascade Plumbing Co?',
        direction: 'Outbound',
        status: 'SENT',
        externalMessageId: 'ext_cascade_dup_within_window',
        sentAt: '2026-11-28T10:01:00.000Z',
      }),
    });
    assert.equal(dupSmsRes.status, 201);
    const cascadeAfterDup = await getDbLeadSmsHistory({ leadIdentifier: 'LEAD-SMS-001' });
    assert.equal(cascadeAfterDup.messages?.length, 2, 'Should deduplicate identical message within ±2 min window');

    const leadActRes = await fetch(`${baseUrl}/api/activities?leadId=LEAD-SMS-001&limit=20`, {
      headers: auth.authHeaders,
    });
    assert.equal(leadActRes.status, 200);
    const leadActData = await leadActRes.json();
    assert.ok(Array.isArray(leadActData.activities) && leadActData.activities.length >= 2);
  } finally {
    signer.cleanup();
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
