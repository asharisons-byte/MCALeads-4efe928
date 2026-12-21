/**
 * Compliance gate v2 (Sprint 2, MCA-013/014).
 *
 * Layered AFTER the Sprint 1 consent gate (which remains fail-closed and
 * unchanged): even with consent, a send/call must pass quiet hours in the
 * lead's timezone, per-contact frequency/attempt caps, sender-identity
 * verification, and AI/recording disclosure requirements. Every block
 * returns a machine-readable reason for audit + UI display.
 *
 * Defaults are conservative and env-overridable per deployment; unknown
 * lead timezone fails closed for marketing sends unless the caller
 * supplies a timezone (never guess a permissive one).
 */

export type GateChannel = 'sms' | 'voice' | 'email';

export interface ComplianceConfig {
  quietHoursStart: number; // local hour, inclusive (default 21)
  quietHoursEnd: number; // local hour, exclusive (default 8)
  maxPerContactPerDay: number; // default 1 marketing message/day/channel
  maxPerContactPerWeek: number; // default 3
  maxAttemptsPerContact: number; // lifetime attempt cap, default 10
  requireAiDisclosure: boolean; // AI voice/SMS must disclose
  requireRecordingDisclosure: boolean;
}

export const DEFAULT_COMPLIANCE_CONFIG: ComplianceConfig = {
  quietHoursStart: 21,
  quietHoursEnd: 8,
  maxPerContactPerDay: 1,
  maxPerContactPerWeek: 3,
  maxAttemptsPerContact: 10,
  requireAiDisclosure: true,
  requireRecordingDisclosure: true,
};

export function complianceGateEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.COMPLIANCE_GATE_ENFORCE === 'true') return true;
  if (env.COMPLIANCE_GATE_ENFORCE === 'false') return false;
  return env.NODE_ENV === 'production';
}

export function complianceConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ComplianceConfig {
  const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    quietHoursStart: num(env.COMPLIANCE_QUIET_HOURS_START, DEFAULT_COMPLIANCE_CONFIG.quietHoursStart),
    quietHoursEnd: num(env.COMPLIANCE_QUIET_HOURS_END, DEFAULT_COMPLIANCE_CONFIG.quietHoursEnd),
    maxPerContactPerDay: num(env.COMPLIANCE_MAX_PER_DAY, DEFAULT_COMPLIANCE_CONFIG.maxPerContactPerDay),
    maxPerContactPerWeek: num(env.COMPLIANCE_MAX_PER_WEEK, DEFAULT_COMPLIANCE_CONFIG.maxPerContactPerWeek),
    maxAttemptsPerContact: num(env.COMPLIANCE_MAX_ATTEMPTS, DEFAULT_COMPLIANCE_CONFIG.maxAttemptsPerContact),
    requireAiDisclosure: env.COMPLIANCE_REQUIRE_AI_DISCLOSURE !== 'false',
    requireRecordingDisclosure: env.COMPLIANCE_REQUIRE_RECORDING_DISCLOSURE !== 'false',
  };
}

/** US state -> IANA timezone (primary zone; multi-zone states use the most populous). */
export const US_STATE_TIMEZONES: Record<string, string> = {
  AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix',
  AR: 'America/Chicago', CA: 'America/Los_Angeles', CO: 'America/Denver',
  CT: 'America/New_York', DE: 'America/New_York', FL: 'America/New_York',
  GA: 'America/New_York', HI: 'Pacific/Honolulu', ID: 'America/Boise',
  IL: 'America/Chicago', IN: 'America/Indiana/Indianapolis', IA: 'America/Chicago',
  KS: 'America/Chicago', KY: 'America/New_York', LA: 'America/Chicago',
  ME: 'America/New_York', MD: 'America/New_York', MA: 'America/New_York',
  MI: 'America/Detroit', MN: 'America/Chicago', MS: 'America/Chicago',
  MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago',
  NV: 'America/Los_Angeles', NH: 'America/New_York', NJ: 'America/New_York',
  NM: 'America/Denver', NY: 'America/New_York', NC: 'America/New_York',
  ND: 'America/Chicago', OH: 'America/New_York', OK: 'America/Chicago',
  OR: 'America/Los_Angeles', PA: 'America/New_York', RI: 'America/New_York',
  SC: 'America/New_York', SD: 'America/Chicago', TN: 'America/Chicago',
  TX: 'America/Chicago', UT: 'America/Denver', VT: 'America/New_York',
  VA: 'America/New_York', WA: 'America/Los_Angeles', WV: 'America/New_York',
  WI: 'America/Chicago', WY: 'America/Denver', DC: 'America/New_York',
};

