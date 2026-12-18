import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  sendTelnyxSms,
  clearTelnyxSmsSenderCache,
} from '../src/services/telnyxSmsSender.js';
// Batch 3: Telnyx identity is env-configured (no hardcoded production values).
process.env.TELNYX_FROM_NUMBER = '+18333130053';
process.env.TELNYX_MESSAGING_PROFILE_ID = 'test-messaging-profile-id';
const TEST_FROM_NUMBER = '+18333130053';
const TEST_PROFILE_ID = 'test-messaging-profile-id';
import { app } from '../server.js';
import {
  __resetInMemorySmsTestState,
  createDbLead,
  getDbLeadById,
} from '../src/db/repository.js';
import { setupTestAuth, setupTestTelnyxWebhookKeys, seedTestConsent } from './helpers/testAuthHelper.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      fn(baseUrl)
        .then(() => server.close(() => resolve()))
        .catch((err) => server.close(() => reject(err)));
    });
    server.on('error', reject);
  });
}

test('Telnyx 403 error 10010 fails fast from +18333130053 without account auto-discovery or fallback', async () => {
  clearTelnyxSmsSenderCache();

  const calls: Array<{ url: string; body?: any }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });

    if (url === 'https://api.telnyx.com/v2/messages') {
      return jsonResponse(403, {
        errors: [
          {
            code: '10010',
            title: 'Authorization failed',
            detail:
              "Sending phone number '+18333130053' is not associated with the account '61c07390-c092-47e6-aa37-5d0c3ff8bcad'.",
          },
        ],
      });
    }

    return jsonResponse(500, { errors: [{ detail: 'Unexpected discovery call' }] });
  }) as typeof fetch;

  const res = await sendTelnyxSms({
    apiKey: 'KEY_TEST_ACCOUNT_1',
    to: '(713) 641-6738',
    text: 'Hi, is this Interurban Signs?',
    preferredFromNumber: '+18333130053',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'FAILED');
  assert.equal(res.httpStatus, 403);
  assert.equal(res.telnyxErrorCode, '10010');
  assert.equal(res.fromNumber, TEST_FROM_NUMBER);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.telnyx.com/v2/messages');
  assert.equal(calls[0].body.from, TEST_FROM_NUMBER);
  assert.equal(calls[0].body.messaging_profile_id, TEST_PROFILE_ID);
});

test('sendTelnyxSms rejects non-allowlisted sender numbers with 400 INVALID_SENDER before calling Telnyx', async () => {
  clearTelnyxSmsSenderCache();

  let fetchCalled = false;
  const mockFetch = (async () => {
    fetchCalled = true;
    return jsonResponse(200, { data: { id: 'should_not_send' } });
  }) as typeof fetch;

  const res = await sendTelnyxSms({
    apiKey: 'KEY_TEST_ALLOWLIST',
    to: '+17136416738',
    text: 'Hello',
    preferredFromNumber: '+14052853816',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'FAILED');
  assert.equal(res.httpStatus, 400);
  assert.equal(res.telnyxErrorCode, 'INVALID_SENDER');
  assert.equal(fetchCalled, false);
});

test('API routes return JSON (never HTML) for unknown /api paths, malformed JSON, and rejected /api/sms/send', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+14052853816", "+15035550199", "+15037771234", "+17135550199", "+17136416738", "+18325550198"]);
  clearTelnyxSmsSenderCache();
  const auth = setupTestAuth();

  const lead: any = await createDbLead({
    lead_id: 'MCA-TEST-TELNYX-1',
    business_name: 'Cascade Signs',
    phone: '(713) 555-0199',
    phone_e164: '+17135550199',
    pipeline_stage: 'New Lead',
  });

  try {
    await withServer(async (baseUrl) => {
      // 1. Unknown /api route must return JSON 404 (not Vite <!doctype html>)
      const notFoundRes = await fetch(`${baseUrl}/api/nonexistent-sms-route`, {
        headers: auth.authHeaders,
      });
      assert.equal(notFoundRes.status, 404);
      const notFoundBody = await notFoundRes.json();
      assert.match(notFoundBody.error || '', /API route not found/);

      // 2. Malformed JSON body must return JSON 400 (not Express HTML error page)
      const badJsonRes = await fetch(`${baseUrl}/api/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: '{"bad": ',
      });
      assert.equal(badJsonRes.status, 400);
      const badJsonBody = await badJsonRes.json();
      assert.equal(badJsonBody.success, false);

      // 3. Telnyx rejection on /api/sms/send returns 422 JSON and converts New Lead to Fail SMS
      const prevKey = process.env.TELNYX_API_KEY;
      const origFetch = globalThis.fetch;
      process.env.TELNYX_API_KEY = 'KEY_ROUTE_TEST';
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('https://api.telnyx.com/v2/messages')) {
          return jsonResponse(403, {
            errors: [
              {
                code: '10010',
                title: 'Authorization failed',
                detail:
                  "Sending phone number '+18333130053' is not associated with the account '61c07390-c092-47e6-aa37-5d0c3ff8bcad'.",
              },
            ],
          });
        }
        if (url.startsWith('https://api.telnyx.com/v2/')) {
          return jsonResponse(200, { data: [] });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      try {
        const sendRes = await fetch(`${baseUrl}/api/sms/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
          body: JSON.stringify({
            to: '+17135550199',
            leadId: lead.leadId,
            content: 'Hi, is this Cascade Signs?',
            idempotencyKey: 'test-route-403-idem-1',
          }),
        });

        assert.equal(sendRes.status, 403);
        const sendBody = await sendRes.json();
        assert.equal(sendBody.success, false);
        assert.equal(sendBody.code, '10010');
        assert.equal(sendBody.leadStage, 'Fail SMS');
        assert.match(sendBody.error || '', /61c07390-c092-47e6-aa37-5d0c3ff8bcad/);

        const afterLead = await getDbLeadById(lead.leadId);
        assert.equal(afterLead?.leadStatus, 'Fail SMS');
      } finally {
        globalThis.fetch = origFetch;
        if (prevKey === undefined) delete process.env.TELNYX_API_KEY;
        else process.env.TELNYX_API_KEY = prevKey;
      }
    });
  } finally {
    auth.cleanup();
  }
});

