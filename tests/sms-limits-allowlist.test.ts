import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isOperatorTestNumber,
  operatorTestBypass,
  isLimitBlockCode,
  nextAllowedAfterBlock,
} from '../src/server/operatorTestAllowlist.js';
import { checkComplianceGate, DEFAULT_COMPLIANCE_CONFIG } from '../src/server/complianceGate.js';

const env = { SMS_OPERATOR_TEST_NUMBERS: '+1 (818) 276-6654, +923001234567' } as any;

test('allowlist matches normalized last-10', () => {
  assert.equal(isOperatorTestNumber('+18182766654', env), true);
  assert.equal(isOperatorTestNumber('8182766654', env), true);
  assert.equal(isOperatorTestNumber('+18182766655', env), false);
  assert.equal(isOperatorTestNumber('+18182766654', {} as any), false);
});

test('manual allowlisted bypasses caps+quiet+consent, never opt-out', () => {
  const b = operatorTestBypass({ phone: '+18182766654', manual: true, consentCode: 'CONSENT_REQUIRED', env });
  assert.equal(b.bypass, true);
  assert.equal(b.reason, 'operator_test_allowlist');
  assert.equal(operatorTestBypass({ phone: '+18182766654', manual: true, consentCode: 'OPTED_OUT', env }).bypass, false);
  assert.equal(operatorTestBypass({ phone: '+18182766654', manual: true, consentCode: 'CONSENT_REVOKED', env }).bypass, false);
});

test('campaign/sequence/AI (non-manual) never bypasses', () => {
  assert.equal(operatorTestBypass({ phone: '+18182766654', manual: false, consentCode: 'CONSENT_REQUIRED', env }).bypass, false);
});

test('limit block codes classified; provider failures are not limit blocks', () => {
  for (const c of ['FREQUENCY_CAP_DAILY','FREQUENCY_CAP_WEEKLY','ATTEMPT_CAP','QUIET_HOURS','TIMEZONE_UNKNOWN','CONSENT_REQUIRED','CONSENT_REVOKED','CONSENT_EXPIRED'])
    assert.equal(isLimitBlockCode(c), true, c);
  for (const c of ['OPTED_OUT','TELNYX_ERROR','SMS_DB_PERSIST_FAILED',undefined])
    assert.equal(isLimitBlockCode(c as any), false, String(c));
});

test('next-allowed computed for quiet hours and daily cap', () => {
  const now = new Date('2026-12-20T03:00:00Z'); // 22:00 EST previous day
  const q = nextAllowedAfterBlock({ code: 'QUIET_HOURS', now, leadTimezone: 'America/New_York', config: DEFAULT_COMPLIANCE_CONFIG, oldestSentAt: null });
  assert.ok(q && q.getTime() > now.getTime());
  const oldest = new Date(now.getTime() - 2 * 3600e3);
  const d = nextAllowedAfterBlock({ code: 'FREQUENCY_CAP_DAILY', now, leadTimezone: 'America/New_York', config: DEFAULT_COMPLIANCE_CONFIG, oldestSentAt: oldest });
  assert.equal(d?.toISOString(), new Date(oldest.getTime() + 24 * 3600e3).toISOString());
  assert.equal(nextAllowedAfterBlock({ code: 'ATTEMPT_CAP', now, leadTimezone: null, config: DEFAULT_COMPLIANCE_CONFIG, oldestSentAt: oldest }), null);
});

test('cap counting: only SENT counts (blocked/reserved/failed do not consume)', () => {
  const src = readFileSync(new URL('../src/db/sprint2Repository.ts', import.meta.url), 'utf8');
  const smsCounts = src.slice(src.indexOf("params.channel === 'sms'"), src.indexOf("params.channel === 'voice'"));
  assert.match(smsCounts, /status = 'SENT'/);
  assert.doesNotMatch(smsCounts, /RESERVED/);
});

test('server wires allowlist manual-only, audit, nextAllowedAt; client no Fail SMS on limit blocks', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  assert.match(server, /operatorTestBypass/);
  assert.match(server, /operator_test_allowlist/);
  assert.match(server, /nextAllowedAt/);
  // sender gate still runs regardless of bypass
  assert.match(server, /checkSenderAllowed/);
  const client = readFileSync(new URL('../src/services/messagingService.ts', import.meta.url), 'utf8');
  assert.match(client, /isLimitBlockCode|LIMIT_BLOCK_CODES/);
  const envExample = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(envExample, /SMS_OPERATOR_TEST_NUMBERS/);
});
