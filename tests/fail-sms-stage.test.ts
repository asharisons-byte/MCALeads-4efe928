import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  getDbLeadById,
  addDbLeadSms,
  updateDbSmsDeliveryStatus,
  bulkUpdateDbLeadStage,
  normalizePipelineStageInput,
  isFailSmsTransitionEligible,
} from '../src/db/repository.js';
import { filterAndSortLeads } from '../src/utils/leadSelection.js';
import { mapDbLeadRowToLead } from '../src/utils/leadMapper.js';
import { app } from '../server.js';
import { setupTestAuth, seedTestConsent } from './helpers/testAuthHelper.js';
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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('Fail SMS pipeline stage: normalization, manual/bulk stage change, filtering, and automatic SMS failure transitions', async (t) => {
  await t.test('Normalizes Fail SMS variants and verifies stage eligibility guardrails', () => {
    assert.equal(normalizePipelineStageInput('Fail SMS'), 'Fail SMS');
    assert.equal(normalizePipelineStageInput('fail_sms'), 'Fail SMS');
    assert.equal(normalizePipelineStageInput('failed sms'), 'Fail SMS');
    assert.equal(normalizePipelineStageInput('sms failed'), 'Fail SMS');

    assert.equal(isFailSmsTransitionEligible('New Lead'), true);
    assert.equal(isFailSmsTransitionEligible('Contacted'), true);
    assert.equal(isFailSmsTransitionEligible(''), true);
    assert.equal(isFailSmsTransitionEligible('Audit Sent'), false);
    assert.equal(isFailSmsTransitionEligible('Proposal Sent'), false);
    assert.equal(isFailSmsTransitionEligible('Won'), false);
    assert.equal(isFailSmsTransitionEligible('Retainer'), false);
    assert.equal(isFailSmsTransitionEligible('Archived'), false);
  });

  await t.test('Manual bulk stage change moves selected leads to Fail SMS with RBAC checks and table filter support', async () => {
    __resetInMemorySmsTestState();
  await seedTestConsent(["+15035557101", "+15035557102", "+15035557103", "+15035557201"]);
    const admin = __upsertInMemoryUserForTest({
      id: 1,
      uid: 'uid-fail-admin',
      email: 'admin@marketingcharm.com',
      displayName: 'Director Admin',
      role: 'AGENCY_DIRECTOR',
    });
    const sdr1 = __upsertInMemoryUserForTest({
      id: 2,
      uid: 'uid-fail-sdr1',
      email: 'sdr1@marketingcharm.com',
      displayName: 'SDR One',
      role: 'SDR',
    });
    const sdr2 = __upsertInMemoryUserForTest({
      id: 3,
      uid: 'uid-fail-sdr2',
      email: 'sdr2@marketingcharm.com',
      displayName: 'SDR Two',
      role: 'SDR',
    });

    const leadA: any = await createDbLead({
      lead_id: 'FAIL-BULK-1',
      business_name: 'Alpha Plumbing',
      assignedUserId: sdr1.id,
      owner: sdr1.displayName,
      pipeline_stage: 'New Lead',
    });
    const leadB: any = await createDbLead({
      lead_id: 'FAIL-BULK-2',
      business_name: 'Beta Electric',
      assignedUserId: sdr2.id,
      owner: sdr2.displayName,
      pipeline_stage: 'Contacted',
    });

    // SDR1 can move own lead, cannot move SDR2's lead
    const sdrBulkRes = await bulkUpdateDbLeadStage({
      leadIds: [leadA.leadId, leadB.leadId],
      stage: 'Fail SMS',
      dbUser: sdr1,
    });
    assert.equal(sdrBulkRes.success, true);
    assert.equal(sdrBulkRes.partialSuccess, true);
    assert.equal(sdrBulkRes.stage, 'Fail SMS');
    assert.deepEqual(sdrBulkRes.updatedIds, ['FAIL-BULK-1']);
    assert.deepEqual(sdrBulkRes.unauthorizedIds, ['FAIL-BULK-2']);

    // Admin moves leadB to Fail SMS too
    const adminBulkRes = await bulkUpdateDbLeadStage({
      leadIds: [leadB.leadId],
      stage: 'Fail SMS',
      dbUser: admin,
    });
    assert.equal(adminBulkRes.success, true);
    assert.equal(adminBulkRes.updatedCount, 1);

    const rowA = await getDbLeadById('FAIL-BULK-1');
    const rowB = await getDbLeadById('FAIL-BULK-2');
    assert.equal(rowA?.leadStatus, 'Fail SMS');
    assert.equal(rowB?.leadStatus, 'Fail SMS');

    // Stage filter matches Fail SMS leads cleanly
    const mappedLeads = [mapDbLeadRowToLead(rowA), mapDbLeadRowToLead(rowB)];
    const filtered = filterAndSortLeads(mappedLeads, {
      searchQuery: '',
      stages: ['Fail SMS'],
      locations: [],
      columnFilters: {},
    });
    assert.equal(filtered.length, 2);
  });

  await t.test('Automatically converts New Lead / Contacted to Fail SMS on failed SMS send & delivery failure webhook while protecting progressed deals', async () => {
    __resetInMemorySmsTestState();
  await seedTestConsent(["+15035557101", "+15035557102", "+15035557103", "+15035557201"]);

    // 1. New Lead -> failed outbound SMS immediately converts to Fail SMS
    const newLead: any = await createDbLead({
      lead_id: 'FAIL-AUTO-NEW',
      business_name: 'Cascade Roofing',
      phone: '(503) 555-7101',
      phone_e164: '+15035557101',
      pipeline_stage: 'New Lead',
    });
    await addDbLeadSms(newLead.leadId, {
      phone: '+15035557101',
      message: 'Hello Cascade Roofing',
      direction: 'Outbound',
      status: 'FAILED',
      failureReason: 'Carrier rejected invalid number',
      externalMessageId: 'ext_fail_new_1',
    });
    const newAfter = await getDbLeadById('FAIL-AUTO-NEW');
    assert.equal(newAfter?.leadStatus, 'Fail SMS');
    assert.equal((newAfter?.rawPayload as any)?.last_sms_failure_reason, 'Carrier rejected invalid number');
    assert.ok((newAfter?.rawPayload as any)?.last_sms_failed_at);
    assert.equal(newAfter?.firstConnectionAttempt ?? null, null);

    // 2. Contacted lead -> delivery_failed webhook converts Contacted -> Fail SMS
    const contactedLead: any = await createDbLead({
      lead_id: 'FAIL-AUTO-CONTACTED',
      business_name: 'Summit HVAC',
      phone: '(503) 555-7102',
      phone_e164: '+15035557102',
      pipeline_stage: 'Contacted',
    });
    await addDbLeadSms(contactedLead.leadId, {
      phone: '+15035557102',
      message: 'Checking in Summit HVAC',
      direction: 'Outbound',
      status: 'SENT',
      externalMessageId: 'ext_queued_then_fail_2',
    });
    assert.equal((await getDbLeadById('FAIL-AUTO-CONTACTED'))?.leadStatus, 'Contacted');

    await updateDbSmsDeliveryStatus({
      externalMessageId: 'ext_queued_then_fail_2',
      providerStatus: 'delivery_failed',
    });
    const contactedAfter = await getDbLeadById('FAIL-AUTO-CONTACTED');
    assert.equal(contactedAfter?.leadStatus, 'Fail SMS');

    // 3. Progressed lead (Proposal Sent / Won / Retainer) is NEVER downgraded on SMS failure
    const wonLead: any = await createDbLead({
      lead_id: 'FAIL-PROTECTED-WON',
      business_name: 'Apex Builders',
      phone: '(503) 555-7103',
      phone_e164: '+15035557103',
      pipeline_stage: 'Won',
    });
    await addDbLeadSms(wonLead.leadId, {
      phone: '+15035557103',
      message: 'Kickoff SMS attempt',
      direction: 'Outbound',
      status: 'FAILED',
      failureReason: 'Landline unreachable',
      externalMessageId: 'ext_fail_won_3',
    });
    const wonAfter = await getDbLeadById('FAIL-PROTECTED-WON');
    assert.equal(wonAfter?.leadStatus, 'Won');
  });

  await t.test('Client sendOutboundSMS automatically moves leads to Fail SMS on blocked/invalid phone and server rejection (Regular & Bulk SMS path)', async () => {
    __resetInMemorySmsTestState();
  await seedTestConsent(["+15035557101", "+15035557102", "+15035557103", "+15035557201"]);
    const storage = new Map<string, string>();
    const origLocalStorage = (globalThis as any).localStorage;
    const origWindow = (globalThis as any).window;
    const origFetch = globalThis.fetch;
    const dispatchedEvents: Array<{ type: string; detail: any }> = [];

    (globalThis as any).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, String(v)),
      removeItem: (k: string) => storage.delete(k),
      clear: () => storage.clear(),
    };

    const listeners = new Map<string, Array<(e: any) => void>>();
    (globalThis as any).window = {
      addEventListener: (name: string, fn: (e: any) => void) => {
        const arr = listeners.get(name) || [];
        arr.push(fn);
        listeners.set(name, arr);
      },
      removeEventListener: () => {},
      dispatchEvent: (evt: any) => {
        dispatchedEvents.push({ type: evt.type, detail: evt.detail });
        return true;
      },
      localStorage: (globalThis as any).localStorage,
    };

    const auth = setupTestAuth();
    const { server, baseUrl } = await startTestServer();
    const prevKey = process.env.TELNYX_API_KEY;
    process.env.TELNYX_API_KEY = 'KEY_FAIL_SMS_E2E';

    try {
      const lead1: any = await createDbLead({
        lead_id: 'FAIL-HTTP-1',
        business_name: 'Willamette Painters',
        phone: '(503) 555-7201',
        phone_e164: '+15035557201',
        pipeline_stage: 'New Lead',
      });

      const leadInvalid: any = await createDbLead({
        lead_id: 'FAIL-INVALID-2',
        business_name: 'Broken Phone Electric',
        phone: '123',
        pipeline_stage: 'New Lead',
      });

      // Route client fetch calls to our test Express server & mock Telnyx 422 rejection
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('https://api.telnyx.com/v2/messages')) {
          return jsonResponse(422, {
            errors: [
              {
                code: '40002',
                title: 'Unreachable destination',
                detail: 'Landline number cannot receive SMS.',
              },
            ],
          });
        }
        if (url.startsWith('https://api.telnyx.com/v2/')) {
          return jsonResponse(200, { data: [] });
        }
        if (url.startsWith('/')) {
          const mergedHeaders = new Headers(init?.headers || {});
          if (!mergedHeaders.has('Authorization')) {
            mergedHeaders.set('Authorization', auth.authHeaders.Authorization);
          }
          return origFetch(`${baseUrl}${url}`, {
            ...init,
            headers: mergedHeaders,
          });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      const { sendOutboundSMS } = await import('../src/services/messagingService.js');

      // A. HTTP / Telnyx rejection through sendOutboundSMS
      await assert.rejects(
        () =>
          sendOutboundSMS({
            lead: mapDbLeadRowToLead(lead1),
            content: 'Hello Willamette Painters',
          }),
        /Landline number cannot receive SMS/i
      );

      const lead1After = await getDbLeadById('FAIL-HTTP-1');
      assert.equal(lead1After?.leadStatus, 'Fail SMS');

      // B. Invalid phone number fails pre-flight and still transitions to Fail SMS
      await assert.rejects(
        () =>
          sendOutboundSMS({
            lead: mapDbLeadRowToLead(leadInvalid),
            content: 'Hello Broken Phone',
          }),
        /phone/i
      );

      const failStageEvents = dispatchedEvents.filter(
        (e) => e.type === 'lead-stage-changed' && e.detail?.status === 'Fail SMS'
      );
      assert.ok(
        failStageEvents.some((e) => e.detail?.leadId === 'FAIL-HTTP-1'),
        'Should dispatch lead-stage-changed Fail SMS event for rejected send'
      );
      assert.ok(
        failStageEvents.some((e) => e.detail?.leadId === 'FAIL-INVALID-2'),
        'Should dispatch lead-stage-changed Fail SMS event for invalid phone failure'
      );
    } finally {
      auth.cleanup();
      globalThis.fetch = origFetch;
      if (prevKey === undefined) delete process.env.TELNYX_API_KEY;
      else process.env.TELNYX_API_KEY = prevKey;
      if (origLocalStorage === undefined) delete (globalThis as any).localStorage;
      else (globalThis as any).localStorage = origLocalStorage;
      if (origWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWindow;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
