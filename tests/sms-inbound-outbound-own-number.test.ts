import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { timezoneForLead, checkComplianceGate } from '../src/server/complianceGate.js';
import { normalizePhoneToE164 } from '../src/db/repository.js';
import { validateAndNormalizePhone } from '../src/services/smsEligibility.js';

test('PK number lead without state gets Asia/Karachi, not TIMEZONE_UNKNOWN', () => {
  assert.equal(timezoneForLead({ phoneE164: '+923214103592' } as any), 'Asia/Karachi');
  assert.equal(timezoneForLead({ phone: '+92 321 4103592' } as any), 'Asia/Karachi');
  const gate = checkComplianceGate({
    channel: 'sms',
    now: new Date('2026-12-20T05:48:00+05:00'), // 05:48 PKT = quiet hours
    leadTimezone: timezoneForLead({ phoneE164: '+923214103592' } as any),
    sentLast24h: 0, sentLast7d: 0, totalAttempts: 0,
  });
  assert.equal(gate.code, 'QUIET_HOURS'); // honest block, not unknown-TZ
});

test('US number without state stays unknown (multi-TZ, fail closed)', () => {
  assert.equal(timezoneForLead({ phoneE164: '+14155550123' } as any), null);
  assert.equal(timezoneForLead({ state: 'TX', phoneE164: '+923214103592' } as any), 'America/Chicago');
});

test('Pakistan local format 03xxxxxxxxx normalizes to +92', () => {
  assert.equal(normalizePhoneToE164('03214103592'), '+923214103592');
  assert.equal(normalizePhoneToE164('00923214103592'), '+923214103592');
  assert.equal(validateAndNormalizePhone('0321-4103592').e164, '+923214103592');
  assert.equal(normalizePhoneToE164('+923214103592'), '+923214103592');
  assert.equal(normalizePhoneToE164('4155550123'), '+14155550123');
});

test('inbound webhook passes destination number for org resolution', () => {
  const server = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  assert.match(server, /destinationPhone,?\s*\n?\s*\}\);|destinationPhone:/);
  const repo = fs.readFileSync(new URL('../src/db/repository.ts', import.meta.url), 'utf8');
  assert.match(repo, /destinationPhone\?: string/);
  assert.match(repo, /senderIdentities/);
});

test('webhook signature rejection is logged for diagnosis', () => {
  const auth = fs.readFileSync(new URL('../src/utils/telnyxWebhookAuth.ts', import.meta.url), 'utf8');
  assert.match(auth, /\[Telnyx Webhook\] rejected/);
});

import { sendTelnyxSms } from '../src/services/telnyxSmsSender.js';

test('outbound send carries per-message webhook_url for delivery receipts', async () => {
  process.env.TELNYX_FROM_NUMBER = '+18333130053';
  process.env.APP_BASE_URL = 'https://mca.marketingcharmagency.com';
  let body: any = null;
  const fetchImpl = (async (_url: string, init: any) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ data: { id: 'msg-1', from: { phone_number: '+18333130053' } } }), { status: 200 });
  }) as any;
  const r = await sendTelnyxSms({ apiKey: 'k', to: '+14155550123', text: 'hi', fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(body.webhook_url, 'https://mca.marketingcharmagency.com/webhooks/telnyx/sms');
});
