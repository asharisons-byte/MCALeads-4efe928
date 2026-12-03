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

  const lead: any = await createDbLead({
    lead_id: 'MCA-TEST-TELNYX-1',
    business_name: 'Cascade Signs',
    phone: '(713) 555-0199',
    phone_e164: '+17135550199',
    pipeline_stage: 'New Lead',
  });

  await withServer(async (baseUrl) => {
    // 1. Unknown /api route must return JSON 404 (not Vite <!doctype html>)
    const notFoundRes = await fetch(`${baseUrl}/api/nonexistent-sms-route`);
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = await notFoundRes.json();
    assert.match(notFoundBody.error || '', /API route not found/);

    // 2. Malformed JSON body must return JSON 400 (not Express HTML error page)
    const badJsonRes = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"bad": ',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert.equal(badJsonBody.success, false);

    // 3. Telnyx rejection on /api/sms/send returns 422 JSON and keeps lead as New Lead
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
        headers: { 'Content-Type': 'application/json' },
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
      assert.match(sendBody.error || '', /61c07390-c092-47e6-aa37-5d0c3ff8bcad/);

      const afterLead = await getDbLeadById(lead.leadId);
      assert.equal(afterLead?.leadStatus, 'New Lead');
    } finally {
      globalThis.fetch = origFetch;
      if (prevKey === undefined) delete process.env.TELNYX_API_KEY;
      else process.env.TELNYX_API_KEY = prevKey;
    }
  });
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