/**
 * Single-timezone countries by E.164 country code. Multi-zone countries
 * (US/CA/AU/BR/RU/MX/ID) are deliberately absent: guessing would either
 * block legitimate sends or violate quiet hours. A lead with no state
 * and a +92 number previously failed closed as TIMEZONE_UNKNOWN even
 * though Pakistan has exactly one timezone.
 */
export const COUNTRY_CODE_TIMEZONES: Record<string, string> = {
  '92': 'Asia/Karachi', '91': 'Asia/Kolkata', '880': 'Asia/Dhaka',
  '94': 'Asia/Colombo', '977': 'Asia/Kathmandu', '971': 'Asia/Dubai',
  '966': 'Asia/Riyadh', '974': 'Asia/Qatar', '965': 'Asia/Kuwait',
  '968': 'Asia/Muscat', '973': 'Asia/Bahrain', '65': 'Asia/Singapore',
  '60': 'Asia/Kuala_Lumpur', '63': 'Asia/Manila', '66': 'Asia/Bangkok',
  '84': 'Asia/Ho_Chi_Minh', '86': 'Asia/Shanghai', '81': 'Asia/Tokyo',
  '82': 'Asia/Seoul', '64': 'Pacific/Auckland', '44': 'Europe/London',
  '353': 'Europe/Dublin', '49': 'Europe/Berlin', '33': 'Europe/Paris',
  '34': 'Europe/Madrid', '39': 'Europe/Rome', '31': 'Europe/Amsterdam',
  '27': 'Africa/Johannesburg', '234': 'Africa/Lagos', '254': 'Africa/Nairobi',
  '20': 'Africa/Cairo',
};

export function timezoneForPhone(phone?: string | null): string | null {
  const raw = String(phone || '').trim();
  if (!raw.startsWith('+') && !raw.startsWith('00')) return null;
  const digits = raw.replace(/\D/g, '').replace(/^00/, '');
  for (const len of [3, 2, 1]) {
    const tz = COUNTRY_CODE_TIMEZONES[digits.slice(0, len)];
    if (tz) return tz;
  }
  return null;
}

export function timezoneForLead(lead: {
  timezone?: string | null;
  stateRegion?: string | null;
  state?: string | null;
  phone?: string | null;
  phoneE164?: string | null;
}): string | null {
  if (lead.timezone) {
    try {
      Intl.DateTimeFormat('en-US', { timeZone: lead.timezone });
      return lead.timezone;
    } catch {
      return null;
    }
  }
  const state = String(lead.stateRegion || lead.state || '').trim().toUpperCase();
  if (US_STATE_TIMEZONES[state]) return US_STATE_TIMEZONES[state];
  return timezoneForPhone(lead.phoneE164 || lead.phone);
}

export function localHourInTimezone(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  return hour === 24 ? 0 : hour;
}

export function isQuietHours(date: Date, timeZone: string, config: ComplianceConfig): boolean {
  const hour = localHourInTimezone(date, timeZone);
  const { quietHoursStart: start, quietHoursEnd: end } = config;
  if (start === end) return false;
  // Window wraps midnight in the normal case (21 -> 8).
  return start > end ? hour >= start || hour < end : hour >= start && hour < end;
}