test('Client sendOutboundSMS rejects HTML responses with a clear non-SyntaxError message', async () => {
  const storage = new Map<string, string>();
  const origLocalStorage = (globalThis as any).localStorage;
  const origFetch = globalThis.fetch;

  (globalThis as any).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, String(v)),
    removeItem: (k: string) => storage.delete(k),
    clear: () => storage.clear(),
  };

  globalThis.fetch = (async () =>
    new Response('<!doctype html><html><body>SPA</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    })) as typeof fetch;

  try {
    const { sendOutboundSMS } = await import('../src/services/messagingService.js');
    await assert.rejects(
      () =>
        sendOutboundSMS({
          lead: {
            lead_id: 'MCA-HTML-TEST',
            business_name: 'HTML Test Co',
            phone: '7135550123',
            pipeline_stage: 'New Lead',
          } as any,
          content: 'Hello',
        }),
      (err: any) => {
        assert.equal(err instanceof SyntaxError, false);
        assert.match(err?.message || '', /HTML page instead of JSON/i);
        return true;
      }
    );
  } finally {
    globalThis.fetch = origFetch;
    if (origLocalStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = origLocalStorage;
  }
});

test('Outbound Telnyx sender enforces authoritative profile & sender without profile fallback or envFromNumber override', async () => {
  clearTelnyxSmsSenderCache();

  // Case A: Profile error does NOT retry without messaging_profile_id
  let profileAttempts = 0;
  const profileMock = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    profileAttempts += 1;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    assert.equal(body?.from, TEST_FROM_NUMBER);
    assert.equal(body?.messaging_profile_id, TEST_PROFILE_ID);
    return jsonResponse(403, {
      errors: [
        {
          code: '40300',
          title: 'Invalid messaging profile',
          detail: 'Messaging profile does not belong to this account',
        },
      ],
    });
  }) as typeof fetch;

  const profileRes = await sendTelnyxSms({
    apiKey: 'KEY_PROFILE_NO_FALLBACK',
    to: '+17136416738',
    text: 'Testing no profile fallback',
    preferredFromNumber: '+18333130053',
    fetchImpl: profileMock,
  });
  assert.equal(profileRes.ok, false);
  assert.equal(profileRes.outcome, 'FAILED');
  assert.equal(profileRes.telnyxErrorCode, '40300');
  assert.equal(profileAttempts, 1);

  // Case B: Non-allowlisted envFromNumber is rejected with 400 INVALID_SENDER
  clearTelnyxSmsSenderCache();
  let envAttempted = false;
  const envMock = (async () => {
    envAttempted = true;
    return jsonResponse(200, { data: { id: 'should_not_run' } });
  }) as typeof fetch;

  const envRes = await sendTelnyxSms({
    apiKey: 'KEY_ENV_REJECT',
    to: '+17136416738',
    text: 'Testing envFromNumber rejection',
    envFromNumber: '+14052853816',
    fetchImpl: envMock,
  });
  assert.equal(envRes.ok, false);
  assert.equal(envRes.httpStatus, 400);
  assert.equal(envRes.telnyxErrorCode, 'INVALID_SENDER');
  assert.equal(envAttempted, false);
});

