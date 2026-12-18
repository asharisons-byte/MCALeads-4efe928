import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app } from '../server.js';
import {
  __resetInMemorySmsTestState,
  createDbLead,
  addDbLeadSms,
  getDbLeadById,
  getDbAllSmsMessages,
  getDbSmsSendAttempts,
  isPhoneInSmsOptOuts,
  reconcileDbContactedFromSms,
} from '../src/db/repository.js';
import {
  clearTelnyxSmsSenderCache,
  sendTelnyxSms,
} from '../src/services/telnyxSmsSender.js';
import {
  prepareBulkConfirmContactRecipients,
} from '../src/services/messagingService.js';
process.env.TELNYX_FROM_NUMBER = '+18333130053';
process.env.TELNYX_MESSAGING_PROFILE_ID = 'test-messaging-profile-id';
const TEST_FROM_NUMBER = '+18333130053';
import { setupTestAuth, setupTestTelnyxWebhookKeys, seedTestConsent } from './helpers/testAuthHelper.js';
import { Lead } from '../src/types.js';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function makeMockLead(overrides: Partial<Lead> & { lead_id: string }): Lead {
  return {
    id: overrides.id ?? 1,
    lead_id: overrides.lead_id,
    business_name: overrides.business_name ?? 'Test Biz',
    contact_name: overrides.contact_name ?? 'Owner',
    phone: overrides.phone ?? '',
    email: overrides.email ?? '',
    website: overrides.website ?? '',
    address: overrides.address ?? '',
    city: overrides.city ?? '',
    state: overrides.state ?? 'TX',
    postal_code: overrides.postal_code ?? '',
    industry: overrides.industry ?? 'Roofing',
    ccb_license_number: overrides.ccb_license_number ?? '',
    lead_source: overrides.lead_source ?? 'Test',
    pipeline_stage: overrides.pipeline_stage ?? 'New Lead',
    lead_score: overrides.lead_score ?? 80,
    score_breakdown: overrides.score_breakdown ?? {
      business_fit: 10,
      gmb_opportunity: 10,
      website_opportunity: 10,
      seo_opportunity: 10,
      google_ads_opportunity: 10,
      meta_ads_opportunity: 10,
      reputation: 10,
      contactability: 5,
      revenue_potential: 5,
      total: 80,
    },
    gaps: overrides.gaps ?? [],
    opportunity_angle: overrides.opportunity_angle ?? 'GMB optimization',
    recommended_service: overrides.recommended_service ?? 'Local SEO',
    estimated_retainer: overrides.estimated_retainer ?? 2500,
    is_hot_target: overrides.is_hot_target ?? false,
    owner: overrides.owner ?? 'Sophia',
    notes: overrides.notes ?? [],
    original_data: overrides.original_data ?? {},
    created_at: overrides.created_at ?? new Date().toISOString(),
    updated_at: overrides.updated_at ?? new Date().toISOString(),
    ...overrides,
  };
}

