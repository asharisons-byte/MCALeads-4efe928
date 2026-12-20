/**
 * Operator test-number allowlist (SMS limits repair).
 *
 * Compliance caps (1/day, 3/week, 10 lifetime), quiet hours and the
 * consent-registry requirement are correct for leads, but they also
 * blocked the operator from testing their own numbers. Numbers listed
 * in SMS_OPERATOR_TEST_NUMBERS (comma-separated, any format; matched
 * on last-10 digits) bypass caps + quiet hours + consent-registry on
 * MANUAL sends only. Campaigns, sequences, bulk batches and AI sends
 * never bypass. Opt-out/STOP suppression, revoked/expired consent,
 * sender-registry verification and provider errors are NEVER bypassed.
 * Every bypass is audit-logged by the caller with reason
 * `operator_test_allowlist`.
 */
import {
  nextAllowedSendTime,
  type ComplianceConfig,
} from './complianceGate.js';

const last10 = (phone: string | null | undefined): string =>
  String(phone || '').replace(/\D/g, '').slice(-10);

export function operatorTestNumbers(env: NodeJS.ProcessEnv = process.env): string[] {
  return String(env.SMS_OPERATOR_TEST_NUMBERS || '')
    .split(',')
    .map((n) => last10(n.trim()))
    .filter((n) => n.length === 10);
}

export function isOperatorTestNumber(
  phone: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const target = last10(phone);
  return target.length === 10 && operatorTestNumbers(env).includes(target);
}

/** Consent outcomes that must never be bypassed, even for test numbers. */
const NEVER_BYPASS_CONSENT = new Set(['OPTED_OUT', 'CONSENT_REVOKED', 'CONSENT_EXPIRED']);

export function operatorTestBypass(params: {
  phone: string | null | undefined;
  /** True only for a single manual composer send (no batch/campaign/AI). */
  manual: boolean;
  consentCode?: string | null;
  env?: NodeJS.ProcessEnv;
}): { bypass: boolean; reason: 'operator_test_allowlist' | null } {
  if (!params.manual) return { bypass: false, reason: null };
  if (params.consentCode && NEVER_BYPASS_CONSENT.has(params.consentCode)) {
    return { bypass: false, reason: null };
  }
  if (!isOperatorTestNumber(params.phone, params.env)) {
    return { bypass: false, reason: null };
  }
  return { bypass: true, reason: 'operator_test_allowlist' };
}

/**
 * Gate/limit blocks: the message was never attempted at the provider,
 * so the lead must NOT be marked Fail SMS for these. Only provider /
 * delivery failures earn that stage.
 */
export const LIMIT_BLOCK_CODES = new Set([
  'FREQUENCY_CAP_DAILY',
  'FREQUENCY_CAP_WEEKLY',
  'ATTEMPT_CAP',
  'QUIET_HOURS',
  'TIMEZONE_UNKNOWN',
  'CONSENT_REQUIRED',
  'CONSENT_REVOKED',
  'CONSENT_EXPIRED',
]);

export function isLimitBlockCode(code: string | null | undefined): boolean {
  return Boolean(code && LIMIT_BLOCK_CODES.has(code));
}

/**
 * When a limit-blocked manual send may be retried. Quiet hours: end of
 * the quiet window in the lead timezone. Frequency caps: when the
 * oldest counted send leaves the rolling window. Lifetime cap and
 * consent blocks have no automatic retry time (null).
 */
export function nextAllowedAfterBlock(params: {
  code: string;
  now: Date;
  leadTimezone: string | null;
  config: ComplianceConfig;
  /** Oldest SENT message inside the relevant rolling window, if known. */
  oldestSentAt: Date | null;
}): Date | null {
  const { code, now, leadTimezone, config, oldestSentAt } = params;
  if (code === 'QUIET_HOURS' && leadTimezone) {
    return nextAllowedSendTime(now, leadTimezone, config);
  }
  if (code === 'FREQUENCY_CAP_DAILY') {
    return oldestSentAt
      ? new Date(oldestSentAt.getTime() + 24 * 3600 * 1000)
      : new Date(now.getTime() + 24 * 3600 * 1000);
  }
  if (code === 'FREQUENCY_CAP_WEEKLY') {
    return oldestSentAt
      ? new Date(oldestSentAt.getTime() + 7 * 24 * 3600 * 1000)
      : new Date(now.getTime() + 7 * 24 * 3600 * 1000);
  }
  return null;
}
