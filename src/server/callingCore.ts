/**
 * Shared calling core (Sprint 5 batch A, MCA-036/037/038): coded
 * errors, audit helper, home-PC Sophia agent token handling, env
 * configuration, business-hours evaluation, disposition taxonomy and
 * answering-machine-detection classification.
 *
 * Sophia runs on the operator's LOCAL HOME PC. The PC agent makes
 * OUTBOUND connections to this app (registration, heartbeat /
 * polling, post-call sync); inbound call media arrives over the
 * Telnyx SIP trunk direct to that PC (batch D, user-confirmed).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { getAuditStore } from '../db/sprint2Repository.js';
import {
  CallingStoreUnavailableError,
  type BusinessHours,
  type SipFallbackMode,
  type SipNoAnswerAction,
} from '../db/callingRepository.js';
import { recordAudit } from './auditLog.js';
import { listPiiRedactionPolicies } from '../db/costAttributionRepository.js';
import {
  DEFAULT_PII_POLICY,
  PII_FIELDS,
  redactForLog,
  type EffectivePiiPolicy,
} from './piiRedactionCore.js';
import {
  LeadManagementError,
  type LeadManagementActor,
  type LeadManagementCtx,
} from './leadManagementService.js';

export class CallingError extends LeadManagementError {}
export const callingBad = (msg: string, code = 'CALLING_BAD_REQUEST') =>
  new CallingError(code, 400, msg);
export const callingNotFound = (what: string) =>
  new CallingError('NOT_FOUND', 404, `${what} not found in this organisation`);
export const callingConflict = (msg: string, code: string) =>
  new CallingError(code, 409, msg);
export const callingForbidden = (msg: string, code: string) =>
  new CallingError(code, 403, msg);
export const callingUnavailable = (msg: string, code: string) =>
  new CallingError(code, 503, msg);

export type CallingActor = LeadManagementActor;
export type CallingCtx = LeadManagementCtx;

export async function auditCalling(
  organizationId: number,
  actor: CallingActor,
  ctx: CallingCtx,
  action: string,
  resourceType: string,
  resourceId: string,
  outcome: 'success' | 'denied' | 'failed' = 'success',
  reason: string | null = null,
  newData?: unknown
) {
  // MCA-044: audit payloads are log copies — PII in newData is masked
  // per the org redaction policy (default: phone/email). Actor
  // identity fields stay intact for accountability; stored lead data
  // is never touched.
  let safeNewData = newData;
  if (newData !== undefined) {
    let policy: EffectivePiiPolicy = { ...DEFAULT_PII_POLICY };
    try {
      const row = (await listPiiRedactionPolicies(organizationId))[0];
      if (row) {
        policy = {
          fields: (row.fields ?? []).filter((f) => PII_FIELDS.includes(f)),
          applyToLogs: row.applyToLogs,
          applyToExports: row.applyToExports,
          applyToPrompts: row.applyToPrompts,
          maskStyle: row.maskStyle === 'partial' ? 'partial' : 'full',
          isActive: row.isActive,
          source: 'stored',
          storeAvailable: true,
          updatedByUserId: row.updatedByUserId,
          updatedAt: row.updatedAt?.toISOString() ?? null,
        };
      }
    } catch {
      // Pre-migration / store error: default policy still masks.
    }
    safeNewData = redactForLog(newData, policy);
  }
  await recordAudit(getAuditStore(), {
    organizationId,
    userId: actor.userId,
    actorEmail: actor.email,
    actorRole: actor.role,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    action,
    resourceType,
    resourceId,
    outcome,
    reason,
    ...(newData !== undefined ? { newData: safeNewData } : {}),
  });
}

/** Reads degrade pre-migration; mutations never call this. */
export async function readDegradingCalling<T>(
  fn: () => Promise<T>,
  fallback: T
): Promise<{ data: T; storeAvailable: boolean }> {
  try {
    return { data: await fn(), storeAvailable: true };
  } catch (err: any) {
    if (err instanceof CallingStoreUnavailableError) {
      return { data: fallback, storeAvailable: false };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Env configuration (names only in .env.example; unset = fail closed)
// ---------------------------------------------------------------------------

export interface CallingConfig {
  /** Shared bootstrap token for the home-PC agent (env). Per-org agent
   *  tokens (hashed in sophia_agents) are preferred; this env token is
   *  the single-tenant bootstrap, scoped to SOPHIA_AGENT_ORG_ID. */
  agentToken: string | null;
  agentOrgId: number | null;
  heartbeatFreshSeconds: number;
  /** Sophia backend base URL (existing AI_BACKEND_URL shape). The home
   *  PC is reached through the agent poll/heartbeat, NOT by dialling
   *  into the PC; this URL is only the already-configured backend the
   *  outbound AI-call proxy uses. */
  aiBackendUrl: string | null;
  telnyxApiKey: string | null;
  telnyxApiBaseUrl: string;
  ivrVoice: string;
  dialerMaxConcurrency: number;
}

export function callingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CallingConfig {
  const fresh = Number(env.SOPHIA_AGENT_HEARTBEAT_FRESH_SECONDS);
  const org = Number(env.SOPHIA_AGENT_ORG_ID);
  const concurrency = Number(env.DIALER_MAX_CONCURRENCY);
  return {
    agentToken: String(env.SOPHIA_AGENT_TOKEN || '').trim() || null,
    agentOrgId: Number.isFinite(org) && org > 0 ? Math.floor(org) : null,
    heartbeatFreshSeconds:
      Number.isFinite(fresh) && fresh >= 10 ? Math.min(Math.floor(fresh), 3600) : 90,
    aiBackendUrl:
      String(env.AI_BACKEND_URL || env.AI_BACKEND_PUBLIC_URL || '').trim().replace(/\/+$/, '') || null,
    telnyxApiKey: String(env.TELNYX_API_KEY || '').trim() || null,
    telnyxApiBaseUrl: String(env.TELNYX_API_BASE_URL || 'https://api.telnyx.com/v2')
      .trim()
      .replace(/\/+$/, ''),
    ivrVoice: String(env.INBOUND_IVR_VOICE || 'female').trim() || 'female',
    dialerMaxConcurrency:
      Number.isFinite(concurrency) && concurrency >= 1
        ? Math.min(Math.floor(concurrency), 10)
        : 3,
  };
}

// ---------------------------------------------------------------------------
// Agent tokens: generated once, shown once, stored as SHA-256 hash only
// ---------------------------------------------------------------------------

export function generateAgentToken(): string {
  return `sophia_${randomBytes(32).toString('hex')}`;
}

export function hashAgentToken(token: string): string {
  return createHash('sha256').update(String(token), 'utf8').digest('hex');
}

/** Constant-time compare of two token hashes / shared secrets. */
export function constantTimeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) {
    // Still run a compare against self to avoid a trivial length oracle.
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export function agentTokenMatches(
  presentedToken: string | null | undefined,
  storedHash: string | null | undefined
): boolean {
  if (!presentedToken || !storedHash) return false;
  return constantTimeEqual(hashAgentToken(presentedToken), storedHash);
}

// ---------------------------------------------------------------------------
// Business hours (per routing config; evaluated in the config timezone)
// ---------------------------------------------------------------------------

function localParts(date: Date, timeZone: string): { weekday: number; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(date);
  const weekdayName = parts.find((p) => p.type === 'weekday')?.value || 'Sun';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);
  let hour = Number(parts.find((p) => p.type === 'hour')?.value);
  if (hour === 24) hour = 0;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value) || 0;
  return { weekday: weekday < 0 ? 0 : weekday, minutes: hour * 60 + minute };
}

function parseHhMm(value: string): number | null {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * True when `now` is inside the configured business hours. An empty /
 * absent schedule means "always open" (the operator has not restricted
 * hours); a day explicitly set to null is closed that day. Invalid
 * timezone fails closed to after-hours (voicemail), never dead air.
 */
export function isWithinBusinessHours(
  businessHours: BusinessHours | null | undefined,
  timezone: string,
  now: Date
): boolean {
  const days = businessHours?.days;
  if (!days || Object.keys(days).length === 0) return true;
  let parts: { weekday: number; minutes: number };
  try {
    parts = localParts(now, timezone || 'America/New_York');
  } catch {
    return false;
  }
  const today = days[String(parts.weekday)];
  if (today === undefined) return true; // unconfigured day = open
  if (today === null) return false;
  const open = parseHhMm(today[0]);
  const close = parseHhMm(today[1]);
  if (open == null || close == null) return false;
  if (close > open) return parts.minutes >= open && parts.minutes < close;
  // Overnight window (e.g. 22:00-06:00).
  return parts.minutes >= open || parts.minutes < close;
}

export function validateBusinessHours(input: any): BusinessHours {
  if (input == null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw callingBad('businessHours must be an object like {"days":{"1":["09:00","17:00"],"0":null}}');
  }
  const daysIn = input.days ?? {};
  if (typeof daysIn !== 'object' || Array.isArray(daysIn)) {
    throw callingBad('businessHours.days must be an object keyed by weekday 0-6');
  }
  const days: Record<string, [string, string] | null> = {};
  for (const [key, value] of Object.entries(daysIn)) {
    if (!/^[0-6]$/.test(key)) throw callingBad(`businessHours day "${key}" must be 0-6`);
    if (value === null) {
      days[key] = null;
      continue;
    }
    if (!Array.isArray(value) || value.length !== 2 ||
        parseHhMm(String(value[0])) == null || parseHhMm(String(value[1])) == null) {
      throw callingBad(`businessHours day ${key} must be null or ["HH:MM","HH:MM"]`);
    }
    days[key] = [String(value[0]), String(value[1])];
  }
  return { days };
}

export function validateTimezone(timezone: string): string {
  const tz = String(timezone || '').trim() || 'America/New_York';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw callingBad(`timezone "${tz}" is not a valid IANA timezone`);
  }
  return tz;
}

// ---------------------------------------------------------------------------
// Disposition taxonomy (MCA-038 wrap-up; also used by MCA-036 sync)
// ---------------------------------------------------------------------------

export const CALL_DISPOSITIONS = [
  'connected_interested',
  'connected_not_interested',
  'callback_requested',
  'appointment_booked',
  'voicemail_left',
  'voicemail_received',
  'no_answer',
  'busy',
  'wrong_number',
  'do_not_call',
  'gatekeeper',
  'abandoned',
  'failed',
  'other',
] as const;
export type CallDisposition = (typeof CALL_DISPOSITIONS)[number];

export function validateDisposition(value: unknown): CallDisposition {
  const disposition = String(value || '').trim();
  if (!(CALL_DISPOSITIONS as readonly string[]).includes(disposition)) {
    throw callingBad(
      `disposition must be one of: ${CALL_DISPOSITIONS.join(', ')}`,
      'DISPOSITION_INVALID'
    );
  }
  return disposition as CallDisposition;
}

/** Dispositions that must also suppress future outreach to the lead. */
export const SUPPRESSING_DISPOSITIONS = new Set<string>(['do_not_call', 'wrong_number']);

// ---------------------------------------------------------------------------
// Answering machine detection (AMD) hook classification
// ---------------------------------------------------------------------------

export type AmdResult = 'human' | 'machine' | 'fax' | 'unknown';

/**
 * Classify a Telnyx AMD signal. The documented webhook is
 * call.machine.detection.ended; the result field shape varies by
 * answering_machine_detection mode, so several known field names are
 * read defensively and anything unrecognised is 'unknown' — never
 * guessed as human.
 */
export function classifyAmd(payload: any): AmdResult {
  const raw = String(
    payload?.result ??
      payload?.machine_detection_result ??
      payload?.answering_machine_detection_result ??
      payload?.detection_result ??
      ''
  ).trim().toLowerCase();
  if (!raw) return 'unknown';
  if (raw.includes('fax')) return 'fax';
  if (raw.includes('machine') || raw.includes('voicemail') || raw.includes('answering')) {
    return 'machine';
  }
  if (raw.includes('human') || raw === 'person') return 'human';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// SIP trunk (batch D, MCA-036): destination validation, defensive webhook
// signal extraction, no-answer classification.
//
// USER-CONFIRMED topology: inbound arrives over a Telnyx SIP trunk
// direct to the home-PC Sophia (no softphone, no call forwarding).
// MCA records the SIP destination / trunk reference and the heartbeat
// state, but it cannot reroute a SIP leg Telnyx has already delivered
// to the PC, and this codebase has NO call-control transfer action
// (only answer/speak/gather_using_speak/record_start/hangup). SIP
// credentials/passwords are never accepted or stored by this app —
// they live only in Telnyx and on the home PC.
// ---------------------------------------------------------------------------

export const SIP_FALLBACK_MODES: SipFallbackMode[] = ['ivr', 'voicemail'];
export const SIP_NO_ANSWER_ACTIONS: SipNoAnswerAction[] = [
  'voicemail',
  'ivr',
  'task_only',
];

/** Input field names that would carry a SIP secret. Refused outright. */
const SIP_CREDENTIAL_FIELDS = [
  'sipPassword', 'sip_password', 'sipCredential', 'sipCredentials',
  'sip_credential', 'sip_credentials', 'sipAuthPassword', 'sip_auth_password',
  'trunkPassword', 'trunk_password', 'password', 'authPassword',
];

/**
 * Refuse any attempt to hand this app a SIP credential. The error
 * names the rule, never echoes the value.
 */
export function assertNoSipCredentials(input: any): void {
  if (!input || typeof input !== 'object') return;
  for (const field of SIP_CREDENTIAL_FIELDS) {
    const value = (input as any)[field];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      throw callingBad(
        'SIP credentials/passwords are never stored in this app; keep them in Telnyx and on the home PC only',
        'SIP_CREDENTIALS_NOT_STORED'
      );
    }
  }
}

const SIP_HOST_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const SIP_USER_RE = /^[A-Za-z0-9._~!$&'()*+,;=%-]+$/;

/**
 * Validate a SIP destination as the Telnyx trunk presents it. Accepted
 * shapes: a sip:/sips: URI (`sip:user@host[:port][;params]`), a bare
 * `user@host[:port]` endpoint, or a single registered-endpoint
 * identifier token (letters/digits/._-). A password in the userinfo
 * (`sip:user:pass@host`), auth parameters, other schemes, whitespace
 * and missing/invalid hosts are refused. Returns the normalised
 * destination (scheme/host lowercased) or null for blank input.
 */
export function validateSipDestination(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const bad = (msg: string) => callingBad(msg, 'SIP_DESTINATION_INVALID');
  if (raw.length > 320) throw bad('sipDestination is too long (max 320 characters)');
  if (/\s/.test(raw) || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw bad('sipDestination must not contain whitespace or control characters');
  }
  if (/[?&](password|auth|credential)/i.test(raw) || /;(password|auth)=/i.test(raw)) {
    throw callingBad(
      'sipDestination must not carry credentials; SIP passwords live in Telnyx and on the home PC only',
      'SIP_CREDENTIALS_NOT_STORED'
    );
  }
  // Single registered-endpoint identifier token, e.g. "sophia-home-pc".
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/.test(raw) && !raw.includes('@')) {
    return raw;
  }
  let scheme = '';
  let rest = raw;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(raw);
  if (schemeMatch && !/^\d+$/.test(schemeMatch[1])) {
    scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'sip' && scheme !== 'sips') {
      throw bad('sipDestination scheme must be sip: or sips: (or a bare user@host endpoint)');
    }
    rest = schemeMatch[2].replace(/^\/\//, '');
  }
  const [authority, ...paramParts] = rest.split(';');
  const params = paramParts.length ? `;${paramParts.join(';')}` : '';
  if (params && !/^;[A-Za-z0-9._~!$&'()*+,;=%-]+$/.test(params)) {
    throw bad('sipDestination parameters are not valid SIP URI parameters');
  }
  const at = authority.lastIndexOf('@');
  let user = '';
  let hostPort = authority;
  if (at >= 0) {
    user = authority.slice(0, at);
    hostPort = authority.slice(at + 1);
    if (user.includes(':')) {
      throw callingBad(
        'sipDestination must not embed a password (user:password@host); SIP credentials are never stored here',
        'SIP_CREDENTIALS_NOT_STORED'
      );
    }
    if (!user || !SIP_USER_RE.test(user)) {
      throw bad('sipDestination user part is not a valid SIP user/endpoint identifier');
    }
  } else if (scheme) {
    throw bad('sipDestination SIP URI must look like sip:user@host');
  }
  let host = hostPort;
  let port = '';
  const portMatch = /^(.*):(\d{1,5})$/.exec(hostPort);
  if (portMatch) {
    host = portMatch[1];
    const portNum = Number(portMatch[2]);
    if (portNum < 1 || portNum > 65535) throw bad('sipDestination port must be 1-65535');
    port = `:${portNum}`;
  } else if (hostPort.includes(':')) {
    throw bad('sipDestination host:port is malformed');
  }
  host = host.replace(/^\[(.*)\]$/, '$1');
  const isIpv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) &&
    host.split('.').every((o) => Number(o) <= 255);
  const isIpv6 = /^[0-9a-f:]+$/i.test(host) && host.includes(':');
  if (!isIpv4 && !isIpv6 && !SIP_HOST_RE.test(host)) {
    throw bad('sipDestination host is not a valid hostname or IP address');
  }
  const hostOut = isIpv6 ? `[${host.toLowerCase()}]` : host.toLowerCase();
  const userOut = user ? `${user}@` : '';
  return `${scheme ? `${scheme}:` : ''}${userOut}${hostOut}${port}${params}`;
}

export function validateSipFallbackMode(value: unknown): SipFallbackMode {
  const mode = String(value || '').trim().toLowerCase();
  if (!(SIP_FALLBACK_MODES as string[]).includes(mode)) {
    throw callingBad(
      `sipFallbackMode must be one of: ${SIP_FALLBACK_MODES.join(', ')}`,
      'SIP_FALLBACK_MODE_INVALID'
    );
  }
  return mode as SipFallbackMode;
}

export function validateSipNoAnswerAction(value: unknown): SipNoAnswerAction {
  const action = String(value || '').trim().toLowerCase();
  if (!(SIP_NO_ANSWER_ACTIONS as string[]).includes(action)) {
    throw callingBad(
      `sipNoAnswerAction must be one of: ${SIP_NO_ANSWER_ACTIONS.join(', ')}`,
      'SIP_NO_ANSWER_ACTION_INVALID'
    );
  }
  return action as SipNoAnswerAction;
}

export function validateSipRingTimeoutSeconds(value: unknown): number {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 5 || seconds > 300) {
    throw callingBad(
      'sipRingTimeoutSeconds must be between 5 and 300 seconds',
      'SIP_RING_TIMEOUT_INVALID'
    );
  }
  return Math.round(seconds);
}