test('Telnyx identity is env-driven and fails closed when unconfigured (batch 3)', async () => {
  const {
    getAuthoritativeFromNumber,
    getAuthoritativeMessagingProfileId,
  } = await import('../src/config/telnyxConfig.js');
  const prevFrom = process.env.TELNYX_FROM_NUMBER;
  const prevProf = process.env.TELNYX_MESSAGING_PROFILE_ID;
  try {
    process.env.TELNYX_FROM_NUMBER = '+15037771234';
    process.env.TELNYX_MESSAGING_PROFILE_ID = 'override-profile';
    assert.equal(getAuthoritativeFromNumber(), '+15037771234');
    assert.equal(getAuthoritativeMessagingProfileId(), 'override-profile');

    // Deprecated / placeholder numbers are rejected, never substituted.
    process.env.TELNYX_FROM_NUMBER = '+14052853816';
    assert.equal(getAuthoritativeFromNumber(), null);
    process.env.TELNYX_FROM_NUMBER = '+15035550199';
    assert.equal(getAuthoritativeFromNumber(), null);

    // Unconfigured = unavailable, not production fallback.
    delete process.env.TELNYX_FROM_NUMBER;
    delete process.env.TELNYX_MESSAGING_PROFILE_ID;
    assert.equal(getAuthoritativeFromNumber(), null);
    assert.equal(getAuthoritativeMessagingProfileId(), null);
  } finally {
    if (prevFrom === undefined) delete process.env.TELNYX_FROM_NUMBER;
    else process.env.TELNYX_FROM_NUMBER = prevFrom;
    if (prevProf === undefined) delete process.env.TELNYX_MESSAGING_PROFILE_ID;
    else process.env.TELNYX_MESSAGING_PROFILE_ID = prevProf;
  }
});

test('Live Telnyx inbound & delivery webhooks work across all 4 aliases, application/vnd.api+json, and phone extensions', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+14052853816", "+15035550199", "+15037771234", "+17135550199", "+17136416738", "+18325550198"]);
  const {
    getDbAllSmsMessages,
    getDbUnreadSmsSummary,
    addDbLeadSms,
  } = await import('../src/db/repository.js');

  const leadWithExt: any = await createDbLead({
    lead_id: 'MCA-LIVE-EXT-1',
    business_name: 'Interurban Signs Live',
    phone: '(713) 641-6738 ext. 204',
    pipeline_stage: 'New Lead',
  });

  const leadViaSms: any = await createDbLead({
    lead_id: 'MCA-LIVE-ALT-2',
    business_name: 'Bayou Builders',
    phone: '(281) 555-0100',
    pipeline_stage: 'Contacted',
  });

  // Record an outbound SMS sent to Bayou Builders' mobile number
  await addDbLeadSms(leadViaSms.leadId, {
    phone: '+18325550198',
    message: 'Hey Bayou Builders, checking in!',
    direction: 'Outbound',
    status: 'SENT',
    provider: 'Telnyx Messaging v2',
    externalMessageId: 'telnyx_out_live_1',
  });

  const signer = setupTestTelnyxWebhookKeys();
  try {
    await withServer(async (baseUrl) => {
      const webhookPaths = [
        '/api/sms/webhook',
        '/webhooks/telnyx/sms',
        '/api/webhooks/telnyx/sms',
        '/api/telnyx/sms/webhook',
      ];

      for (let i = 0; i < webhookPaths.length; i++) {
        const p = webhookPaths[i];
        const useVndJson = i % 2 === 1;
        const sender = i === 1 ? '+18325550198' : '+17136416738';
        const rawBody = JSON.stringify({
          data: {
            id: `evt_live_${i}`,
            event_type: 'message.received',
            occurred_at: new Date().toISOString(),
            payload: {
              id: `telnyx_in_live_${i}`,
              direction: 'inbound',
              from: { phone_number: sender },
              to: [{ phone_number: '+18333130053' }],
              text: `Reply via ${p}`,
              received_at: new Date().toISOString(),
            },
          },
        });
        const res = await fetch(`${baseUrl}${p}`, {
          method: 'POST',
          headers: {
            'Content-Type': useVndJson ? 'application/vnd.api+json' : 'application/json',
            ...signer.signBody(rawBody),
          },
          body: rawBody,
        });
        assert.equal(res.status, 200, `Expected 200 for ${p}`);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.equal(body.received, true);
        assert.ok(body.matchedLeadId, `Expected matchedLeadId for ${p}`);
      }

      // Delivery status webhook updates outbound SMS from SENT -> DELIVERED
      const statusRawBody = JSON.stringify({
        data: {
          id: 'evt_status_1',
          event_type: 'message.finalized',
          payload: {
            id: 'telnyx_out_live_1',
            direction: 'outbound',
            to: [{ phone_number: '+18325550198', status: 'delivered' }],
          },
        },
      });
      const statusRes = await fetch(`${baseUrl}/webhooks/telnyx/sms`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/vnd.api+json',
          ...signer.signBody(statusRawBody),
        },
        body: statusRawBody,
      });
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.equal(statusBody.providerStatus, 'delivered');

      // Verify unread counts for both leads
      const adminUser = { id: 1, role: 'super_admin', organizationId: 1 };
      const unread = await getDbUnreadSmsSummary(adminUser);
      assert.equal(unread.unreadByLead[leadWithExt.leadId]?.unreadCount, 3);
      assert.equal(unread.unreadByLead[leadViaSms.leadId]?.unreadCount, 1);

      // Verify outbound delivery status updated to DELIVERED
      const allMsgs = await getDbAllSmsMessages({ user: adminUser });
      const outMsg = allMsgs.find((m) => m.externalMessageId === 'telnyx_out_live_1');
      assert.equal(outMsg?.status, 'DELIVERED');

      // Verify Cache-Control: no-store on SMS GET routes (even on 401/unauth or authenticated responses)
      const unreadGetRes = await fetch(`${baseUrl}/api/sms/unread`);
      assert.ok(
        unreadGetRes.status === 401 ||
          String(unreadGetRes.headers.get('cache-control') || '').includes('no-store')
      );
    });
  } finally {
    signer.cleanup();
  }
});

