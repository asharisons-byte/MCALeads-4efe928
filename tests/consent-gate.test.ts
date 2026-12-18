import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app } from '../server.js';
import {
  __resetInMemorySmsTestState,
  addPhoneToSmsOptOuts,
  checkOutboundConsentGate,
  createDbLead,
  getContactConsentStatus,
  recordContactConsent,
} from '../src/db/repository.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';

process.env.TELNYX_FROM_NUMBER = '+18333130053';
process.env.TELNYX_MESSAGING_PROFILE_ID = 'test-messaging-profile-id';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => server.close(() => resolve()))
        .catch((err) => server.close(() => reject(err)));
    });
    server.on('error', reject);
  });
}

test('consent gate fails closed when consent unknown, allows granted, suppression wins', async () => {
  __resetInMemorySmsTestState();
  const phone = '+17135550123';

  const unknown = await checkOutboundConsentGate({ phone, organizationId: 1, channel: 'sms' });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.code, 'CONSENT_REQUIRED');
  assert.equal(unknown.consentStatus, 'unknown');

  await recordContactConsent({
    phone,
    organizationId: 1,
    channel: 'sms',
    status: 'granted',
    source: 'website_form',
    method: 'web_form',
    capturedAt: new Date('2026-12-16T00:00:00Z'),
  });
  const granted = await checkOutboundConsentGate({ phone, organizationId: 1, channel: 'sms' });
  assert.equal(granted.allowed, true);
  assert.equal(granted.consentSource, 'website_form');

  // Consent is org-scoped: another organisation has no record.
  const otherOrg = await checkOutboundConsentGate({ phone, organizationId: 2, channel: 'sms' });
  assert.equal(otherOrg.allowed, false);
  assert.equal(otherOrg.code, 'CONSENT_REQUIRED');

  // Suppression beats granted consent.
  await addPhoneToSmsOptOuts(phone, 'inbound_stop', 1);
  const suppressed = await checkOutboundConsentGate({ phone, organizationId: 1, channel: 'sms' });
  assert.equal(suppressed.allowed, false);
  assert.equal(suppressed.code, 'OPTED_OUT');
});

test('revoked and expired consent block; legacy global opt-out suppresses every org', async () => {
  __resetInMemorySmsTestState();
  const phone = '+17135550456';
  await recordContactConsent({
    phone,
    organizationId: 1,
    channel: 'sms',
    status: 'granted',
    source: 'website_form',
    expiresAt: new Date(Date.now() - 1000),
  });
  assert.equal((await getContactConsentStatus(phone, 1, 'sms')).status, 'expired');
  const expired = await checkOutboundConsentGate({ phone, organizationId: 1, channel: 'sms' });
  assert.equal(expired.allowed, false);
  assert.equal(expired.code, 'CONSENT_EXPIRED');

  await recordContactConsent({
    phone,
    organizationId: 1,
    channel: 'sms',
    status: 'revoked',
    source: 'stop_keyword',
  });
  const revoked = await checkOutboundConsentGate({ phone, organizationId: 1, channel: 'sms' });
  assert.equal(revoked.allowed, false);
  assert.equal(revoked.code, 'OPTED_OUT'); // revocation also suppresses

  const legacyPhone = '+17135550789';
  await recordContactConsent({
    phone: legacyPhone,
    organizationId: 2,
    channel: 'sms',
    status: 'granted',
    source: 'website_form',
  });
  await addPhoneToSmsOptOuts(legacyPhone, 'legacy_import', null);
  const legacy = await checkOutboundConsentGate({
    phone: legacyPhone,
    organizationId: 2,
    channel: 'sms',
  });
  assert.equal(legacy.allowed, false);
  assert.equal(legacy.code, 'OPTED_OUT');
});

