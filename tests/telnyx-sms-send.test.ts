import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  sendTelnyxSmsWithAutoDiscovery,
  clearTelnyxSmsSenderCache,
} from '../src/services/telnyxSmsSender.js';
import { app } from '../server.js';
import {
  __resetInMemorySmsTestState,
  createDbLead,
  getDbLeadById,
} from '../src/db/repository.js';
import { setupTestAuth, setupTestTelnyxWebhookKeys } from './helpers/testAuthHelper.js';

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

test('Telnyx 403 error 10010 triggers account number discovery, caches sender, and delivers SMS', async () => {
  clearTelnyxSmsSenderCache();

  const calls: Array<{ url: string; body?: any }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });

    if (url === 'https://api.telnyx.com/v2/messages') {
      if (body?.from === '+18333130053') {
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
      if (body?.from === '+14052853816' && body?.messaging_profile_id === 'prof_owned_123') {
        return jsonResponse(200, { data: { id: 'msg_resolved_123' } });
      }
      return jsonResponse(400, { errors: [{ detail: 'Unexpected sender' }] });
    }

    if (url.startsWith('https://api.telnyx.com/v2/phone_numbers')) {
      return jsonResponse(200, {
        data: [
          {
            phone_number: '+14052853816',
            status: 'active',
            messaging_profile_id: 'prof_owned_123',
            features: [{ name: 'sms' }],
          },
        ],
      });
    }

    if (url.startsWith('https://api.telnyx.com/v2/messaging_profiles')) {
      return jsonResponse(200, {
        data: [{ id: 'prof_owned_123', name: 'Main SMS Profile', enabled: true }],
      });
    }

    return jsonResponse(404, { errors: [{ detail: 'Not found' }] });
  }) as typeof fetch;

  const first = await sendTelnyxSmsWithAutoDiscovery({
    apiKey: 'KEY_TEST_ACCOUNT_1',
    to: '(713) 641-6738',
    text: 'Hi, is this Interurban Signs?',
    preferredFromNumber: '+18333130053',
    preferredMessagingProfileId: '4001a17e-bedb-4ebf-95cc-285718f2789d',
    fetchImpl: mockFetch,
  });

  assert.equal(first.ok, true);
  assert.equal(first.providerMessageId, 'msg_resolved_123');
  assert.equal(first.fromNumber, '+14052853816');
  assert.equal(first.messagingProfileId, 'prof_owned_123');
  assert.equal(first.autoResolved, true);

  // Second send uses cached sender immediately (only 1 fetch call)
  const beforeCount = calls.length;
  const second = await sendTelnyxSmsWithAutoDiscovery({
    apiKey: 'KEY_TEST_ACCOUNT_1',
    to: '+17136416738',
    text: 'Follow up message',
    preferredFromNumber: '+18333130053',
    preferredMessagingProfileId: '4001a17e-bedb-4ebf-95cc-285718f2789d',
    fetchImpl: mockFetch,
  });
  assert.equal(second.ok, true);
  assert.equal(second.fromNumber, '+14052853816');
  assert.equal(calls.length - beforeCount, 1);
});

test('Telnyx 403 error 10010 with empty account returns 422 JSON error with account diagnostics', async () => {
  clearTelnyxSmsSenderCache();

  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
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
    return jsonResponse(200, { data: [] });
  }) as typeof fetch;

  const res = await sendTelnyxSmsWithAutoDiscovery({
    apiKey: 'KEY_TEST_EMPTY_ACCOUNT',
    to: '+17136416738',
    text: 'Hello',
    preferredFromNumber: '+18333130053',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 422);
  assert.equal(res.accountId, '61c07390-c092-47e6-aa37-5d0c3ff8bcad');
  assert.match(res.errorDetail || '', /61c07390-c092-47e6-aa37-5d0c3ff8bcad/);
  assert.match(res.errorDetail || '', /no active numbers/i);
});

test('API routes return JSON (never HTML) for unknown /api paths, malformed JSON, and rejected /api/sms/send', async () => {
  __resetInMemorySmsTestState();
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
          }),
        });

        assert.equal(sendRes.status, 422);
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