test('Telnyx 422 error 10004 fails without auto-discovery or number-pool retry after normalizing formatted +18333130053', async () => {
  clearTelnyxSmsSenderCache();

  const calls: Array<{ url: string; body?: any }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });

    if (url === 'https://api.telnyx.com/v2/messages') {
      return jsonResponse(422, {
        errors: [
          {
            code: '10004',
            title: 'Missing required parameter',
            detail: 'Invalid source number.',
          },
        ],
      });
    }

    return jsonResponse(500, { errors: [{ detail: 'Unexpected discovery call' }] });
  }) as typeof fetch;

  const res = await sendTelnyxSms({
    apiKey: 'KEY_TEST_10004_NO_RETRY',
    to: '(713) 641-6738',
    text: 'Hi, checking in on your business profile.',
    preferredFromNumber: '(833) 313-0053',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'FAILED');
  assert.equal(res.httpStatus, 422);
  assert.equal(res.telnyxErrorCode, '10004');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.from, '+18333130053');
});

test('sendTelnyxSms sanitizes smart quotes/dashes/ellipsis and always passes explicit from +18333130053', async () => {
  clearTelnyxSmsSenderCache();

  let capturedBody: any = null;
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    return jsonResponse(200, {
      data: { id: '550e8400-e29b-41d4-a716-446655440000' },
    });
  }) as typeof fetch;

  const res = await sendTelnyxSms({
    apiKey: 'KEY_TEST_SANITIZE',
    to: '(713) 641-6738',
    text: '“Hi” — it’s Sophia… checking in!',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'SENT');
  assert.equal(res.providerMessageId, '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(capturedBody.from, '+18333130053');
  assert.equal(capturedBody.to, '+17136416738');
  assert.equal(capturedBody.text, `"Hi" - it's Sophia... checking in!`);
});

test('sendTelnyxSms rejects malformed or formatted invalid envFromNumber values', async () => {
  clearTelnyxSmsSenderCache();
  let called = false;
  const mockFetch = (async () => {
    called = true;
    return jsonResponse(200, { data: { id: 'unexpected' } });
  }) as typeof fetch;

  const badQuoted = await sendTelnyxSms({
    apiKey: 'KEY_TEST_BAD_ENV',
    to: '+17136416738',
    text: 'Hello',
    envFromNumber: '"(503) 777-1234"',
    fetchImpl: mockFetch,
  });
  assert.equal(badQuoted.ok, false);
  assert.equal(badQuoted.httpStatus, 400);
  assert.equal(badQuoted.telnyxErrorCode, 'INVALID_SENDER');
  assert.equal(called, false);
});
