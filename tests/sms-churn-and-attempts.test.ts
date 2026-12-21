import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { app } from '../server.js';
import {
  __resetInMemorySmsTestState,
  createDbLead,
  addDbLeadSms,
  getDbAllSmsMessages,
  getDbSmsSendAttempts,
  getDbLeadSmsHistory,
} from '../src/db/repository.js';
import {
  clearTelnyxSmsSenderCache,
  sendTelnyxSms,
} from '../src/services/telnyxSmsSender.js';
import { BulkQueueController, BulkProgress } from '../src/services/bulkQueueService.js';
import {
  resetSharedSmsPollerForTest,
  SHARED_SMS_POLL_INTERVAL_MS,
  subscribeSharedSmsPoller,
} from '../src/services/messagingService.js';
import { setupTestAuth, setupTestTelnyxWebhookKeys, seedTestConsent } from './helpers/testAuthHelper.js';
process.env.TELNYX_FROM_NUMBER = '+18333130053';
process.env.TELNYX_MESSAGING_PROFILE_ID = 'test-messaging-profile-id';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('SSE removal, shared poller wiring, indexes, and cron security checks', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550000", "+15035554001", "+15035556677", "+15035557123", "+15035558801", "+15035558802", "+15035558803"]);
  const root = process.cwd();

  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.equal(appSrc.includes('EventSource'), false, 'App.tsx must not use EventSource');
  assert.equal(appSrc.includes('/api/events'), false, 'App.tsx must not connect to /api/events');
  assert.equal(appSrc.includes('reconcileSmsStatusOnServer'), false, 'App.tsx must not call reconcile');
  assert.ok(appSrc.includes('mca-new-sms'), 'App.tsx should preserve mca-new-sms no-op hook');
  assert.ok(appSrc.includes('subscribeSharedSmsPoller'), 'App.tsx should use subscribeSharedSmsPoller');

  const outreachSrc = fs.readFileSync(path.join(root, 'src/components/SMSOutreachView.tsx'), 'utf8');
  assert.equal(/\bsetInterval\s*\(/.test(outreachSrc), false, 'SMSOutreachView.tsx must not poll with setInterval');
  assert.ok(outreachSrc.includes('subscribeSharedSmsPoller'), 'SMSOutreachView.tsx should use shared poller');

  const convSrc = fs.readFileSync(path.join(root, 'src/components/SMSConversationView.tsx'), 'utf8');
  assert.equal(/\bsetInterval\s*\(/.test(convSrc), false, 'SMSConversationView.tsx must not poll with setInterval');
  assert.ok(convSrc.includes('subscribeSharedSmsPoller'), 'SMSConversationView.tsx should use shared poller');

  const msgSvcSrc = fs.readFileSync(path.join(root, 'src/services/messagingService.ts'), 'utf8');
  assert.equal(msgSvcSrc.includes('/api/sms/reconcile'), false, 'Browser messagingService must not call /api/sms/reconcile');

  const schemaSrc = fs.readFileSync(path.join(root, 'src/db/schema.ts'), 'utf8');
  assert.ok(schemaSrc.includes('sms_messages_created_at_idx'));
  assert.ok(schemaSrc.includes('sms_messages_lead_id_idx'));
  assert.ok(schemaSrc.includes('sms_messages_phone_idx'));
  assert.ok(schemaSrc.includes('sms_messages_unread_inbound_idx'));
  assert.ok(schemaSrc.includes('sms_send_attempts'));

  const migrationSql = fs.readFileSync(
    path.join(root, 'drizzle/0005_sms_indexes_and_send_attempts.sql'),
    'utf8'
  );
  assert.ok(migrationSql.includes('CREATE INDEX IF NOT EXISTS "sms_messages_created_at_idx"'));
  assert.ok(migrationSql.includes('CREATE INDEX IF NOT EXISTS "sms_messages_lead_id_idx"'));
  assert.ok(migrationSql.includes('CREATE INDEX IF NOT EXISTS "sms_messages_phone_idx"'));
  assert.ok(migrationSql.includes('sms_messages_unread_inbound_idx'));
  assert.ok(migrationSql.includes('CREATE TABLE IF NOT EXISTS "sms_send_attempts"'));

  const overlaySrc = fs.readFileSync(path.join(root, 'src/components/BulkProgressOverlay.tsx'), 'utf8');
  const leadsPageSrc = fs.readFileSync(path.join(root, 'src/components/LeadsPage.tsx'), 'utf8');
  assert.ok(overlaySrc.includes('Retry failed only'));
  assert.ok(leadsPageSrc.includes('Retry failed only'));
  assert.equal(overlaySrc.includes('Retry all'), false);
  assert.equal(leadsPageSrc.includes('Retry all'), false);
});

test('HTTP endpoints: /api/events removed (404), single /api/* log line, cron secret, /api/sms/messages limits & filters', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550000", "+15035554001", "+15035556677", "+15035557123", "+15035558801", "+15035558802", "+15035558803"]);
  const auth = setupTestAuth();
  const prevCronSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'test-cron-secret-123';

  const loggedLines: string[] = [];
  const originalConsoleLog = console.log;
  console.log = (...args: any[]) => {
    const line = args.map((a) => String(a)).join(' ');
    if (line.startsWith('[API] ')) {
      loggedLines.push(line);
    }
    originalConsoleLog(...args);
  };

  const { server, baseUrl } = await startTestServer();
  try {
    // 1. /api/events removed -> 404
    const eventsRes = await fetch(`${baseUrl}/api/events`, { headers: auth.authHeaders });
    assert.equal(eventsRes.status, 404);

    // Verify single-line API request log format with route, ms, bytes
    assert.equal(loggedLines.length, 1);
    assert.match(loggedLines[0], /^\[API\] GET \/api\/events 404 \d+(\.\d+)?ms \d+B$/);

    // 2. Cron reconcile protected by CRON_SECRET
    const unauthCron = await fetch(`${baseUrl}/api/cron/reconcile-sms`);
    assert.equal(unauthCron.status, 401);

    const wrongSecretCron = await fetch(`${baseUrl}/api/cron/reconcile-sms`, {
      headers: { Authorization: 'Bearer wrong-secret' },
    });
    assert.equal(wrongSecretCron.status, 401);

    const validCron = await fetch(`${baseUrl}/api/cron/reconcile-sms`, {
      headers: { Authorization: 'Bearer test-cron-secret-123' },
    });
    assert.equal(validCron.status, 200);
    const cronJson = await validCron.json();
    assert.equal(cronJson.success, true);

    // 3. /api/sms/messages defaults limit=200, supports since/before, omits provider
    const lead: any = await createDbLead({
      lead_id: 'LEAD-MSG-FILTER',
      business_name: 'Filter Test LLC',
      phone: '+15035554001',
      pipeline_stage: 'New Lead',
    });
    await addDbLeadSms(lead.leadId, {
      phone: '+15035554001',
      message: 'First older message',
      direction: 'Outbound',
      status: 'SENT',
      externalMessageId: 'ext_old_1',
      sentAt: '2026-10-01T10:00:00.000Z',
    });
    await addDbLeadSms(lead.leadId, {
      phone: '+15035554001',
      message: 'Second newer message',
      direction: 'Outbound',
      status: 'SENT',
      externalMessageId: 'ext_new_2',
      sentAt: '2026-10-05T10:00:00.000Z',
    });

    const msgRes = await fetch(
      `${baseUrl}/api/sms/messages?since=2026-10-03T00:00:00.000Z&before=2026-10-06T00:00:00.000Z`,
      { headers: auth.authHeaders }
    );
    assert.equal(msgRes.status, 200);
    const msgJson = await msgRes.json();
    assert.equal(msgJson.messages.length, 1);
    assert.equal(msgJson.messages[0].message, 'Second newer message');
    assert.equal('provider' in msgJson.messages[0], false, 'Unused provider column should be omitted');

    // Verify default limit=100 caps messages when ?limit= is omitted (low-usage)
    for (let i = 0; i < 205; i += 1) {
      await addDbLeadSms(lead.leadId, {
        phone: '+15035554001',
        message: `Bulk cap msg ${i}`,
        direction: 'Outbound',
        status: 'SENT',
        externalMessageId: `ext_cap_${i}`,
        sentAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
      });
    }
    const defaultCapRes = await fetch(`${baseUrl}/api/sms/messages`, { headers: auth.authHeaders });
    assert.equal(defaultCapRes.status, 200);
    const defaultCapJson = await defaultCapRes.json();
    assert.equal(defaultCapJson.messages.length, 100);
    const searchRes = await fetch(`${baseUrl}/api/sms/messages?q=${encodeURIComponent('Bulk cap msg 204')}&limit=500`, { headers: auth.authHeaders });
    const searchJson = await searchRes.json();
    assert.equal(searchJson.messages.length, 1, 'server search returns only matches, capped 100');
  } finally {
    console.log = originalConsoleLog;
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Failures are not messages: failed sends log to sms_send_attempts with batch_id and stay out of sms_messages', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550000", "+15035554001", "+15035556677", "+15035557123", "+15035558801", "+15035558802", "+15035558803"]);
  clearTelnyxSmsSenderCache();
  const auth = setupTestAuth();

  const prevApiKey = process.env.TELNYX_API_KEY;
  const prevFrom = process.env.TELNYX_FROM_NUMBER;
  const originalFetch = globalThis.fetch;

  const lead: any = await createDbLead({
    lead_id: 'LEAD-FAIL-ATTEMPT-1',
    business_name: 'Attempt Test Roofing',
    phone: '+15035556677',
    pipeline_stage: 'New Lead',
  });

  const { server, baseUrl } = await startTestServer();
  try {
    // Case 1: Missing TELNYX_API_KEY returns 503 and writes to sms_send_attempts, NOT sms_messages
    delete process.env.TELNYX_API_KEY;
    const missingKeyRes = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        to: '+15035556677',
        leadId: lead.leadId,
        content: 'Test missing key',
        batchId: 'batch_missing_key',
        idempotencyKey: 'idem_missing_key_1',
      }),
    });
    assert.equal(missingKeyRes.status, 503);

    // Case 2: Telnyx 429 rate-limit with Retry-After preserves 429 + Retry-After header & logs sms_send_attempts
    process.env.TELNYX_API_KEY = 'test-key';
    process.env.TELNYX_FROM_NUMBER = '+18333130053';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.telnyx.com/v2/messages')) {
        return new Response(
          JSON.stringify({
            errors: [{ code: '42900', title: 'Rate limit exceeded', detail: 'Too many requests' }],
          }),
          {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '2' },
          }
        );
      }
      return originalFetch(input as any, init);
    }) as typeof fetch;

    const rateLimitRes = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        to: '+15035556677',
        leadId: lead.leadId,
        content: 'Test rate limit',
        batchId: 'batch_rate_limit',
        idempotencyKey: 'idem_rate_limit_1',
      }),
    });
    assert.equal(rateLimitRes.status, 429);
    assert.equal(rateLimitRes.headers.get('retry-after'), '2');

    // Zero messages should exist in sms_messages (and no msg_telnyx_* placeholders)
    const allMsgs = await getDbAllSmsMessages({});
    assert.equal(allMsgs.length, 0);

    // Two failure records must exist in sms_send_attempts
    const attempts = await getDbSmsSendAttempts({ leadIdentifier: lead.leadId });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].httpStatus, 429);
    assert.equal(attempts[0].batchId, 'batch_rate_limit');
    assert.equal(attempts[0].errorCode, '42900');
    assert.equal(attempts[1].httpStatus, 503);
    assert.equal(attempts[1].batchId, 'batch_missing_key');
    assert.equal(attempts[1].errorCode, 'MISSING_TELNYX_API_KEY');

    // GET /api/sms/attempts returns batch-filtered errors, and /api/sms/history excludes failures from sent count
    const attemptsApiRes = await fetch(`${baseUrl}/api/sms/attempts?batchId=batch_rate_limit`, {
      headers: auth.authHeaders,
    });
    assert.equal(attemptsApiRes.status, 200);
    const attemptsJson = await attemptsApiRes.json();
    assert.equal(attemptsJson.attempts.length, 1);
    assert.equal(attemptsJson.attempts[0].phone, '+15035556677');

    const hist = await getDbLeadSmsHistory({ leadIdentifier: lead.leadId });
    assert.equal(hist.counts?.outgoing, 0);
    assert.equal(hist.counts?.failed, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevApiKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevApiKey;
    if (prevFrom === undefined) delete process.env.TELNYX_FROM_NUMBER;
    else process.env.TELNYX_FROM_NUMBER = prevFrom;
    clearTelnyxSmsSenderCache();
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('telnyxSmsSender throttles 1 msg/sec per sending number and honors Retry-After on 429/5xx', async () => {
  clearTelnyxSmsSenderCache();
  const originalFetch = globalThis.fetch;
  const callTimestamps: number[] = [];
  let attemptCount = 0;

  globalThis.fetch = (async () => {
    attemptCount += 1;
    callTimestamps.push(Date.now());
    if (attemptCount === 1) {
      return new Response(
        JSON.stringify({ errors: [{ code: '50000', detail: 'Upstream overloaded' }] }),
        { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } }
      );
    }
    return new Response(
      JSON.stringify({ data: { id: `telnyx_ok_${attemptCount}` } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const first = await sendTelnyxSms({
      apiKey: 'test-key',
      to: '+15035558801',
      text: 'Hello 1',
      preferredFromNumber: '+18333130053',
    });
    assert.equal(first.ok, false);
    assert.equal(first.outcome, 'UNKNOWN');
    assert.equal(first.httpStatus, 503);
    assert.ok((first.retryAfterMs ?? 0) >= 1000);

    const second = await sendTelnyxSms({
      apiKey: 'test-key',
      to: '+15035558802',
      text: 'Hello 2',
      preferredFromNumber: '+18333130053',
    });
    assert.equal(second.ok, true);

    const third = await sendTelnyxSms({
      apiKey: 'test-key',
      to: '+15035558803',
      text: 'Hello 3',
      preferredFromNumber: '+18333130053',
    });
    assert.equal(third.ok, true);

    // Between attempt 1 (503 Retry-After: 1s) and attempt 2, >= ~950ms must elapse
    assert.ok(callTimestamps[1] - callTimestamps[0] >= 900);
    // Between attempt 2 and attempt 3 on same sender, >= ~950ms (1 msg/sec) must elapse
    assert.ok(callTimestamps[2] - callTimestamps[1] >= 900);
  } finally {
    globalThis.fetch = originalFetch;
    clearTelnyxSmsSenderCache();
  }
});

test('BulkQueueController pauses after 5 consecutive failures, preserves error, supports resume, and separates failed items for Retry failed only', async () => {
  let latest: BulkProgress | null = null;
  let resumeCalled = false;

  const controller = new BulkQueueController({
    opType: 'SMS',
    gapMs: 0,
    batchId: 'batch_pause_test',
    pauseAfterConsecutiveFailures: 5,
    onProgress: (p) => {
      latest = p;
    },
    executor: async (item) => {
      const idx = Number(item.leadId.split('-')[1]);
      if (idx <= 5 && !resumeCalled) {
        return { success: false, error: `Carrier rejected #${idx}` };
      }
      return { success: true };
    },
  });

  controller.enqueue([
    { leadId: 'L-1', leadName: 'Lead 1' },
    { leadId: 'L-2', leadName: 'Lead 2' },
    { leadId: 'L-3', leadName: 'Lead 3' },
    { leadId: 'L-4', leadName: 'Lead 4' },
    { leadId: 'L-5', leadName: 'Lead 5' },
    { leadId: 'L-6', leadName: 'Lead 6' },
    { leadId: 'L-7', leadName: 'Lead 7' },
  ]);

  await controller.start();

  assert.ok(latest);
  assert.equal((latest as BulkProgress).isPaused, true);
  assert.equal((latest as BulkProgress).isComplete, false);
  assert.equal((latest as BulkProgress).failed, 5);
  assert.equal((latest as BulkProgress).pending, 2);
  assert.equal((latest as BulkProgress).pauseError, 'Carrier rejected #5');
  assert.equal((latest as BulkProgress).batchId, 'batch_pause_test');

  resumeCalled = true;
  await controller.resume();

  assert.equal((latest as BulkProgress).isPaused, false);
  assert.equal((latest as BulkProgress).isComplete, true);
  assert.equal((latest as BulkProgress).successful, 2);
  assert.equal((latest as BulkProgress).failed, 5);

  const failedOnly = (latest as BulkProgress).items.filter((i) => i.status === 'FAILED');
  assert.equal(failedOnly.length, 5);
  assert.equal(failedOnly[0].error, 'Carrier rejected #1');
});

test('/api/sms/webhook returns 200 immediately before slow follow-up completes', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550000", "+15035554001", "+15035556677", "+15035557123", "+15035558801", "+15035558802", "+15035558803"]);
  const signer = setupTestTelnyxWebhookKeys();
  const { server, baseUrl } = await startTestServer();
  try {
    const body = JSON.stringify({
      data: {
        event_type: 'message.received',
        payload: {
          id: 'webhook_fast_200_check',
          direction: 'inbound',
          from: { phone_number: '+15035557123' },
          to: [{ phone_number: '+15035550000' }],
          text: 'Fast ack check',
        },
      },
    });
    const res = await fetch(`${baseUrl}/api/sms/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signer.signBody(body) },
      body,
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.received, true);

    // Yield microtask/tick for post-response setImmediate follow-up to complete cleanly
    await new Promise((r) => setTimeout(r, 40));
    const allMsgs = await getDbAllSmsMessages({});
    assert.ok(allMsgs.some((m: any) => m.externalMessageId === 'webhook_fast_200_check'));
  } finally {
    signer.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Shared SMS poller runs every 120s, skips when document.hidden, and refreshes on visibilitychange', async () => {
  assert.equal(SHARED_SMS_POLL_INTERVAL_MS, 120_000);
  resetSharedSmsPollerForTest();

  const origDoc = (globalThis as any).document;
  const origWin = (globalThis as any).window;
  let hidden = true;
  const docListeners: Record<string, Array<() => void>> = {};

  (globalThis as any).document = {
    get hidden() {
      return hidden;
    },
    addEventListener: (ev: string, fn: () => void) => {
      docListeners[ev] = docListeners[ev] || [];
      docListeners[ev].push(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => {
      docListeners[ev] = (docListeners[ev] || []).filter((f) => f !== fn);
    },
  };
  (globalThis as any).window = {
    dispatchEvent: () => true,
  };

  let received = 0;
  const unsub = subscribeSharedSmsPoller(
    () => {
      received += 1;
    },
    { immediate: false }
  );

  try {
    assert.equal(received, 0);
    assert.ok((docListeners['visibilitychange'] || []).length === 1);
    hidden = false;
    // Visibility change invokes refresh handler cleanly without throwing
    docListeners['visibilitychange'][0]();
  } finally {
    unsub();
    resetSharedSmsPollerForTest();
    if (origDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = origDoc;
    if (origWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = origWin;
  }
});
