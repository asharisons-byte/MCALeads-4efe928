import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  addDbLeadSms,
  getDbAllSmsMessages,
  getDbInboundSms,
  getDbLeadSmsHistory,
  getDbLeadUnreadSms,
  getDbSmsMessageForUser,
  getDbUnreadSmsSummary,
  getDbWebhookEvents,
  markDbSingleSmsMessageAsRead,
  markDbSmsMessagesAsRead,
  recordDbWebhookEvent,
} from '../src/db/repository.js';
import { collectSmsConversationsForAnalysis } from '../src/db/smsAnalysisRepository.js';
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

test('Unlinked / Unknown-Number SMS & MMS Persistence, RBAC, Read-State, and Expanded Webhook Logs', async (t) => {
  await t.test('Persists unlinked Google Voice SMS & MMS, enforces SDR RBAC, clears read state, and supports outbound reply', async () => {
    __resetInMemorySmsTestState();

    const admin = __upsertInMemoryUserForTest({
      id: 701,
      uid: 'uid-unlinked-admin',
      email: 'admin-unlinked@marketingcharm.com',
      displayName: 'Admin Director',
      role: 'ADMIN',
    });
    const sdr = __upsertInMemoryUserForTest({
      id: 702,
      uid: 'uid-unlinked-sdr',
      email: 'sdr-unlinked@marketingcharm.com',
      displayName: 'Restricted SDR',
      role: 'SDR',
    });

    const gvPhone = '+15035558899';
    const syntheticKey = 'unlinked:5035558899';

    const signer = setupTestTelnyxWebhookKeys();
    const { server, baseUrl } = await startTestServer();
    try {
      // 1. Inbound text SMS from unknown Google Voice number
      const smsRawBody = JSON.stringify({
        data: {
          id: 'evt-gv-sms-1',
          event_type: 'message.received',
          occurred_at: new Date().toISOString(),
          payload: {
            id: 'telnyx-gv-sms-1',
            direction: 'inbound',
            type: 'SMS',
            from: { phone_number: gvPhone },
            to: [{ phone_number: '+15035550000' }],
            text: 'Hey this is my Google Voice number testing inbound SMS!',
          },
        },
      });
      const resSms = await fetch(`${baseUrl}/api/sms/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signer.signBody(smsRawBody) },
        body: smsRawBody,
      });
      assert.equal(resSms.status, 200);
      const bodySms: any = await resSms.json();
      assert.equal(bodySms.success, true);
      assert.equal(bodySms.matchedLeadId, null);
      assert.ok(typeof bodySms.smsId === 'number');

      // 2. Inbound captionless MMS from same unknown Google Voice number
      const mmsRawBody = JSON.stringify({
        data: {
          id: 'evt-gv-mms-2',
          event_type: 'message.received',
          occurred_at: new Date().toISOString(),
          payload: {
            id: 'telnyx-gv-mms-2',
            direction: 'inbound',
            type: 'MMS',
            from: { phone_number: gvPhone },
            to: [{ phone_number: '+15035550000' }],
            text: '',
            media: [
              {
                url: 'https://cdn.telnyx.com/media/gv-photo.jpg',
                content_type: 'image/jpeg',
                size: 82400,
              },
            ],
          },
        },
      });
      const resMms = await fetch(`${baseUrl}/api/sms/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signer.signBody(mmsRawBody) },
        body: mmsRawBody,
      });
      assert.equal(resMms.status, 200);
      const bodyMms: any = await resMms.json();
      assert.equal(bodyMms.success, true);
      assert.equal(bodyMms.matchedLeadId, null);
      assert.equal(bodyMms.mediaCount, 1);

      // Admin visibility across all SMS queries
      const adminAll = await getDbAllSmsMessages({ user: admin });
      assert.equal(adminAll.length, 2);
      assert.ok(adminAll.every((m: any) => m.isUnlinked === true && m.leadId === syntheticKey));

      const adminInbound = await getDbInboundSms(undefined, { user: admin });
      assert.equal(adminInbound.length, 2);

      const adminSummary = await getDbUnreadSmsSummary(admin, { includeMessages: true });
      const unlinkedUnread = adminSummary.unreadByLead[syntheticKey];
      assert.ok(unlinkedUnread, 'Admin unread summary must include unlinked:<last10>');
      assert.equal(unlinkedUnread.unreadCount, 2);
      assert.equal(unlinkedUnread.isUnlinked, true);
      assert.equal(unlinkedUnread.leadDbId, null);
      assert.ok(unlinkedUnread.latestMessage.length > 0, 'Captionless MMS summary must not be blank');

      const adminLeadUnread = await getDbLeadUnreadSms(admin, syntheticKey);
      assert.equal(adminLeadUnread.status, 'ok');
      if (adminLeadUnread.status === 'ok') {
        assert.equal(adminLeadUnread.messages.length, 2);
      }

      const adminHistory = await getDbLeadSmsHistory({ user: admin, leadIdentifier: syntheticKey });
      assert.equal(adminHistory.status, 'ok');
      if (adminHistory.status === 'ok') {
        assert.equal(adminHistory.messages.length, 2);
        const mmsRow = adminHistory.messages.find((m: any) => m.externalMessageId === 'telnyx-gv-mms-2');
        assert.ok(mmsRow);
        assert.equal(mmsRow.mediaUrls?.length, 1);
      }

      // Media proxy RBAC
      const adminMedia = await getDbSmsMessageForUser(admin, Number(bodyMms.smsId));
      assert.equal(adminMedia.status, 'ok');

      // Analyzer collection surfaces unknown number for Admin with non-blank MMS preview
      const adminConvs = await collectSmsConversationsForAnalysis({ user: admin });
      const gvConv = adminConvs.find((c) => c.phoneLast10 === '5035558899');
      assert.ok(gvConv, 'Analyzer should include unknown Google Voice conversation');
      assert.equal(gvConv.isLinkedToLead, false);
      assert.equal(gvConv.totalMessageCount, 2);
      assert.ok((gvConv.latestIncomingMessage || '').length > 0);

      // Strict RBAC: SDR must NOT see unlinked messages anywhere
      assert.equal((await getDbAllSmsMessages({ user: sdr })).length, 0);
      assert.equal((await getDbInboundSms(undefined, { user: sdr })).length, 0);
      const sdrSummary = await getDbUnreadSmsSummary(sdr, { includeMessages: true });
      assert.equal(sdrSummary.totalUnread, 0);
      assert.equal(sdrSummary.unreadByLead[syntheticKey], undefined);
      assert.equal((await getDbLeadUnreadSms(sdr, syntheticKey)).status, 'forbidden');
      assert.equal((await getDbLeadSmsHistory({ user: sdr, leadIdentifier: syntheticKey })).status, 'forbidden');
      assert.equal((await getDbSmsMessageForUser(sdr, Number(bodyMms.smsId))).status, 'forbidden');
      const sdrConvs = await collectSmsConversationsForAnalysis({ user: sdr });
      assert.equal(sdrConvs.length, 0);

      // Single message read + full thread read clear unread state
      const singleRead = await markDbSingleSmsMessageAsRead(admin, Number(bodySms.smsId));
      assert.equal(singleRead.status, 'ok');
      if (singleRead.status === 'ok') {
        assert.equal(singleRead.unreadCount, 1);
      }

      const bulkRead = await markDbSmsMessagesAsRead({
        user: admin,
        leadIdentifier: syntheticKey,
      });
      assert.equal(bulkRead.status, 'ok');
      if (bulkRead.status === 'ok') {
        assert.equal(bulkRead.unreadCount, 0);
      }

      // Outbound reply to unlinked thread persists cleanly
      const outbound = await addDbLeadSms(syntheticKey, {
        phone: gvPhone,
        message: 'Got your Google Voice message and image!',
        direction: 'Outbound',
        status: 'SENT',
        externalMessageId: 'out-gv-reply-1',
      });
      assert.equal(outbound.leadId, null);
      const historyAfterReply = await getDbLeadSmsHistory({
        user: admin,
        leadIdentifier: syntheticKey,
      });
      assert.equal(historyAfterReply.status, 'ok');
      if (historyAfterReply.status === 'ok') {
        assert.equal(historyAfterReply.messages.length, 3);
      }
    } finally {
      signer.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await t.test('Webhook Events Log supports > 50 events, status/search filtering, and HTTP query params', async () => {
    __resetInMemorySmsTestState();

    for (let i = 1; i <= 120; i++) {
      await recordDbWebhookEvent({
        provider: 'Telnyx',
        eventType: 'message.received',
        externalEventId: `evt-bulk-${i}`,
        processingStatus: i % 10 === 0 ? 'UNMATCHED_LEAD' : 'PROCESSED',
        payloadReference: {
          from: i === 110 ? '+15035558899' : `+1503555${String(1000 + i)}`,
          to: '+15035550000',
          mediaCount: i === 110 ? 2 : 0,
        },
      });
    }

    // Default limit exceeds legacy 50-row cap
    const defaultEvents = await getDbWebhookEvents();
    assert.equal(defaultEvents.length, 120);

    // Filter by status and search
    const unmatched = await getDbWebhookEvents({
      limit: 500,
      status: 'UNMATCHED_LEAD',
      search: '5035558899',
    });
    assert.equal(unmatched.length, 1);
    assert.equal(unmatched[0].externalEventId, 'evt-bulk-110');

    const auth = setupTestAuth();
    const { server, baseUrl } = await startTestServer();
    try {
      const res = await fetch(
        `${baseUrl}/api/integrations/webhooks/history?limit=150&status=UNMATCHED_LEAD&search=5035558899`,
        { headers: auth.authHeaders }
      );
      assert.equal(res.status, 200);
      const data: any = await res.json();
      assert.equal(data.events.length, 1);
      assert.equal(data.events[0].externalEventId, 'evt-bulk-110');
      assert.equal(data.limit, 150);

      const resAll = await fetch(`${baseUrl}/api/integrations/webhooks/history`, {
        headers: auth.authHeaders,
      });
      assert.equal(resAll.status, 200);
      const allData: any = await resAll.json();
      assert.equal(allData.events.length, 120);
    } finally {
      auth.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