test('lead-record consent evidence and prior-inbound exemption', async () => {
  __resetInMemorySmsTestState();
  const phone = '+17135550987';
  const lead = {
    rawPayload: {
      consent_status: 'CONSENT_GRANTED',
      consent_source: 'website_form',
      consent_date: '2026-12-16',
    },
  };
  const fromLead = await checkOutboundConsentGate({
    phone,
    organizationId: 1,
    channel: 'sms',
    lead,
  });
  assert.equal(fromLead.allowed, true);
  assert.equal(fromLead.consentSource, 'website_form');

  const exempt = await checkOutboundConsentGate({
    phone,
    organizationId: 1,
    channel: 'sms',
    hasPriorInbound: true,
  });
  assert.equal(exempt.allowed, true);
  assert.equal(exempt.consentStatus, 'exempt_prior_inbound');
});

test('server SMS send is blocked without consent and allowed after recording it', async () => {
  __resetInMemorySmsTestState();
  const auth = setupTestAuth();
  const prevKey = process.env.TELNYX_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.TELNYX_API_KEY = 'test-key';
  let telnyxCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.telnyx.com/v2/messages')) {
      telnyxCalls += 1;
      return new Response(JSON.stringify({ data: { id: 'msg_consent_1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input as any, init);
  }) as typeof fetch;

  try {
    const lead: any = await createDbLead({
      lead_id: 'LEAD-CONSENT-1',
      business_name: 'Consent Test Co',
      phone: '+17135550199',
      pipeline_stage: 'New Lead',
    });
    await withServer(async (baseUrl) => {
      const blocked = await fetch(`${baseUrl}/api/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({
          to: '+17135550199',
          leadId: lead.leadId,
          content: 'Hello',
          idempotencyKey: 'consent-blocked-1',
        }),
      });
      const blockedBody: any = await blocked.json();
      assert.equal(blocked.status, 403);
      assert.equal(blockedBody.code, 'CONSENT_REQUIRED');
      assert.equal(telnyxCalls, 0);

      const recorded = await fetch(`${baseUrl}/api/consents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({
          phone: '+17135550199',
          source: 'website_form',
          method: 'web_form',
          capturedAt: '2026-12-16T00:00:00Z',
        }),
      });
      assert.equal(recorded.status, 200);

      const allowed = await fetch(`${baseUrl}/api/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({
          to: '+17135550199',
          leadId: lead.leadId,
          content: 'Hello',
          idempotencyKey: 'consent-allowed-1',
        }),
      });
      assert.equal(allowed.status, 200);
      assert.equal(telnyxCalls, 1);
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevKey;
    auth.cleanup();
  }
});

test('missing Telnyx/Firebase config fails closed, never production fallback', async () => {
  const { getAuthoritativeFromNumber, getAuthoritativeMessagingProfileId } =
    await import('../src/config/telnyxConfig.js');
  const { getFirebaseProjectId } = await import('../src/middleware/auth.js');
  const prev = {
    from: process.env.TELNYX_FROM_NUMBER,
    viteFrom: process.env.VITE_TELNYX_FROM_NUMBER,
    profile: process.env.TELNYX_MESSAGING_PROFILE_ID,
    fb: process.env.FIREBASE_PROJECT_ID,
    viteFb: process.env.VITE_FIREBASE_PROJECT_ID,
  };
  try {
    delete process.env.TELNYX_FROM_NUMBER;
    delete process.env.VITE_TELNYX_FROM_NUMBER;
    delete process.env.TELNYX_MESSAGING_PROFILE_ID;
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.VITE_FIREBASE_PROJECT_ID;
    assert.equal(getAuthoritativeFromNumber(), null);
    assert.equal(getAuthoritativeMessagingProfileId(), null);
    assert.equal(getFirebaseProjectId(), null);
  } finally {
    const restore = (key: string, value?: string) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('TELNYX_FROM_NUMBER', prev.from);
    restore('VITE_TELNYX_FROM_NUMBER', prev.viteFrom);
    restore('TELNYX_MESSAGING_PROFILE_ID', prev.profile);
    restore('FIREBASE_PROJECT_ID', prev.fb);
    restore('VITE_FIREBASE_PROJECT_ID', prev.viteFb);
  }
});
