import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkComplianceGate, DEFAULT_COMPLIANCE_CONFIG } from '../src/server/complianceGate.js';
import {
  COMPLIANCE_FLAGS, DEFAULT_ENFORCED, consentExemptionApplies, exemptionsFor,
  getUserCompliance, putUserCompliance, resetUserComplianceMemoryForTests,
  type ComplianceActor,
} from '../src/server/userComplianceOverrides.js';

const director: ComplianceActor = { userId: 1, email: 'd@x.com', role: 'AGENCY_DIRECTOR' };
const manager: ComplianceActor = { userId: 2, email: 'm@x.com', role: 'SALES_MANAGER' };
const quiet = new Date('2026-12-21T03:00:00Z'); // 22:00 EST previous day? use tz UTC hour 3 = quiet
const base = { channel: 'sms' as const, now: quiet, leadTimezone: 'UTC', sentLast24h: 5, sentLast7d: 9, totalAttempts: 99 };

test('flags cover all sms+call compliance functions, default enforced', () => {
  assert.deepEqual([...COMPLIANCE_FLAGS].sort(), [
    'callAiDisclosure','callConsent','callDailyCap','callLimits','callRecordingDisclosure','callTiming',
    'smsAiDisclosure','smsConsent','smsDailyCap','smsLimits','smsTiming'].sort());
  assert.ok(Object.values(DEFAULT_ENFORCED).every(Boolean));
});

test('each gate toggle exempts only its check', () => {
  const cfg = DEFAULT_COMPLIANCE_CONFIG;
  assert.equal(checkComplianceGate(base, cfg).code, 'QUIET_HOURS');
  assert.equal(checkComplianceGate({ ...base, exemptions: exemptionsFor({ ...DEFAULT_ENFORCED, smsTiming: false }, 'sms') }, cfg).code, 'FREQUENCY_CAP_DAILY');
  assert.equal(checkComplianceGate({ ...base, exemptions: exemptionsFor({ ...DEFAULT_ENFORCED, smsTiming: false, smsDailyCap: false }, 'sms') }, cfg).code, 'FREQUENCY_CAP_WEEKLY');
  assert.equal(checkComplianceGate({ ...base, exemptions: exemptionsFor({ ...DEFAULT_ENFORCED, smsTiming: false, smsDailyCap: false, smsLimits: false }, 'sms') }, cfg).allowed, true);
  // unknown tz is timing
  assert.equal(checkComplianceGate({ ...base, leadTimezone: null, sentLast24h: 0, sentLast7d: 0, totalAttempts: 0, exemptions: exemptionsFor({ ...DEFAULT_ENFORCED, smsTiming: false }, 'sms') }, cfg).allowed, true);
  // disclosures
  const ai = { ...base, leadTimezone: 'UTC', now: new Date('2026-12-21T15:00:00Z'), sentLast24h: 0, sentLast7d: 0, totalAttempts: 0, isAiGenerated: true, aiDisclosureIncluded: false };
  assert.equal(checkComplianceGate(ai, cfg).code, 'AI_DISCLOSURE_REQUIRED');
  assert.equal(checkComplianceGate({ ...ai, exemptions: exemptionsFor({ ...DEFAULT_ENFORCED, smsAiDisclosure: false }, 'sms') }, cfg).allowed, true);
  const rec = { ...ai, channel: 'voice' as const, isAiGenerated: false, recordingPlanned: true, recordingDisclosureIncluded: false };
  assert.equal(checkComplianceGate(rec, cfg).code, 'RECORDING_DISCLOSURE_REQUIRED');
  assert.equal(checkComplianceGate({ ...rec, exemptions: exemptionsFor({ ...DEFAULT_ENFORCED, callRecordingDisclosure: false }, 'voice') }, cfg).allowed, true);
  // sms toggle does not exempt voice
  assert.equal(checkComplianceGate({ ...base, channel: 'voice', exemptions: exemptionsFor({ ...DEFAULT_ENFORCED, smsTiming: false }, 'voice') }, cfg).code, 'QUIET_HOURS');
});

test('consent exemption only CONSENT_REQUIRED, never optout/revoked/expired', () => {
  const off = { ...DEFAULT_ENFORCED, smsConsent: false, callConsent: false };
  assert.equal(consentExemptionApplies(off, 'sms', 'CONSENT_REQUIRED'), true);
  for (const c of ['OPTED_OUT','CONSENT_REVOKED','CONSENT_EXPIRED','DO_NOT_CONTACT']) {
    assert.equal(consentExemptionApplies(off, 'sms', c), false, c);
    assert.equal(consentExemptionApplies(off, 'voice', c), false, c);
  }
  assert.equal(consentExemptionApplies(DEFAULT_ENFORCED, 'sms', 'CONSENT_REQUIRED'), false);
});

test('director-only put/get, other user unaffected, expiry, audit', async () => {
  resetUserComplianceMemoryForTests();
  const audits: any[] = [];
  const audit = async (e: any) => { audits.push(e); };
  const targetExists = async () => true;
  await assert.rejects(
    putUserCompliance({ organizationId: 1, actor: manager, targetUserId: 7, enforced: { smsConsent: false }, audit, targetExists }),
    (e: any) => e.httpStatus === 403);
  const saved = await putUserCompliance({ organizationId: 1, actor: director, targetUserId: 7,
    enforced: { smsConsent: false, smsDailyCap: false }, reason: 'test', audit, targetExists });
  assert.equal(saved.enforced.smsConsent, false);
  assert.equal(saved.enforced.smsTiming, true);
  const other = await getUserCompliance(1, 8);
  assert.equal(other.enforced.smsConsent, true);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'compliance.user_override.update');
  // expired -> all enforced
  await putUserCompliance({ organizationId: 1, actor: director, targetUserId: 7,
    enforced: { smsConsent: false }, expiresAt: new Date(Date.now() - 1000).toISOString(), audit, targetExists });
  const expired = await getUserCompliance(1, 7);
  assert.equal(expired.enforced.smsConsent, true);
  assert.equal(expired.expired, true);
  // cross-org target
  await assert.rejects(
    putUserCompliance({ organizationId: 1, actor: director, targetUserId: 99, enforced: {}, audit, targetExists: async () => false }),
    (e: any) => e.httpStatus === 404);
});

test('migration 0018 + wiring', () => {
  const sql = fs.readFileSync(new URL('../drizzle/0018_user_compliance_overrides.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS user_compliance_overrides/);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /tenant_isolation/);
  const runner = fs.readFileSync(new URL('../src/server/migrationRunner.ts', import.meta.url), 'utf8');
  assert.match(runner, /'0018'/);
  const team = fs.readFileSync(new URL('../src/components/TeamPage.tsx', import.meta.url), 'utf8');
  assert.match(team, /Compliance Controls/);
  assert.match(team, /ON = enforced/);
  const server = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  assert.match(server, /userComplianceBypass/);
});