/** User part of a SIP URI / endpoint, e.g. the dialled number. */
export function sipUriUserPart(value: string | null | undefined): string | null {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const stripped = raw.replace(/^sips?:/i, '').replace(/^\/\//, '');
  const at = stripped.lastIndexOf('@');
  if (at <= 0) return null;
  const user = stripped.slice(0, at).split(';')[0].trim();
  return user || null;
}

export interface SipSignal {
  /** True when the payload carries any SIP-trunk indication. */
  viaSipTrunk: boolean;
  sipDestination: string | null;
  sipTrunkId: string | null;
  sipTrunkName: string | null;
  connectionId: string | null;
  /**
   * 'call_control' only when the payload explicitly indicates a
   * Voice API / failover leg MCA may drive with Call Control media
   * actions; 'sip_pc' when the leg was delivered to the PC over SIP;
   * null when the payload says nothing either way.
   */
  mediaControl: 'sip_pc' | 'call_control' | null;
  /** Header/field names that evidenced the SIP leg (names only). */
  evidence: string[];
}

function headerPairs(payload: any): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  const sources = [
    payload?.sip_headers, payload?.sipHeaders, payload?.headers,
    payload?.custom_headers, payload?.customHeaders,
  ];
  for (const source of sources) {
    if (!source) continue;
    if (Array.isArray(source)) {
      for (const item of source) {
        const name = String(item?.name ?? item?.key ?? '').trim();
        const value = String(item?.value ?? '').trim();
        if (name && value) out.push({ name, value });
      }
    } else if (typeof source === 'object') {
      for (const [name, value] of Object.entries(source)) {
        if (value != null && String(value).trim()) {
          out.push({ name, value: String(value).trim() });
        }
      }
    }
  }
  return out;
}

