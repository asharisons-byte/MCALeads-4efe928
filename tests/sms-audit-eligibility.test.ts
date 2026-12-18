import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app } from '../server.js';
import { __resetInMemorySmsTestState, createDbLead } from '../src/db/repository.js';
import { __resetMemoryAuditForTest, getAuditStore } from '../src/db/sprint2Repository.js';
import { checkSMSEligibility } from '../src/services/messagingService.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';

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

async function smsSendAudits() {
  const { entries } = await getAuditStore().list(1, { action: 'sms.send', limit: 50 });
  return entries;
}

test('eligibility: no consent evidence is UNKNOWN, never ALLOWED/eligible', () => {
  const lead: any = { lead_id: 'L1', phone: '+18182766654' };
  const result = checkSMSEligibility(lead);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.canSend, true); // compose usable; server gate decides
  assert.match(result.reason, /Consent not verified/);
  assert.doesNotMatch(result.reason, /Eligible/);

  const claimed: any = {
    lead_id: 'L2',
    phone: '+18182766654',
    sms_eligibility: 'ALLOWED',
    consent_status: 'CONSENT_GRANTED',
  };
  assert.equal(checkSMSEligibility(claimed).status, 'UNKNOWN');

  const revoked: any = { lead_id: 'L3', phone: '+18182766654', consent_status: 'REVOKED' };
  const revokedResult = checkSMSEligibility(revoked);
  assert.equal(revokedResult.status, 'OPTED_OUT');
  assert.equal(revokedResult.canSend, false);
});

test('sms.send denial before reservation (sender not configured) is audited', async () => {
  __resetInMemorySmsTestState();
  __resetMemoryAuditForTest();
  const auth = setupTestAuth();
  const prevFrom = process.env.TELNYX_FROM_NUMBER;
  const prevViteFrom = process.env.VITE_TELNYX_FROM_NUMBER;
  delete process.env.TELNYX_FROM_NUMBER;
  delete process.env.VITE_TELNYX_FROM_NUMBER;
  try {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({
          to: '+18182766654',
          leadId: 'MCA-5522534',
          content: 'Staging smoke test - do not deliver',
          idempotencyKey: 'audit-sender-not-configured-1',
        }),
      });
      const body: any = await res.json();
      assert.equal(res.status, 400);
      assert.equal(body.code, 'INVALID_SENDER_NUMBER');
      assert.match(body.error, /SMS sender is not configured/);
    });
    const audits = await smsSendAudits();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].outcome, 'denied');
    assert.match(String(audits[0].reason), /INVALID_SENDER_NUMBER: SMS sender is not configured/);
    assert.equal(audits[0].resourceId, 'MCA-5522534');
    assert.equal(audits[0].actorEmail, 'admin@mcaleads.test');
    assert.equal(audits[0].organizationId, 1);
  } finally {
    if (prevFrom === undefined) delete process.env.TELNYX_FROM_NUMBER;
    else process.env.TELNYX_FROM_NUMBER = prevFrom;
    if (prevViteFrom === undefined) delete process.env.VITE_TELNYX_FROM_NUMBER;
    else process.env.VITE_TELNYX_FROM_NUMBER = prevViteFrom;
    auth.cleanup();
  }
});

test('sms.send consent denial and validation denials are audited', async () => {
  __resetInMemorySmsTestState();
  __resetMemoryAuditForTest();
  const auth = setupTestAuth();
  const prevFrom = process.env.TELNYX_FROM_NUMBER;
  process.env.TELNYX_FROM_NUMBER = '+18333130053';
  try {
    const lead: any = await createDbLead({
      lead_id: 'LEAD-AUDIT-1',
      business_name: 'Audit Test Co',
      phone: '+17135550299',
      pipeline_stage: 'New Lead',
    });
    await withServer(async (baseUrl) => {
      const post = (payload: any) =>
        fetch(`${baseUrl}/api/sms/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
          body: JSON.stringify(payload),
        });

      const noConsent = await post({
        to: '+17135550299',
        leadId: lead.leadId,
        content: 'Hello',
        idempotencyKey: 'audit-consent-1',
      });
      assert.equal(noConsent.status, 403);
      assert.equal(((await noConsent.json()) as any).code, 'CONSENT_REQUIRED');

      const noIdem = await post({ to: '+17135550299', content: 'Hello' });
      assert.equal(noIdem.status, 400);

      const badPhone = await post({
        to: 'not-a-phone',
        content: 'Hello',
        idempotencyKey: 'audit-bad-phone-1',
      });
      assert.equal(badPhone.status, 400);
    });
    const audits = await smsSendAudits();
    assert.equal(audits.length, 3);
    const reasons = audits.map((a) => String(a.reason));
    assert.ok(reasons.some((r) => r.startsWith('CONSENT_REQUIRED:')));
    assert.ok(reasons.some((r) => r.startsWith('MISSING_IDEMPOTENCY_KEY:')));
    assert.ok(reasons.some((r) => r.startsWith('INVALID_RECIPIENT_PHONE:')));
    assert.ok(audits.every((a) => a.outcome === 'denied' && a.actorEmail === 'admin@mcaleads.test'));
  } finally {
    if (prevFrom === undefined) delete process.env.TELNYX_FROM_NUMBER;
    else process.env.TELNYX_FROM_NUMBER = prevFrom;
    auth.cleanup();
  }
});