export interface ComplianceGateInput {
  channel: GateChannel;
  now: Date;
  leadTimezone: string | null;
  /** Sends/attempts to this contact on this channel, from durable records. */
  sentLast24h: number;
  sentLast7d: number;
  totalAttempts: number;
  isAiGenerated?: boolean;
  aiDisclosureIncluded?: boolean;
  recordingPlanned?: boolean;
  recordingDisclosureIncluded?: boolean;
  /** Transactional/reply traffic may bypass quiet hours + caps, never consent/suppression. */
  transactional?: boolean;
  /** Per-staff-user exemptions (director-granted, audited). Keys are gate codes. */
  exemptions?: ReadonlySet<string> | readonly string[];
}

export interface ComplianceGateResult {
  allowed: boolean;
  code: string;
  reason: string;
}

const allow: ComplianceGateResult = { allowed: true, code: 'OK', reason: 'Compliance gate passed' };
const block = (code: string, reason: string): ComplianceGateResult => ({
  allowed: false,
  code,
  reason,
});

export function checkComplianceGate(
  input: ComplianceGateInput,
  config: ComplianceConfig = complianceConfigFromEnv()
): ComplianceGateResult {
  const exempt = (code: string) => {
    const e: any = input.exemptions;
    return Boolean(e && (typeof e.has === 'function' ? e.has(code) : e.includes(code)));
  };
  if (input.isAiGenerated && config.requireAiDisclosure && !input.aiDisclosureIncluded && !exempt('AI_DISCLOSURE_REQUIRED')) {
    return block('AI_DISCLOSURE_REQUIRED', 'AI-generated outreach must disclose AI involvement');
  }
  if (input.recordingPlanned && config.requireRecordingDisclosure && !input.recordingDisclosureIncluded && !exempt('RECORDING_DISCLOSURE_REQUIRED')) {
    return block('RECORDING_DISCLOSURE_REQUIRED', 'Recorded calls must include a recording disclosure');
  }
  if (input.transactional) return allow;

  if (!input.leadTimezone && !exempt('TIMEZONE_UNKNOWN')) {
    return block(
      'TIMEZONE_UNKNOWN',
      'Lead timezone unknown; marketing send blocked until timezone is known (fail closed)'
    );
  }
  if (input.leadTimezone && isQuietHours(input.now, input.leadTimezone, config) && !exempt('QUIET_HOURS')) {
    return block(
      'QUIET_HOURS',
      `Quiet hours in lead timezone ${input.leadTimezone} (${config.quietHoursStart}:00-${config.quietHoursEnd}:00 local)`
    );
  }
  if (input.sentLast24h >= config.maxPerContactPerDay && !exempt('FREQUENCY_CAP_DAILY')) {
    return block('FREQUENCY_CAP_DAILY', `Daily cap reached (${config.maxPerContactPerDay}/day on ${input.channel})`);
  }
  if (input.sentLast7d >= config.maxPerContactPerWeek && !exempt('FREQUENCY_CAP_WEEKLY')) {
    return block('FREQUENCY_CAP_WEEKLY', `Weekly cap reached (${config.maxPerContactPerWeek}/week on ${input.channel})`);
  }
  if (input.totalAttempts >= config.maxAttemptsPerContact && !exempt('ATTEMPT_CAP')) {
    return block('ATTEMPT_CAP', `Lifetime attempt cap reached (${config.maxAttemptsPerContact})`);
  }
  return allow;
}

/** Next instant quiet hours end in the lead timezone (for job run_after). */
export function nextAllowedSendTime(now: Date, timeZone: string, config: ComplianceConfig): Date {
  if (!isQuietHours(now, timeZone, config)) return now;
  // Step forward in 15-minute increments; bounded to 48h. Simple and
  // DST-safe because each candidate is re-evaluated in local time.
  const step = 15 * 60 * 1000;
  for (let i = 1; i <= 192; i++) {
    const candidate = new Date(now.getTime() + i * step);
    if (!isQuietHours(candidate, timeZone, config)) return candidate;
  }
  return new Date(now.getTime() + 24 * 60 * 60 * 1000);
}
