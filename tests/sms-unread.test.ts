import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  getDbLeadById,
  archiveOrDeleteDbLead,
  findLeadByPhone,
  recordDbInboundSms,
  addDbLeadSms,
  getDbUnreadSmsSummary,
  getDbLeadUnreadSms,
  markDbSmsMessagesAsRead,
  markDbSingleSmsMessageAsRead,
  getDbInboundSms,
} from '../src/db/repository.js';
import { app } from '../server.js';
import { setupTestTelnyxWebhookKeys } from './helpers/testAuthHelper.js';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('SMS Unread / Read Notification System', async (t) => {
  __resetInMemorySmsTestState();

  const adminUser = __upsertInMemoryUserForTest({
    id: 101,
    uid: 'uid-admin-101',
    email: 'admin@marketingcharm.com',
    displayName: 'Admin User',
    role: 'ADMIN',
  });

  const sdrAssigned = __upsertInMemoryUserForTest({
    id: 202,
    uid: 'uid-sdr-202',
    email: 'sdr@marketingcharm.com',
    displayName: 'Assigned SDR',
    role: 'SDR',
  });

  const otherSdr = __upsertInMemoryUserForTest({
    id: 303,
    uid: 'uid-sdr-303',
    email: 'other-sdr@marketingcharm.com',
    displayName: 'Other SDR',
    role: 'SDR',
  });

  const lead1 = await createDbLead({
    lead_id: 'LEAD-TEST-001',
    business_name: 'Cascade Plumbing LLC',
    phone: '(503) 555-0101',
    phone_e164: '+15035550101',
    assignedUserId: sdrAssigned.id,
    owner: sdrAssigned.displayName,
  });

  const lead2 = await createDbLead({
    lead_id: 'LEAD-TEST-002',
    business_name: 'Summit Roofing Co',
    phone: '(503) 555-0202',
    phone_e164: '+15035550202',
    assignedUserId: otherSdr.id,
    owner: otherSdr.displayName,
  });

  const deletedLead = await createDbLead({
    lead_id: 'LEAD-TEST-DEL',
    business_name: 'Deleted HVAC',
    phone: '(503) 555-0999',
    phone_e164: '+15035550999',
  });
  assert.ok('leadId' in deletedLead && deletedLead.leadId);
  await archiveOrDeleteDbLead(deletedLead.leadId, true);

  await t.test('findLeadByPhone handles valid, short, unmatched, and deleted leads safely', async () => {
    const matched = await findLeadByPhone('+15035550101');
    assert.equal(matched?.leadId, 'LEAD-TEST-001');

    assert.equal(await findLeadByPhone(''), null);
    assert.equal(await findLeadByPhone('12345'), null);
    assert.equal(await findLeadByPhone('+19995550000'), null);
    assert.equal(await findLeadByPhone('+15035550999'), null);
  });

  await t.test('Inbound webhook routes reject/record accurately and require auth on unread/read APIs', async () => {
    const signer = setupTestTelnyxWebhookKeys();
    const { server, baseUrl } = await startTestServer();
    try {
      // Auth enforcement on protected endpoints
      const rUnread = await fetch(`${baseUrl}/api/sms/unread`);
      assert.equal(rUnread.status, 401);

      const rLeadUnread = await fetch(`${baseUrl}/api/sms/unread/LEAD-TEST-001`);
      assert.equal(rLeadUnread.status, 401);

      const rRead = await fetch(`${baseUrl}/api/sms/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadId: 'LEAD-TEST-001' }),
      });
      assert.equal(rRead.status, 401);

      const rInbound = await fetch(`${baseUrl}/api/sms/inbound`);
      assert.equal(rInbound.status, 401);

      const rSingleRead = await fetch(`${baseUrl}/api/sms/messages/1/read`, {
        method: 'POST',
      });
      assert.equal(rSingleRead.status, 401);

      // Inbound Telnyx webhook delivery #1
      const webhookRaw1 = JSON.stringify({
        data: {
          event_type: 'message.received',
          payload: {
            id: 'telnyx-msg-1',
            direction: 'inbound',
            from: { phone_number: '+15035550101' },
            to: [{ phone_number: '+15035559999' }],
            text: 'Yes, send me the audit details!',
          },
        },
      });

      const wh1 = await fetch(`${baseUrl}/api/sms/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signer.signBody(webhookRaw1) },
        body: webhookRaw1,
      });
      assert.equal(wh1.status, 200);

      // Duplicate delivery with same externalMessageId must be idempotent
      const whDup = await fetch(`${baseUrl}/api/sms/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signer.signBody(webhookRaw1) },
        body: webhookRaw1,
      });
      assert.equal(whDup.status, 200);

      // Second distinct message via alias /webhooks/telnyx/sms
      const webhookRaw2 = JSON.stringify({
        data: {
          payload: {
            id: 'telnyx-msg-2',
            direction: 'inbound',
            from: { phone_number: '+15035550101' },
            text: 'Can you call at 3pm?',
          },
        },
      });
      const wh2 = await fetch(`${baseUrl}/webhooks/telnyx/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signer.signBody(webhookRaw2) },
        body: webhookRaw2,
      });
      assert.equal(wh2.status, 200);

      // Unmatched sender phone webhook succeeds and records as an unlinked thread (visible to Admin only, not SDR)
      const webhookRawUnknown = JSON.stringify({
        data: {
          payload: {
            id: 'telnyx-msg-unknown',
            direction: 'inbound',
            from: { phone_number: '+18885550000' },
            text: 'Wrong number',
          },
        },
      });
      const whUnknown = await fetch(`${baseUrl}/api/sms/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signer.signBody(webhookRawUnknown) },
        body: webhookRawUnknown,
      });
      assert.equal(whUnknown.status, 200);
    } finally {
      signer.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await t.test('Per-user unread counts, preview, and multi-user isolation work cleanly', async () => {
    const adminSummary = await getDbUnreadSmsSummary(adminUser);
    assert.equal(adminSummary.totalUnread, 3);
    assert.equal(adminSummary.unreadByLead['LEAD-TEST-001']?.unreadCount, 2);
    assert.equal(adminSummary.unreadByLead['LEAD-TEST-001']?.latestMessage, 'Can you call at 3pm?');
    assert.equal(adminSummary.unreadByLead['unlinked:8885550000']?.unreadCount, 1);

    const sdrSummary = await getDbUnreadSmsSummary(sdrAssigned);
    assert.equal(sdrSummary.totalUnread, 2);
    assert.equal(sdrSummary.unreadByLead['LEAD-TEST-001']?.unreadCount, 2);
    assert.equal(sdrSummary.unreadByLead['unlinked:8885550000'], undefined);

    // Other SDR cannot see unassigned lead's or unlinked number's unread SMS
    const otherSummary = await getDbUnreadSmsSummary(otherSdr);
    assert.equal(otherSummary.totalUnread, 0);
    assert.equal(otherSummary.unreadByLead['LEAD-TEST-001'], undefined);

    const forbiddenRead = await getDbLeadUnreadSms(otherSdr, 'LEAD-TEST-001');
    assert.equal(forbiddenRead.status, 'forbidden');

    const forbiddenMark = await markDbSmsMessagesAsRead({
      user: otherSdr,
      leadIdentifier: 'LEAD-TEST-001',
    });
    assert.equal(forbiddenMark.status, 'forbidden');

    const otherInbound = await getDbInboundSms(undefined, { user: otherSdr });
    assert.equal(otherInbound.length, 0);

    // Admin opens lead SMS conversation -> clears ONLY LEAD-TEST-001 for Admin (unlinked thread still has 1)
    const adminMark = await markDbSmsMessagesAsRead({
      user: adminUser,
      leadIdentifier: 'LEAD-TEST-001',
    });
    assert.equal(adminMark.status, 'ok');
    assert.equal(adminMark.unreadCount, 0);

    const adminAfterRead = await getDbUnreadSmsSummary(adminUser);
    assert.equal(adminAfterRead.totalUnread, 1);
    assert.equal(adminAfterRead.unreadByLead['LEAD-TEST-001'], undefined);

    // Assigned SDR STILL sees 2 unread messages
    const sdrStillUnread = await getDbUnreadSmsSummary(sdrAssigned);
    assert.equal(sdrStillUnread.totalUnread, 2);
  });

  await t.test('Replying via outbound SMS clears unread state and new inbound re-highlights', async () => {
    // Assigned SDR replies via SMS -> auto-clears unread for sdrAssigned
    await addDbLeadSms('LEAD-TEST-001', {
      phone: '+15035550101',
      message: 'Happy to call you at 3pm!',
      direction: 'Outbound',
      status: 'SENT',
      user: sdrAssigned,
    });

    const sdrAfterReply = await getDbUnreadSmsSummary(sdrAssigned);
    assert.equal(sdrAfterReply.totalUnread, 0);

    // Prospect sends another inbound SMS -> lead highlights again for both Admin and SDR
    await recordDbInboundSms({
      phone: '+15035550101',
      message: 'Sounds great, talk soon.',
      externalMessageId: 'telnyx-msg-3',
    });

    const adminRehighlighted = await getDbUnreadSmsSummary(adminUser);
    const sdrRehighlighted = await getDbUnreadSmsSummary(sdrAssigned);
    assert.equal(adminRehighlighted.unreadByLead['LEAD-TEST-001']?.unreadCount, 1);
    assert.equal(sdrRehighlighted.unreadByLead['LEAD-TEST-001']?.unreadCount, 1);
    assert.equal(adminRehighlighted.unreadByLead['LEAD-TEST-001']?.latestMessage, 'Sounds great, talk soon.');

    // Inbound feed reflects per-user read/unread accurately
    const adminFeed = await getDbInboundSms(undefined, { user: adminUser, leadIdentifier: 'LEAD-TEST-001' });
    assert.equal(adminFeed.length, 3);
    assert.equal(adminFeed[0].isRead, false);
    assert.equal(adminFeed[1].isRead, true);
  });

  await t.test('Inbound STOP keyword records opt-out on lead while logging SMS', async () => {
    await recordDbInboundSms({
      phone: '+15035550202',
      message: 'STOP',
      externalMessageId: 'telnyx-msg-stop',
    });

    const updatedLead2 = await getDbLeadById('LEAD-TEST-002');
    assert.equal(updatedLead2?.doNotContact, true);
    const adminSummary = await getDbUnreadSmsSummary(adminUser);
    assert.equal(adminSummary.unreadByLead['LEAD-TEST-002']?.unreadCount, 1);

    // Toggling read state back to unread restores unread count for that user only
    const markUnread = await markDbSmsMessagesAsRead({
      user: adminUser,
      leadIdentifier: 'LEAD-TEST-002',
      isRead: false,
    });
    assert.equal(markUnread.status, 'ok');
    assert.equal(markUnread.isRead, false);
    assert.equal(markUnread.unreadCount, 1);

    const lead2Unread = await getDbLeadUnreadSms(adminUser, 'LEAD-TEST-002');
    assert.equal(lead2Unread.status, 'ok');
    if (lead2Unread.status === 'ok') {
      assert.equal(lead2Unread.unreadCount, 1);
    }

    // Non-existent lead returns not_found
    const missing = await markDbSmsMessagesAsRead({
      user: adminUser,
      leadIdentifier: 'DOES-NOT-EXIST',
    });
    assert.equal(missing.status, 'not_found');
  });

  await t.test('markDbSingleSmsMessageAsRead marks ONLY one inbound SMS read and preserves sibling/other-lead unread counts', async () => {
    // Give LEAD-TEST-001 two new unread inbound SMS and keep LEAD-TEST-002 unread
    await recordDbInboundSms({
      phone: '+15035550101',
      message: 'Follow up question 1',
      externalMessageId: 'telnyx-single-1',
    });
    await recordDbInboundSms({
      phone: '+15035550101',
      message: 'Follow up question 2',
      externalMessageId: 'telnyx-single-2',
    });

    const lead1UnreadBefore = await getDbLeadUnreadSms(adminUser, 'LEAD-TEST-001');
    assert.equal(lead1UnreadBefore.status, 'ok');
    if (lead1UnreadBefore.status !== 'ok') return;
    const targetMsgId = lead1UnreadBefore.messages[0].id;
    const beforeCount = lead1UnreadBefore.unreadCount;
    assert.ok(beforeCount >= 2);

    // Restricted SDR without access to LEAD-TEST-001 gets forbidden
    const forbiddenSingle = await markDbSingleSmsMessageAsRead(otherSdr, targetMsgId);
    assert.equal(forbiddenSingle.status, 'forbidden');

    // Non-existent or non-positive message id gets not_found
    const missingSingle = await markDbSingleSmsMessageAsRead(adminUser, 9999999);
    assert.equal(missingSingle.status, 'not_found');
    const invalidSingle = await markDbSingleSmsMessageAsRead(adminUser, 0);
    assert.equal(invalidSingle.status, 'not_found');

    // Mark only the first unread SMS on LEAD-TEST-001 as read
    const singleRes = await markDbSingleSmsMessageAsRead(adminUser, targetMsgId);
    assert.equal(singleRes.status, 'ok');
    if (singleRes.status === 'ok') {
      assert.equal(singleRes.smsMessageId, targetMsgId);
      assert.equal(singleRes.unreadCount, beforeCount - 1);
    }

    // Sibling unread SMS on LEAD-TEST-001 and LEAD-TEST-002 must remain unread
    const lead1UnreadAfter = await getDbLeadUnreadSms(adminUser, 'LEAD-TEST-001');
    assert.equal(lead1UnreadAfter.status, 'ok');
    if (lead1UnreadAfter.status === 'ok') {
      assert.equal(lead1UnreadAfter.unreadCount, beforeCount - 1);
      assert.ok(!lead1UnreadAfter.messages.some((m) => m.id === targetMsgId));
    }

    const lead2UnreadAfter = await getDbLeadUnreadSms(adminUser, 'LEAD-TEST-002');
    assert.equal(lead2UnreadAfter.status, 'ok');
    if (lead2UnreadAfter.status === 'ok') {
      assert.equal(lead2UnreadAfter.unreadCount, 1);
    }
  });
});