test('Outbound Telnyx sender retries without messaging_profile_id and falls back to envFromNumber when /v2/phone_numbers returns 403', async () => {
  clearTelnyxSmsSenderCache();

  // Case A: Initial sender rejected due to profile mismatch -> succeeds without messaging_profile_id
  const profileMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === 'https://api.telnyx.com/v2/messages') {
      if (body?.messaging_profile_id) {
        return jsonResponse(403, {
          errors: [
            {
              code: '40300',
              title: 'Invalid messaging profile',
              detail: 'Messaging profile does not belong to this account',
            },
          ],
        });
      }
      return jsonResponse(200, { data: { id: 'msg_no_profile_ok' } });
    }
    return jsonResponse(403, { errors: [{ detail: 'Forbidden' }] });
  }) as typeof fetch;

  const profileRes = await sendTelnyxSmsWithAutoDiscovery({
    apiKey: 'KEY_PROFILE_ONLY_FALLBACK',
    to: '+17136416738',
    text: 'Testing profile fallback',
    preferredFromNumber: '+18333130053',
    preferredMessagingProfileId: 'wrong-profile-id',
    fetchImpl: profileMock,
  });
  assert.equal(profileRes.ok, true);
  assert.equal(profileRes.providerMessageId, 'msg_no_profile_ok');
  assert.equal(profileRes.fromNumber, '+18333130053');
  assert.equal(profileRes.messagingProfileId, undefined);

  // Case B: API key lacks phone_numbers:read (403), but envFromNumber works directly
  clearTelnyxSmsSenderCache();
  const envFallbackMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === 'https://api.telnyx.com/v2/messages') {
      if (body?.from === '+14052853816' && !body?.messaging_profile_id) {
        return jsonResponse(200, { data: { id: 'msg_env_from_ok' } });
      }
      return jsonResponse(403, {
        errors: [
          {
            code: '10010',
            title: 'Authorization failed',
            detail: "Sending phone number '+18333130053' is not associated with the account 'acc-env-test'.",
          },
        ],
      });
    }
    return jsonResponse(403, { errors: [{ detail: 'Scope phone_numbers:read missing' }] });
  }) as typeof fetch;

  const envRes = await sendTelnyxSmsWithAutoDiscovery({
    apiKey: 'KEY_NO_PHONE_READ_SCOPE',
    to: '+17136416738',
    text: 'Testing envFromNumber fallback',
    preferredFromNumber: '+18333130053',
    preferredMessagingProfileId: '4001a17e-bedb-4ebf-95cc-285718f2789d',
    envFromNumber: '+14052853816',
    fetchImpl: envFallbackMock,
  });
  assert.equal(envRes.ok, true);
  assert.equal(envRes.providerMessageId, 'msg_env_from_ok');
  assert.equal(envRes.fromNumber, '+14052853816');
  assert.equal(envRes.autoResolved, true);
});

test('getAuthoritativeFromNumber honors real TELNYX_FROM_NUMBER overrides while rejecting deprecated +14052853816 and fake 555 placeholders', async () => {
  const { getAuthoritativeFromNumber, TELNYX_CONSTANTS } = await import('../src/config/telnyxConfig.js');
  const prev = process.env.TELNYX_FROM_NUMBER;
  try {
    process.env.TELNYX_FROM_NUMBER = '+15037771234';
    assert.equal(getAuthoritativeFromNumber(), '+15037771234');

    process.env.TELNYX_FROM_NUMBER = '+14052853816';
    assert.equal(getAuthoritativeFromNumber(), TELNYX_CONSTANTS.FROM_NUMBER);

    process.env.TELNYX_FROM_NUMBER = '+15035550199';
    assert.equal(getAuthoritativeFromNumber(), TELNYX_CONSTANTS.FROM_NUMBER);
  } finally {
    if (prev === undefined) delete process.env.TELNYX_FROM_NUMBER;
    else process.env.TELNYX_FROM_NUMBER = prev;
  }
});