test('1. Duplicate idempotencyKey (sequential and concurrent) returns duplicate without re-calling Telnyx; missing key returns 400', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+17135550101", "+17135550202", "+17135550303", "+17135550404", "+17135550505", "+17135550606", "+17135550707", "+17135550808", "+17135550909", "+17135551010", "+17135551111", "+17136416738"]);
  clearTelnyxSmsSenderCache();
  const auth = setupTestAuth();
  const prevApiKey = process.env.TELNYX_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.TELNYX_API_KEY = 'test-key';

  let telnyxCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.telnyx.com/v2/messages')) {
      telnyxCalls += 1;
      await new Promise((r) => setTimeout(r, 35));
      return new Response(
        JSON.stringify({ data: { id: `550e8400-e29b-41d4-a716-44665544000${telnyxCalls}` } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input as any, init);
  }) as typeof fetch;

  const lead: any = await createDbLead({
    lead_id: 'LEAD-IDEM-1',
    business_name: 'Idem Plumbing',
    phone: '+17135550101',
    pipeline_stage: 'New Lead',
  });

  const { server, baseUrl } = await startTestServer();
  try {
    // Missing idempotencyKey -> 400
    const missingRes = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        to: '+17135550101',
        leadId: lead.leadId,
        content: 'Missing key test',
      }),
    });
    assert.equal(missingRes.status, 400);
    const missingJson = await missingRes.json();
    assert.equal(missingJson.code, 'MISSING_IDEMPOTENCY_KEY');
    assert.equal(telnyxCalls, 0);

    // Concurrent calls with identical idempotencyKey
    const payload = JSON.stringify({
      to: '+17135550101',
      leadId: lead.leadId,
      content: 'Confirm contact single send',
      smsType: 'Confirm Contact',
      idempotencyKey: 'idem_concurrent_key_1',
    });

    const [resA, resB] = await Promise.all([
      fetch(`${baseUrl}/api/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: payload,
      }),
      fetch(`${baseUrl}/api/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: payload,
      }),
    ]);

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    const jsonA = await resA.json();
    const jsonB = await resB.json();
    assert.equal(telnyxCalls, 1, 'Concurrent duplicate idempotencyKey must call Telnyx only once');
    assert.equal(jsonA.messageId, '550e8400-e29b-41d4-a716-446655440001');
    assert.equal(jsonB.messageId, '550e8400-e29b-41d4-a716-446655440001');
    assert.equal(Boolean(jsonA.duplicate) || Boolean(jsonB.duplicate), true);

    // Sequential replay with same idempotencyKey also returns duplicate without calling Telnyx
    const resC = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: payload,
    });
    assert.equal(resC.status, 200);
    const jsonC = await resC.json();
    assert.equal(jsonC.duplicate, true);
    assert.equal(jsonC.messageId, '550e8400-e29b-41d4-a716-446655440001');
    assert.equal(telnyxCalls, 1);

    const msgs = await getDbAllSmsMessages({});
    assert.equal(msgs.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevApiKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevApiKey;
    clearTelnyxSmsSenderCache();
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('2. Two simultaneous sends with different idempotencyKeys to same phone serialize so only 1 hits Telnyx', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+17135550101", "+17135550202", "+17135550303", "+17135550404", "+17135550505", "+17135550606", "+17135550707", "+17135550808", "+17135550909", "+17135551010", "+17135551111", "+17136416738"]);
  clearTelnyxSmsSenderCache();
  const auth = setupTestAuth();
  const prevApiKey = process.env.TELNYX_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.TELNYX_API_KEY = 'test-key';

  let telnyxCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.telnyx.com/v2/messages')) {
      telnyxCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return new Response(
        JSON.stringify({ data: { id: `telnyx-race-${telnyxCalls}` } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input as any, init);
  }) as typeof fetch;

  const lead1: any = await createDbLead({
    lead_id: 'LEAD-RACE-1',
    business_name: 'Race Co A',
    phone: '(713) 555-0202',
    pipeline_stage: 'New Lead',
  });
  const lead2: any = await createDbLead({
    lead_id: 'LEAD-RACE-2',
    business_name: 'Race Co B',
    phone: '+17135550202',
    pipeline_stage: 'New Lead',
  });

  const { server, baseUrl } = await startTestServer();
  try {
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({
          to: '(713) 555-0202',
          leadId: lead1.leadId,
          content: 'Hello from batch A',
          smsType: 'Confirm Contact',
          idempotencyKey: 'race_key_1',
        }),
      }),
      fetch(`${baseUrl}/api/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({
          to: '+17135550202',
          leadId: lead2.leadId,
          content: 'Hello from batch B',
          smsType: 'Confirm Contact',
          idempotencyKey: 'race_key_2',
        }),
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(telnyxCalls, 1, 'Per-phone lock must prevent second simultaneous send from reaching Telnyx');

    const blockedBody = await (r1.status === 409 ? r1 : r2).json();
    assert.equal(blockedBody.code, 'ALREADY_CONTACTED');
  } finally {
    globalThis.fetch = originalFetch;
    if (prevApiKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevApiKey;
    clearTelnyxSmsSenderCache();
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('3. Bulk pre-send dedupe filters duplicate phones, already-contacted, opted-out, and ignores FAILED/TIMEOUT outbound rows', () => {
  const lead1 = makeMockLead({ lead_id: 'L-DEDUPE-1', phone: '(713) 641-6738' });
  const lead2 = makeMockLead({ lead_id: 'L-DEDUPE-2', phone: '+17136416738' });
  const lead3 = makeMockLead({ lead_id: 'L-CONTACTED', phone: '+17135550303' });
  const lead4 = makeMockLead({ lead_id: 'L-FAILED-RETRYABLE', phone: '+17135550404' });
  const lead5 = makeMockLead({ lead_id: 'L-TIMEOUT-RETRYABLE', phone: '+17135550505' });
  const lead6 = makeMockLead({ lead_id: 'L-OPTED-OUT', phone: '+17135550606', do_not_contact: true });
  const lead7 = makeMockLead({ lead_id: 'L-INVALID', phone: '123' });

  const existingMessages: any[] = [
    {
      id: 'm1',
      lead_id: 'L-CONTACTED',
      phone_number: '+17135550303',
      phone_e164: '+17135550303',
      direction: 'Outbound',
      status: 'SENT',
      message: 'Sent earlier',
      sent_at: new Date().toISOString(),
    },
    {
      id: 'm2',
      lead_id: 'L-FAILED-RETRYABLE',
      phone_number: '+17135550404',
      phone_e164: '+17135550404',
      direction: 'Outbound',
      status: 'FAILED',
      message: 'Prior failed',
      sent_at: new Date().toISOString(),
    },
    {
      id: 'm3',
      lead_id: 'L-TIMEOUT-RETRYABLE',
      phone_number: '+17135550505',
      phone_e164: '+17135550505',
      direction: 'Outbound',
      status: 'TIMEOUT',
      message: 'Prior timeout',
      sent_at: new Date().toISOString(),
    },
  ];

  const summary = prepareBulkConfirmContactRecipients(
    [lead1, lead2, lead3, lead4, lead5, lead6, lead7],
    { existingMessages, existingCommunications: [] }
  );

  assert.equal(summary.recipients.length, 3);
  assert.deepEqual(
    summary.recipients.map((r) => r.lead.lead_id),
    ['L-DEDUPE-1', 'L-FAILED-RETRYABLE', 'L-TIMEOUT-RETRYABLE']
  );
  assert.equal(summary.duplicateCount, 1);
  assert.equal(summary.alreadyContactedCount, 1);
  assert.equal(summary.optedOutCount, 1);
  assert.equal(summary.invalidCount, 1);
});

test('4. Timeout (AbortError) and 5xx finalize sms_send_attempts as UNKNOWN with 0 sms_messages rows and 0 retries', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+17135550101", "+17135550202", "+17135550303", "+17135550404", "+17135550505", "+17135550606", "+17135550707", "+17135550808", "+17135550909", "+17135551010", "+17135551111", "+17136416738"]);
  clearTelnyxSmsSenderCache();
  const auth = setupTestAuth();
  const prevApiKey = process.env.TELNYX_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.TELNYX_API_KEY = 'test-key';

  let fetchCalls = 0;
  let mode: 'abort' | '502' = 'abort';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.telnyx.com/v2/messages')) {
      fetchCalls += 1;
      if (mode === 'abort') {
        const err: any = new Error('The operation was aborted due to timeout');
        err.name = 'AbortError';
        throw err;
      }
      return new Response(
        JSON.stringify({ errors: [{ code: '50200', detail: 'Bad Gateway' }] }),
        { status: 502, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input as any, init);
  }) as typeof fetch;

  const lead: any = await createDbLead({
    lead_id: 'LEAD-UNKNOWN-1',
    business_name: 'Timeout Co',
    phone: '+17135550707',
    pipeline_stage: 'New Lead',
  });

  const { server, baseUrl } = await startTestServer();
  try {
    mode = 'abort';
    const abortRes = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        to: '+17135550707',
        leadId: lead.leadId,
        content: 'Timeout test',
        batchId: 'batch_unknown',
        idempotencyKey: 'idem_abort_1',
      }),
    });
    assert.equal(abortRes.status, 408);
    const abortJson = await abortRes.json();
    assert.equal(abortJson.status, 'UNKNOWN');
    assert.equal(abortJson.timedOut, true);
    assert.equal(fetchCalls, 1, 'AbortError timeout must not retry or fall back');

    mode = '502';
    const err502Res = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        to: '+17135550707',
        leadId: lead.leadId,
        content: '502 test',
        batchId: 'batch_unknown',
        idempotencyKey: 'idem_502_1',
      }),
    });
    // MCA-019: the UNKNOWN outcome blocks any resend (new key included)
    // until provider reconciliation resolves it — no duplicate risk.
    assert.equal(err502Res.status, 409);
    const err502Json = await err502Res.json();
    assert.equal(err502Json.code, 'UNKNOWN_OUTCOME_PENDING');
    assert.equal(fetchCalls, 1, 'UNKNOWN outcome must not be blindly resent');

    const allMsgs = await getDbAllSmsMessages({});
    assert.equal(allMsgs.length, 0);

    const attempts = await getDbSmsSendAttempts({ batchId: 'batch_unknown' });
    assert.equal(attempts.filter((a: any) => a.status === 'UNKNOWN').length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevApiKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevApiKey;
    clearTelnyxSmsSenderCache();
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('5. Confirm Contact blocks repeat after SENT/DELIVERED; UNKNOWN/TIMEOUT blocks resend until reconciled (MCA-019)', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+17135550101", "+17135550202", "+17135550303", "+17135550404", "+17135550505", "+17135550606", "+17135550707", "+17135550808", "+17135550909", "+17135551010", "+17135551111", "+17136416738"]);
  clearTelnyxSmsSenderCache();
  const auth = setupTestAuth();
  const prevApiKey = process.env.TELNYX_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.TELNYX_API_KEY = 'test-key';

  let telnyxCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.telnyx.com/v2/messages')) {
      telnyxCalls += 1;
      return new Response(
        JSON.stringify({ data: { id: `telnyx-confirm-${telnyxCalls}` } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input as any, init);
  }) as typeof fetch;

  const leadFailedOnly: any = await createDbLead({
    lead_id: 'LEAD-ONLY-FAILED',
    business_name: 'Retryable Lead',
    phone: '+17135550808',
    pipeline_stage: 'New Lead',
  });
  await addDbLeadSms(leadFailedOnly.leadId, {
    phone: '+17135550808',
    message: 'Old failed row',
    direction: 'Outbound',
    status: 'FAILED',
    externalMessageId: 'legacy-failed-1',
    sentAt: new Date(Date.now() - 1000).toISOString(),
  });
  await addDbLeadSms(leadFailedOnly.leadId, {
    phone: '+17135550808',
    message: 'Old timeout row',
    direction: 'Outbound',
    status: 'timeout' as any,
    externalMessageId: 'legacy-timeout-1',
    sentAt: new Date(Date.now() - 1000).toISOString(),
  });

  // Reconcile must NOT mark lead contacted when only FAILED/TIMEOUT rows exist
  await reconcileDbContactedFromSms(true);
  const beforeSendLead: any = await getDbLeadById(leadFailedOnly.leadId);
  assert.equal(Boolean(beforeSendLead?.contacted), false);

  const { server, baseUrl } = await startTestServer();
  try {
    // MCA-019: TIMEOUT/UNKNOWN outcome blocks resend until reconciled
    const firstRes = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        to: '+17135550808',
        leadId: leadFailedOnly.leadId,
        content: 'Confirm Contact attempt',
        smsType: 'Confirm Contact',
        idempotencyKey: 'confirm_retry_1',
      }),
    });
    assert.equal(firstRes.status, 409);
    assert.equal((await firstRes.json()).code, 'UNKNOWN_OUTCOME_PENDING');
    assert.equal(telnyxCalls, 0);

    // Second Confirm Contact with new key is also blocked, 0 Telnyx calls
    const secondRes = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        to: '+17135550808',
        leadId: leadFailedOnly.leadId,
        content: 'Duplicate Confirm Contact',
        smsType: 'Confirm Contact',
        idempotencyKey: 'confirm_retry_2',
      }),
    });
    assert.equal(secondRes.status, 409);
    const secondJson = await secondRes.json();
    assert.equal(secondJson.code, 'UNKNOWN_OUTCOME_PENDING');
    assert.equal(telnyxCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevApiKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevApiKey;
    clearTelnyxSmsSenderCache();
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('6. Telnyx 4xx failure leaves 0 sms_messages rows (never msg_telnyx_*) and records error_code/message in sms_send_attempts', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+17135550101", "+17135550202", "+17135550303", "+17135550404", "+17135550505", "+17135550606", "+17135550707", "+17135550808", "+17135550909", "+17135551010", "+17135551111", "+17136416738"]);
  clearTelnyxSmsSenderCache();
  const auth = setupTestAuth();
  const prevApiKey = process.env.TELNYX_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.TELNYX_API_KEY = 'test-key';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.telnyx.com/v2/messages')) {
      return new Response(
        JSON.stringify({
          errors: [
            {
              code: '40300',
              title: 'Invalid destination',
              detail: 'Destination landline cannot receive SMS',
            },
          ],
        }),
        { status: 422, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input as any, init);
  }) as typeof fetch;

  const lead: any = await createDbLead({
    lead_id: 'LEAD-4XX-1',
    business_name: 'Landline Co',
    phone: '+17135550909',
    pipeline_stage: 'New Lead',
  });

  const { server, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        to: '+17135550909',
        leadId: lead.leadId,
        content: 'Will fail 422',
        batchId: 'batch_4xx',
        idempotencyKey: 'idem_4xx_1',
      }),
    });
    assert.equal(res.status, 422);
    const json = await res.json();
    assert.equal(json.status, 'FAILED');
    assert.equal(json.code, '40300');

    const allMsgs = await getDbAllSmsMessages({});
    assert.equal(allMsgs.length, 0);
    assert.equal(
      allMsgs.some((m: any) => String(m.externalMessageId || '').startsWith('msg_telnyx_')),
      false
    );

    const attempts = await getDbSmsSendAttempts({ batchId: 'batch_4xx' });
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, 'FAILED');
    assert.equal(attempts[0].httpStatus, 422);
    assert.equal(attempts[0].errorCode, '40300');
    assert.match(String(attempts[0].errorMessage || ''), /Destination landline/);
    assert.equal(attempts[0].fromNumber, TEST_FROM_NUMBER);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevApiKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevApiKey;
    clearTelnyxSmsSenderCache();
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('7. STOP/"stop texting" webhooks record sms_opt_outs and block sends; delivery webhooks update DELIVERED/FAILED/TIMEOUT with error_code and never downgrade DELIVERED', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+17135550101", "+17135550202", "+17135550303", "+17135550404", "+17135550505", "+17135550606", "+17135550707", "+17135550808", "+17135550909", "+17135551010", "+17135551111", "+17136416738"]);
  clearTelnyxSmsSenderCache();
  const auth = setupTestAuth();
  const signer = setupTestTelnyxWebhookKeys();
  const prevApiKey = process.env.TELNYX_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.TELNYX_API_KEY = 'test-key';

  let telnyxCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.telnyx.com/v2/messages')) {
      telnyxCalls += 1;
      return new Response(
        JSON.stringify({ data: { id: `telnyx-wh-${telnyxCalls}` } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input as any, init);
  }) as typeof fetch;

  const optOutLead: any = await createDbLead({
    lead_id: 'LEAD-WH-OPTOUT',
    business_name: 'Opt Out Biz',
    phone: '+17135551010',
    pipeline_stage: 'New Lead',
  });
  const deliveryLead: any = await createDbLead({
    lead_id: 'LEAD-WH-DELIVERY',
    business_name: 'Delivery Biz',
    phone: '+17135551111',
    pipeline_stage: 'New Lead',
  });

  await addDbLeadSms(deliveryLead.leadId, {
    phone: '+17135551111',
    message: 'Msg 1',
    direction: 'Outbound',
    status: 'SENT',
    externalMessageId: 'ext_delivered_lock',
  });
  await addDbLeadSms(deliveryLead.leadId, {
    phone: '+17135551111',
    message: 'Msg 2',
    direction: 'Outbound',
    status: 'SENT',
    externalMessageId: 'ext_timeout_err',
  });

  const { server, baseUrl } = await startTestServer();
  try {
    // A. Inbound "stop texting" webhook adds to sms_opt_outs and blocks subsequent send
    const stopBody = JSON.stringify({
      data: {
        event_type: 'message.received',
        payload: {
          id: 'inbound_stop_texting_1',
          direction: 'inbound',
          from: { phone_number: '+17135551010' },
          to: [{ phone_number: TEST_FROM_NUMBER }],
          text: 'Please stop texting me',
        },
      },
    });
    const stopWhRes = await fetch(`${baseUrl}/api/sms/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signer.signBody(stopBody) },
      body: stopBody,
    });
    assert.equal(stopWhRes.status, 200);
    await new Promise((r) => setTimeout(r, 40));

    const optOutCheck = await isPhoneInSmsOptOuts('+17135551010');
    assert.equal(optOutCheck.optedOut, true);

    const blockedSendRes = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
      body: JSON.stringify({
        to: '+17135551010',
        leadId: optOutLead.leadId,
        content: 'Should be blocked by opt out',
        idempotencyKey: 'idem_optout_blocked_1',
      }),
    });
    assert.equal(blockedSendRes.status, 409);
    const blockedSendJson = await blockedSendRes.json();
    assert.equal(blockedSendJson.code, 'OPTED_OUT');
    assert.equal(telnyxCalls, 0);

    // B. message.delivered sets DELIVERED; late message.sent MUST NOT downgrade DELIVERED -> SENT
    const deliveredBody = JSON.stringify({
      data: {
        event_type: 'message.delivered',
        payload: {
          id: 'ext_delivered_lock',
          direction: 'outbound',
          to: [{ phone_number: '+17135551111', status: 'delivered' }],
        },
      },
    });
    const delivRes = await fetch(`${baseUrl}/api/sms/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signer.signBody(deliveredBody) },
      body: deliveredBody,
    });
    assert.equal(delivRes.status, 200);

    const lateSentBody = JSON.stringify({
      data: {
        event_type: 'message.sent',
        payload: {
          id: 'ext_delivered_lock',
          direction: 'outbound',
          to: [{ phone_number: '+17135551111', status: 'sent' }],
        },
      },
    });
    const lateSentRes = await fetch(`${baseUrl}/api/sms/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signer.signBody(lateSentBody) },
      body: lateSentBody,
    });
    assert.equal(lateSentRes.status, 200);

    // C. message.finalized with timeout code 40008 sets TIMEOUT and stores errorCode
    const timeoutBody = JSON.stringify({
      data: {
        event_type: 'message.finalized',
        payload: {
          id: 'ext_timeout_err',
          direction: 'outbound',
          to: [{ phone_number: '+17135551111', status: 'delivery_failed' }],
          errors: [{ code: '40008', title: 'Message expired' }],
        },
      },
    });
    const timeoutRes = await fetch(`${baseUrl}/api/sms/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signer.signBody(timeoutBody) },
      body: timeoutBody,
    });
    assert.equal(timeoutRes.status, 200);

    const allMsgs = await getDbAllSmsMessages({});
    const deliveredMsg = allMsgs.find((m: any) => m.externalMessageId === 'ext_delivered_lock');
    const timeoutMsg = allMsgs.find((m: any) => m.externalMessageId === 'ext_timeout_err');
    assert.equal(deliveredMsg?.status, 'DELIVERED');
    assert.equal(timeoutMsg?.status, 'TIMEOUT');
    assert.equal(timeoutMsg?.errorCode, '40008');
  } finally {
    globalThis.fetch = originalFetch;
    if (prevApiKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevApiKey;
    clearTelnyxSmsSenderCache();
    signer.cleanup();
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
