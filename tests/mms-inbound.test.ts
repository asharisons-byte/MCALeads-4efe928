import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  sanitizeMediaUrl,
  isPrivateOrRestrictedHostname,
  normalizeSmsMediaList,
  extractInboundMmsMediaFromWebhook,
  getSmsMediaKind,
  formatMmsPreviewText,
} from '../src/utils/smsMedia.js';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  addDbLeadSms,
  getDbUnreadSmsSummary,
  getDbLeadUnreadSms,
  getDbInboundSms,
  getDbAllSmsMessages,
  getDbLeadSmsHistory,
  getDbSmsMessageForUser,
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

test('MMS Support: URL sanitization, webhook extraction, persistence, history/unread APIs, and RBAC', async (t) => {
  await t.test('Sanitizes media URLs and blocks restricted/private hostnames', () => {
    assert.equal(sanitizeMediaUrl('https://cdn.telnyx.com/media/estimate.jpg'), 'https://cdn.telnyx.com/media/estimate.jpg');
    assert.equal(sanitizeMediaUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeMediaUrl('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(sanitizeMediaUrl('vbscript:msgbox(1)'), null);
    assert.equal(sanitizeMediaUrl('file:///etc/passwd'), null);

    assert.equal(isPrivateOrRestrictedHostname('localhost'), true);
    assert.equal(isPrivateOrRestrictedHostname('127.0.0.1'), true);
    assert.equal(isPrivateOrRestrictedHostname('169.254.169.254'), true);
    assert.equal(isPrivateOrRestrictedHostname('10.12.0.5'), true);
    assert.equal(isPrivateOrRestrictedHostname('192.168.1.20'), true);
    assert.equal(isPrivateOrRestrictedHostname('172.16.5.1'), true);
    assert.equal(isPrivateOrRestrictedHostname('cdn.telnyx.com'), false);

    assert.equal(
      getSmsMediaKind({ url: 'https://cdn.telnyx.com/vector.svg', content_type: 'image/svg+xml' }),
      'file'
    );
    assert.equal(
      getSmsMediaKind({ url: 'https://cdn.telnyx.com/photo.jpg', content_type: 'image/jpeg' }),
      'image'
    );
    assert.equal(
      getSmsMediaKind({ url: 'https://cdn.telnyx.com/clip.mp4', content_type: 'video/mp4' }),
      'video'
    );

    const preview = formatMmsPreviewText('', [
      { url: 'https://cdn.telnyx.com/photo.jpg', content_type: 'image/jpeg' },
    ]);
    assert.equal(preview, '📷 Image attachment');

    const extracted = extractInboundMmsMediaFromWebhook({
      media: [
        { url: 'javascript:alert(1)', content_type: 'image/png' },
        { url: 'https://cdn.telnyx.com/pic.png', content_type: 'image/png', size: 20480 },
      ],
    });
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].url, 'https://cdn.telnyx.com/pic.png');
    assert.equal(extracted[0].filename, 'pic.png');
    assert.equal(extracted[0].size, 20480);
  });

  await t.test('Receives captionless & multi-attachment MMS via Telnyx webhook and exposes mediaUrls across queries', async () => {
    __resetInMemorySmsTestState();
    const admin = __upsertInMemoryUserForTest({
      id: 401,
      uid: 'uid-mms-admin',
      email: 'admin-mms@marketingcharm.com',
      displayName: 'Admin',
      role: 'ADMIN',
    });
    const otherSdr = __upsertInMemoryUserForTest({
      id: 402,
      uid: 'uid-mms-sdr',
      email: 'other-sdr@marketingcharm.com',
      displayName: 'Other SDR',
      role: 'SDR',
    });

    const lead = await createDbLead({
      lead_id: 'LEAD-MMS-001',
      business_name: 'Beacon Electric Inc',
      phone: '(503) 555-7788',
      phone_e164: '+15035557788',
      assignedUserId: 999,
    });
    assert.ok(lead && 'leadId' in lead);

    const signer = setupTestTelnyxWebhookKeys();
    const { server, baseUrl } = await startTestServer();
    try {
      // 1. Captionless photo MMS (previously rendered Blank)
      const payload1 = JSON.stringify({
        data: {
          id: 'evt-mms-1',
          event_type: 'message.received',
          occurred_at: new Date().toISOString(),
          payload: {
            id: 'telnyx-mms-1',
            direction: 'inbound',
            type: 'MMS',
            from: { phone_number: '+15035557788' },
            to: [{ phone_number: '+15035550000' }],
            text: '',
            media: [
              {
                url: 'https://cdn.telnyx.com/media/site-photo.jpg',
                content_type: 'image/jpeg',
                size: 145200,
              },
            ],
          },
        },
      });
      const webhookRes1 = await fetch(`${baseUrl}/api/sms/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signer.signBody(payload1) },
        body: payload1,
      });
      assert.equal(webhookRes1.status, 200);
      const body1: any = await webhookRes1.json();
      assert.equal(body1.success, true);
      assert.equal(body1.mediaCount, 1);

      // 2. Second captionless MMS within 2 minutes (must NOT be suppressed as duplicate of #1)
      const payload2 = JSON.stringify({
        data: {
          id: 'evt-mms-2',
          event_type: 'message.received',
          occurred_at: new Date().toISOString(),
          payload: {
            id: 'telnyx-mms-2',
            direction: 'inbound',
            type: 'MMS',
            from: { phone_number: '+15035557788' },
            to: [{ phone_number: '+15035550000' }],
            text: '',
            subject: 'Invoice copy',
            media: [
              {
                url: 'https://cdn.telnyx.com/media/invoice.pdf',
                content_type: 'application/pdf',
                size: 55100,
              },
              {
                url: 'https://cdn.telnyx.com/media/panel-box.png',
                content_type: 'image/png',
              },
            ],
          },
        },
      });
      const webhookRes2 = await fetch(`${baseUrl}/api/sms/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signer.signBody(payload2) },
        body: payload2,
      });
      assert.equal(webhookRes2.status, 200);
      const body2: any = await webhookRes2.json();
      assert.equal(body2.mediaCount, 2);

      // 3. Form-urlencoded MMS webhook (signed)
      const formBody = new URLSearchParams({
        MessageSid: 'SM_TWILIO_MMS_1',
        From: '+15035557788',
        To: '+15035550000',
        Body: '',
        NumMedia: '1',
        MediaUrl0: 'https://api.twilio.com/media/jobsite.webp',
        MediaContentType0: 'image/webp',
      }).toString();
      const webhookRes3 = await fetch(`${baseUrl}/api/sms/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...signer.signBody(formBody),
        },
        body: formBody,
      });
      assert.equal(webhookRes3.status, 200);
      const body3: any = await webhookRes3.json();
      assert.equal(body3.mediaCount, 1);

      // Verify media proxy requires auth
      const unauthProxy = await fetch(`${baseUrl}/api/sms/media-proxy?smsId=${body1.smsId}&idx=0`);
      assert.equal(unauthProxy.status, 401);

      // Verify repository queries return non-blank summaries and full mediaUrls
      const allMsgs = await getDbAllSmsMessages({ user: admin, leadIdentifier: 'LEAD-MMS-001' });
      assert.equal(allMsgs.length, 3);

      const history = await getDbLeadSmsHistory({ user: admin, leadIdentifier: 'LEAD-MMS-001' });
      assert.equal(history.status, 'ok');
      if (history.status === 'ok') {
        assert.equal(history.messages.length, 3);
        const first = history.messages.find((m: any) => m.externalMessageId === 'telnyx-mms-1');
        assert.ok(first);
        assert.equal(first.mediaUrls?.length, 1);
        assert.equal(first.mediaUrls[0].url, 'https://cdn.telnyx.com/media/site-photo.jpg');

        const second = history.messages.find((m: any) => m.externalMessageId === 'telnyx-mms-2');
        assert.ok(second);
        assert.equal(second.message, 'Subject: Invoice copy');
        assert.equal(second.mediaUrls?.length, 2);
      }

      const inbound = await getDbInboundSms(undefined, { user: admin, leadIdentifier: 'LEAD-MMS-001' });
      assert.equal(inbound.length, 3);

      const summary = await getDbUnreadSmsSummary(admin, { includeMessages: true });
      const leadSummary = summary.unreadByLead['LEAD-MMS-001'];
      assert.ok(leadSummary);
      assert.equal(leadSummary.unreadCount, 3);
      assert.ok(leadSummary.latestMessage.length > 0, 'MMS unread snippet must never be blank');

      const leadUnread = await getDbLeadUnreadSms(admin, 'LEAD-MMS-001');
      assert.equal(leadUnread.status, 'ok');
      if (leadUnread.status === 'ok') {
        assert.equal(leadUnread.messages.length, 3);
        assert.ok(leadUnread.messages.every((m: any) => Array.isArray(m.mediaUrls) && m.mediaUrls.length > 0));
      }

      // Verify addDbLeadSms preserves distinct captionless MMS messages
      const outMms1 = await addDbLeadSms('LEAD-MMS-001', {
        message: '',
        mediaUrls: [{ url: 'https://cdn.telnyx.com/out1.jpg', content_type: 'image/jpeg' }],
        direction: 'Outbound',
        externalMessageId: 'out-mms-1',
      });
      const outMms2 = await addDbLeadSms('LEAD-MMS-001', {
        message: '',
        mediaUrls: [{ url: 'https://cdn.telnyx.com/out2.jpg', content_type: 'image/jpeg' }],
        direction: 'Outbound',
        externalMessageId: 'out-mms-2',
      });
      assert.notEqual(outMms1.id, outMms2.id);

      // Verify RBAC for media lookup
      const adminAccess = await getDbSmsMessageForUser(admin, Number(body1.smsId));
      assert.equal(adminAccess.status, 'ok');
      const sdrForbidden = await getDbSmsMessageForUser(otherSdr, Number(body1.smsId));
      assert.equal(sdrForbidden.status, 'forbidden');
    } finally {
      signer.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