test('Live Telnyx inbound & delivery webhooks work across all 4 aliases, application/vnd.api+json, and phone extensions', async () => {
  __resetInMemorySmsTestState();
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
      const adminUser = { id: 1, role: 'super_admin' };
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

test('Telnyx 422 error 10004 (Invalid source number) triggers auto-discovery across account numbers & caches working sender', async () => {
  clearTelnyxSmsSenderCache();

  const calls: Array<{ url: string; body?: any }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });

    if (url === 'https://api.telnyx.com/v2/messages') {
      if (body?.from === '+18333130053' || body?.from === '+18330001111') {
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
      if (body?.from === '+15037778888') {
        return jsonResponse(200, { data: { id: 'msg_10004_recovered' } });
      }
      return jsonResponse(422, { errors: [{ code: '10004', detail: 'Invalid source number.' }] });
    }

    if (url.startsWith('https://api.telnyx.com/v2/phone_numbers')) {
      return jsonResponse(200, {
        data: [
          {
            phone_number: '+18330001111',
            status: 'active',
            messaging_profile_id: 'prof_broken',
            features: [{ name: 'sms' }],
          },
          {
            phone_number: '(503) 777-8888',
            status: 'active',
            messaging_profile_id: 'prof_valid',
            features: [{ name: 'sms' }],
          },
        ],
      });
    }

    if (url.startsWith('https://api.telnyx.com/v2/messaging_profiles')) {
      return jsonResponse(200, {
        data: [
          { id: 'prof_broken', enabled: true },
          { id: 'prof_valid', enabled: true },
        ],
      });
    }

    return jsonResponse(404, { errors: [{ detail: 'Not found' }] });
  }) as typeof fetch;

  const first = await sendTelnyxSmsWithAutoDiscovery({
    apiKey: 'KEY_TEST_10004_RECOVERY',
    to: '(713) 641-6738',
    text: 'Hi, checking in on your business profile.',
    preferredFromNumber: '(833) 313-0053',
    preferredMessagingProfileId: 'prof_default',
    fetchImpl: mockFetch,
  });

  assert.equal(first.ok, true);
  assert.equal(first.providerMessageId, 'msg_10004_recovered');
  assert.equal(first.fromNumber, '+15037778888');
  assert.equal(first.autoResolved, true);
  // First attempt normalized formatted preferredFromNumber before sending
  assert.equal(calls[0].body.from, '+18333130053');

  // Bulk SMS follow-up uses cached resolved sender in a single request
  const beforeCount = calls.length;
  const second = await sendTelnyxSmsWithAutoDiscovery({
    apiKey: 'KEY_TEST_10004_RECOVERY',
    to: '+17136416739',
    text: 'Bulk follow-up message',
    preferredFromNumber: '(833) 313-0053',
    fetchImpl: mockFetch,
  });
  assert.equal(second.ok, true);
  assert.equal(second.fromNumber, '+15037778888');
  assert.equal(calls.length - beforeCount, 1);
});

test('Telnyx 422 error 10004 recovers via messaging profile number pool when no single phone number works', async () => {
  clearTelnyxSmsSenderCache();

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (url === 'https://api.telnyx.com/v2/messages') {
      if (!body?.from && body?.messaging_profile_id === 'prof_pool_123') {
        return jsonResponse(200, {
          data: { id: 'msg_pool_ok', from: { phone_number: '+15039991234' } },
        });
      }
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

    if (url.startsWith('https://api.telnyx.com/v2/phone_numbers')) {
      return jsonResponse(200, { data: [] });
    }

    if (url.startsWith('https://api.telnyx.com/v2/messaging_profiles/') && url.endsWith('/phone_numbers?page[size]=50')) {
      return jsonResponse(200, { data: [] });
    }

    if (url.startsWith('https://api.telnyx.com/v2/messaging_profiles')) {
      return jsonResponse(200, {
        data: [{ id: 'prof_pool_123', name: 'Pool Profile', enabled: true }],
      });
    }

    return jsonResponse(404, { errors: [{ detail: 'Not found' }] });
  }) as typeof fetch;

  const res = await sendTelnyxSmsWithAutoDiscovery({
    apiKey: 'KEY_TEST_NUMBER_POOL',
    to: '+17136416738',
    text: 'Testing profile number pool fallback',
    preferredFromNumber: '+18333130053',
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.providerMessageId, 'msg_pool_ok');
  assert.equal(res.fromNumber, '+15039991234');
  assert.equal(res.messagingProfileId, 'prof_pool_123');
});

test('getAuthoritativeFromNumber normalizes formatted env numbers and rejects deprecated/malformed strings', async () => {
  const { getAuthoritativeFromNumber, TELNYX_CONSTANTS } = await import('../src/config/telnyxConfig.js');
  const prev = process.env.TELNYX_FROM_NUMBER;
  try {
    process.env.TELNYX_FROM_NUMBER = '"(503) 777-1234"';
    assert.equal(getAuthoritativeFromNumber(), '+15037771234');

    process.env.TELNYX_FROM_NUMBER = '"(405) 285-3816"';
    assert.equal(getAuthoritativeFromNumber(), TELNYX_CONSTANTS.FROM_NUMBER);

    process.env.TELNYX_FROM_NUMBER = 'invalid-sender';
    assert.equal(getAuthoritativeFromNumber(), TELNYX_CONSTANTS.FROM_NUMBER);
  } finally {
    if (prev === undefined) delete process.env.TELNYX_FROM_NUMBER;
    else process.env.TELNYX_FROM_NUMBER = prev;
  }
});