function firstString(payload: any, fields: string[]): { field: string; value: string } | null {
  for (const field of fields) {
    const value = payload?.[field];
    if (value != null && String(value).trim()) {
      return { field, value: String(value).trim() };
    }
  }
  return null;
}

/**
 * Read SIP-trunk indications from a Telnyx voice webhook payload
 * DEFENSIVELY: several plausible field/header names are checked and
 * nothing is asserted about which ones Telnyx actually sends for a
 * SIP connection — the operator verifies the real payload shape in
 * the Telnyx portal / webhook logs (see SPRINT-5-NOTES batch D).
 * Values that look like credentials are never returned.
 */
export function extractSipSignal(payload: any): SipSignal {
  const evidence: string[] = [];
  let sipDestination: string | null = null;
  const destinationField = firstString(payload, [
    'sip_destination', 'sipDestination', 'destination_sip_uri',
    'to_sip_uri', 'sip_uri', 'request_uri', 'ruri', 'destination',
  ]);
  if (destinationField && /sips?:|@/.test(destinationField.value)) {
    try {
      sipDestination = validateSipDestination(destinationField.value);
      if (sipDestination) evidence.push(destinationField.field);
    } catch {
      sipDestination = null; // unparseable/credential-bearing: ignore, never store
    }
  }
  const trunkField = firstString(payload, [
    'sip_trunk_id', 'sipTrunkId', 'trunk_id', 'sip_connection_id',
  ]);
  if (trunkField) evidence.push(trunkField.field);
  const trunkNameField = firstString(payload, [
    'sip_trunk_name', 'sipTrunkName', 'trunk_name', 'connection_name',
  ]);
  const connectionField = firstString(payload, ['connection_id', 'connectionId']);
  const connectionType = firstString(payload, [
    'connection_type', 'connectionType', 'transport', 'protocol',
  ]);
  let mediaControl: SipSignal['mediaControl'] = null;
  const typeText = String(connectionType?.value || '').toLowerCase();
  const failover = payload?.failover === true || payload?.is_failover === true ||
    String(payload?.failover || '').toLowerCase() === 'true';
  if (failover || /voice[_ ]?api|call[_ ]?control|programmable/.test(typeText)) {
    mediaControl = 'call_control';
    evidence.push(failover ? 'failover' : connectionType!.field);
  } else if (/sip|trunk/.test(typeText)) {
    mediaControl = 'sip_pc';
    evidence.push(connectionType!.field);
  }
  for (const { name, value } of headerPairs(payload)) {
    const lower = name.toLowerCase();
    if (lower === 'to' && /sips?:/i.test(value) && !sipDestination) {
      const uri = /sips?:[^\s;>]+/i.exec(value)?.[0];
      if (uri) {
        try {
          sipDestination = validateSipDestination(uri);
          if (sipDestination) evidence.push('header:To');
        } catch { /* ignore */ }
      }
    } else if (/sip|trunk|connection|destination/.test(lower) &&
               !/auth|password|credential/.test(lower)) {
      evidence.push(`header:${name}`);
      if (!sipDestination && /sips?:|@/.test(value)) {
        try {
          sipDestination = validateSipDestination(value);
        } catch { /* ignore */ }
      }
    }
  }
  const toValue = typeof payload?.to === 'string' ? payload.to : payload?.to?.phone_number;
  if (toValue && /^sips?:/i.test(String(toValue).trim())) {
    evidence.push('to:sip-uri');
    if (!sipDestination) {
      try {
        sipDestination = validateSipDestination(String(toValue).trim());
      } catch { /* ignore */ }
    }
  }
  const viaSipTrunk = Boolean(
    sipDestination || trunkField || mediaControl === 'sip_pc' ||
    evidence.some((e) => e.startsWith('header:'))
  );
  if (viaSipTrunk && mediaControl === null) mediaControl = 'sip_pc';
  return {
    viaSipTrunk,
    sipDestination,
    sipTrunkId: trunkField?.value ?? null,
    sipTrunkName: trunkNameField?.value ?? null,
    connectionId: connectionField?.value ?? null,
    mediaControl,
    evidence,
  };
}

export type SipHangupKind =
  | 'no_answer' | 'busy' | 'unreachable' | 'timeout' | 'rejected'
  | 'normal' | 'other';

export interface SipHangupClassification {
  kind: SipHangupKind;
  /** No-answer-like: caller never reached Sophia/a human. */
  isNoAnswerLike: boolean;
  sipResponseCode: number | null;
  disposition: 'no_answer' | 'busy' | 'failed' | null;
}

/**
 * Classify a call.hangup cause + SIP response code, read defensively
 * (480 temporarily unavailable / 408 timeout / 486 busy / 503 service
 * unavailable are the classic SIP no-answer family). Unknown causes
 * stay 'other' — never guessed into a missed call.
 */
export function classifySipHangup(params: {
  hangupCause?: string | null;
  sipResponseCode?: number | string | null;
}): SipHangupClassification {
  const cause = String(params.hangupCause || '').trim().toLowerCase();
  let code: number | null = null;
  const rawCode = Number(params.sipResponseCode);
  if (Number.isFinite(rawCode) && rawCode >= 100 && rawCode <= 699) {
    code = Math.round(rawCode);
  }
  if (!code) {
    const embedded = /\b(408|480|486|487|503|603)\b/.exec(cause);
    if (embedded) code = Number(embedded[1]);
  }
  const byCode: Record<number, SipHangupKind> = {
    408: 'timeout', 480: 'no_answer', 486: 'busy',
    487: 'rejected', 503: 'unreachable', 603: 'rejected',
  };
  let kind: SipHangupKind = code ? (byCode[code] ?? 'other') : 'other';
  if (kind === 'other') {
    if (/no[_ ]?answer|temporarily_unavailable|unavailable/.test(cause) &&
        !/service_unavailable/.test(cause)) kind = 'no_answer';
    else if (/user_busy|busy/.test(cause)) kind = 'busy';
    else if (/timeout|timed_out|no_response/.test(cause)) kind = 'timeout';
    else if (/unreachable|network_out_of_order|service_unavailable|destination_out_of_order|no_route/.test(cause)) kind = 'unreachable';
    else if (/call_rejected|rejected|declined|originator_cancel|cancel/.test(cause)) kind = 'rejected';
    else if (/normal_clearing|normal|completed|hangup/.test(cause)) kind = 'normal';
  }
  const isNoAnswerLike = ['no_answer', 'busy', 'unreachable', 'timeout'].includes(kind);
  return {
    kind,
    isNoAnswerLike,
    sipResponseCode: code,
    disposition: !isNoAnswerLike
      ? null
      : kind === 'busy' ? 'busy' : kind === 'unreachable' ? 'failed' : 'no_answer',
  };
}

/** Read a SIP response code from a webhook payload, defensively. */
export function extractSipResponseCode(payload: any): number | null {
  const fields = [
    'sip_response_code', 'sipResponseCode', 'sip_code', 'sipCode',
    'response_code', 'hangup_sip_code', 'cause_code',
  ];
  for (const field of fields) {
    const value = Number(payload?.[field]);
    if (Number.isFinite(value) && value >= 100 && value <= 699) return Math.round(value);
  }
  for (const { name, value } of headerPairs(payload)) {
    if (/sip.*(code|response)|response.*code/i.test(name)) {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 100 && parsed <= 699) return Math.round(parsed);
    }
  }
  return null;
}
