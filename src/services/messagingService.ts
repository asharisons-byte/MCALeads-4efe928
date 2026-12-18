import {
  Lead,
  SMSMessage,
  SMSEligibilityStatus,
  SMSStatus,
  SMSType,
  ReplyIntent,
  SophiaReplyAnalysis,
  PersonalizationLevel,
  ActivityEvent,
  LeadSMSUnreadInfo,
} from '../types';
import { getAgencyConfig } from './agencyConfig.js';
import { addActivity, getActivities, updateLead, getLeads, markLeadContacted } from './leadService.js';
import { getCommunications, saveCommunication } from './communicationService.js';
import { normalizeSmsMediaList } from '../utils/smsMedia.js';
import { auth } from '../lib/firebase.js';

const OPTOUT_STORAGE_KEY = 'mca_sms_optout_registry_v1';

// In-memory SMS store — replaces localStorage (no 5MB limit)
let inMemorySmsMessages: SMSMessage[] = [];
let inMemorySmsLoaded = false;

// Clean up old oversized localStorage entry if present
try { localStorage.removeItem('mca_sms_messages_v1'); } catch {}
try { localStorage.removeItem('mca_sms_messages_v2'); } catch {}

export async function getAuthToken(): Promise<string | null> {
  try {
    return auth?.currentUser ? await auth.currentUser.getIdToken() : null;
  } catch {
    return null;
  }
}

async function parseJsonResponseSafe<T = any>(
  res: Response,
  endpointLabel: string
): Promise<{ data: T | null; isHtml: boolean; rawText: string }> {
  const rawText = await res.text().catch(() => '');
  const trimmed = rawText.trim();
  const isHtml =
    trimmed.startsWith('<') ||
    trimmed.toLowerCase().startsWith('<!doctype') ||
    (res.headers.get('content-type') || '').toLowerCase().includes('text/html');

  if (!trimmed || isHtml) {
    return { data: null, isHtml, rawText };
  }

  try {
    return { data: JSON.parse(trimmed) as T, isHtml: false, rawText };
  } catch {
    throw new Error(`${endpointLabel} returned invalid JSON (HTTP ${res.status}).`);
  }
}

export interface PhoneValidationResult {
  valid: boolean;
  e164: string;
  display: string;
  original: string;
  reason?: string;
}

export interface EligibilityResult {
  status: SMSEligibilityStatus;
  reason: string;
  canSend: boolean;
}

export interface OptOutRecord {
  id: string;
  lead_id: string;
  phone: string;
  phone_e164: string;
  timestamp: string;
  original_message: string;
  channel: 'SMS';
  reason: string;
}

export interface SendSMSOptions {
  lead: Lead;
  content: string;
  smsType?: SMSType;
  personalizationLevel?: PersonalizationLevel;
  recipientPhone?: string;
  batchId?: string;
  fromNumber?: string;
  idempotencyKey?: string;
  allowResend?: boolean;
}

export function isSmsFailureStatus(status?: string | null): boolean {
  const s = String(status || '').trim().toUpperCase();
  return (
    s === 'FAILED' ||
    s === 'TIMEOUT' ||
    s === 'ERROR' ||
    s === 'UNDELIVERED' ||
    s === 'DELIVERY_FAILED' ||
    s === 'SENDING_FAILED' ||
    s === 'REJECTED' ||
    s === 'CANCELLED' ||
    s === 'BLOCKED'
  );
}

export function generateSmsIdempotencyKey(prefix = 'manual'): string {
  const cleanPrefix = String(prefix || 'manual').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'manual';
  const rand =
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${cleanPrefix}:${rand}`;
}

export interface ReceiveSMSOptions {
  leadId: string;
  content: string;
  fromNumber?: string;
  replyToId?: string;
}

/**
 * Validates and normalizes phone numbers into international E.164 format where possible.
 * Never invents a number. Preserves original phone.
 */
export function validateAndNormalizePhone(phone?: string): PhoneValidationResult {
  const original = phone ? phone.trim() : '';

  if (!original || original.toLowerCase() === 'not available' || original.toLowerCase() === 'none') {
    return {
      valid: false,
      e164: '',
      display: 'No phone number available for this lead.',
      original,
      reason: 'No phone number available for this lead.',
    };
  }

  // Remove whitespace, dashes, parentheses, dots
  const digitsOnly = original.replace(/\D/g, '');

  if (digitsOnly.length === 10) {
    // Standard US 10-digit number
    const area = digitsOnly.substring(0, 3);
    const prefix = digitsOnly.substring(3, 6);
    const line = digitsOnly.substring(6, 10);
    return {
      valid: true,
      e164: `+1${digitsOnly}`,
      display: `(${area}) ${prefix}-${line}`,
      original,
    };
  } else if (digitsOnly.length === 11 && digitsOnly.startsWith('1')) {
    // US 11-digit starting with 1
    const area = digitsOnly.substring(1, 4);
    const prefix = digitsOnly.substring(4, 7);
    const line = digitsOnly.substring(7, 11);
    return {
      valid: true,
      e164: `+${digitsOnly}`,
      display: `(${area}) ${prefix}-${line}`,
      original,
    };
  } else if (original.startsWith('+') && digitsOnly.length >= 8 && digitsOnly.length <= 15) {
    // Valid international E.164 format
    return {
      valid: true,
      e164: `+${digitsOnly}`,
      display: `+${digitsOnly}`,
      original,
    };
  } else if (digitsOnly.length >= 10 && digitsOnly.length <= 15) {
    // Potential international without leading +
    return {
      valid: true,
      e164: `+${digitsOnly}`,
      display: `+${digitsOnly}`,
      original,
    };
  }

  return {
    valid: false,
    e164: '',
    display: original,
    original,
    reason: 'Invalid phone number format. Must contain at least 10 digits.',
  };
}

export function normalizePhoneLast10(phone?: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

export function messageMatchesLead(
  msg: Partial<SMSMessage> & { leadDbId?: number | string },
  lead: Partial<Lead>
): boolean {
  if (!msg || !lead) return false;
  if (lead.lead_id && msg.lead_id && String(msg.lead_id) === String(lead.lead_id)) {
    return true;
  }
  if (lead.id !== undefined && msg.lead_id && String(msg.lead_id) === String(lead.id)) {
    return true;
  }
  if (lead.id !== undefined && msg.leadDbId !== undefined && String(msg.leadDbId) === String(lead.id)) {
    return true;
  }
  const leadLast10 = normalizePhoneLast10(lead.phone_e164 || lead.phone);
  if (leadLast10 && leadLast10.length >= 10) {
    const msgLast10 = normalizePhoneLast10(msg.phone_e164 || msg.phone_number || msg.raw_phone);
    if (msgLast10 && msgLast10 === leadLast10) {
      return true;
    }
  }
  return false;
}

/**
 * Opt-Out Suppression Registry
 */
export function getOptOutRegistry(): OptOutRecord[] {
  try {
    const raw = localStorage.getItem(OPTOUT_STORAGE_KEY);
    if (!raw) return [];
    return JSON.parse(raw);
  } catch (e) {
    console.error('Error reading opt-out registry', e);
    return [];
  }
}

export function isPhoneOptedOut(phoneOrE164: string): boolean {
  if (!phoneOrE164) return false;
  const digits = phoneOrE164.replace(/\D/g, '');
  const registry = getOptOutRegistry();
  return registry.some((r) => {
    const rDigits = r.phone_e164.replace(/\D/g, '');
    return rDigits === digits || (digits.length >= 10 && rDigits.endsWith(digits.slice(-10)));
  });
}

export function recordOptOut(
  leadId: string,
  phone: string,
  originalMessage: string,
  reason: string = 'Opted out via inbound SMS'
): OptOutRecord {
  const norm = validateAndNormalizePhone(phone);
  const record: OptOutRecord = {
    id: `opt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    lead_id: leadId,
    phone: norm.display,
    phone_e164: norm.e164 || phone,
    timestamp: new Date().toISOString(),
    original_message: originalMessage,
    channel: 'SMS',
    reason,
  };

  const current = getOptOutRegistry();
  const filtered = current.filter((r) => r.phone_e164 !== record.phone_e164 && r.lead_id !== leadId);
  filtered.unshift(record);

  try {
    localStorage.setItem(OPTOUT_STORAGE_KEY, JSON.stringify(filtered));
  } catch (e) {
    console.error('Failed to save opt-out record', e);
  }

  return record;
}

/**
 * Evaluates communication eligibility before sending
 */
export function checkSMSEligibility(lead: Lead, phoneValidation?: PhoneValidationResult): EligibilityResult {
  const phone = phoneValidation || validateAndNormalizePhone(lead.phone);

  if (!phone.valid || !phone.e164) {
    return {
      status: 'BLOCKED',
      reason: phone.reason || 'No phone number available for this lead.',
      canSend: false,
    };
  }

  if (lead.sms_opt_out || (lead as any).do_not_contact || isPhoneOptedOut(phone.e164)) {
    return {
      status: 'OPTED_OUT',
      reason: lead.sms_opt_out_reason || 'This contact has previously opted out of SMS communication.',
      canSend: false,
    };
  }

  if (lead.sms_eligibility === 'SUPPRESSED') {
    return {
      status: 'SUPPRESSED',
      reason: 'This lead has been administratively suppressed from SMS outreach.',
      canSend: false,
    };
  }

  if (lead.sms_eligibility === 'BLOCKED') {
    return {
      status: 'BLOCKED',
      reason: 'Direct SMS delivery is currently blocked for this contact.',
      canSend: false,
    };
  }

  if ((lead as any).consent_status === 'REVOKED') {
    return {
      status: 'OPTED_OUT',
      reason: 'SMS consent for this contact has been revoked.',
      canSend: false,
    };
  }

  // Honest default: the client cannot verify consent/exemption. Compose
  // stays usable (canSend = may attempt), but eligibility is UNKNOWN —
  // the server consent gate decides and may block the send.
  return {
    status: 'UNKNOWN',
    reason:
      'Consent not verified. The server will check consent or a valid exemption before sending; the send may be blocked.',
    canSend: true,
  };
}

import { checkInboundSmsAction } from '../utils/smsOptOut.js';

/**
 * Opt-out keyword detection using shared checkInboundSmsAction utility
 */
export function detectOptOutKeyword(content: string): { isOptOut: boolean; keyword?: string } {
  const action = checkInboundSmsAction(content);
  return { isOptOut: action.isOptOut, keyword: action.keyword };
}

/**
 * Calculate GSM-7 SMS character and segment count
 */
export function calculateSmsSegments(text: string): { characterCount: number; segmentsCount: number } {
  const characterCount = text.length;
  const segmentsCount = characterCount <= 160 ? 1 : Math.ceil(characterCount / 153);
  return { characterCount, segmentsCount };
}

/**
 * Detect appropriate SMS type based on CRM history & pipeline stage
 */
export async function detectSMSType(lead: Lead, activities?: ActivityEvent[], messages?: SMSMessage[]): Promise<SMSType> {
  const stage = lead.pipeline_stage || 'New Lead';

  if (stage === 'Audit Sent') return 'Audit Follow-Up';
  if (stage === 'Proposal Sent') return 'Proposal Follow-Up';
  if (stage === 'Archived') return 'Re-Engagement';

  const leadMessages = messages || await getSMSMessages(lead.lead_id);
  if (leadMessages.length > 0) {
    const hasOutbound = leadMessages.some((m) => m.direction === 'OUTBOUND');
    const hasInbound = leadMessages.some((m) => m.direction === 'INBOUND');
    if (hasInbound) return 'Information Follow-Up';
    if (hasOutbound) return 'Follow-Up';
  }

  if (activities && activities.length > 0) {
    const hasContact = activities.some(
      (a) => a.lead_id === lead.lead_id && (a.channel === 'SMS' || a.channel === 'EMAIL' || a.channel === 'CALL')
    );
    if (hasContact || stage === 'Contacted') return 'Follow-Up';
  }

  if ((lead.notes && lead.notes.length > 0) || stage === 'Contacted') {
    return 'Follow-Up';
  }

  // New leads with no GMB → Loom Video Offer is best first contact
  const noGmb = !lead.gmb_status || lead.gmb_status === 'No GMB' || lead.gmb_status === 'Missing';
  const isNewReg = String(lead.original_data?.status || '').includes('New Registration');
  if (noGmb || isNewReg) return 'Loom Video Offer';

  return 'Initial Outreach';
}

/**
 * Detect highest safe personalization level without inventing data
 */
export function detectSMSPersonalizationLevel(lead: Lead): PersonalizationLevel {
  const hasGmb = Boolean(lead.gmb_status);
  const hasReviews = typeof lead.gmb_review_count === 'number' && lead.gmb_review_count > 0;
  const hasGaps = Array.isArray(lead.gaps) && lead.gaps.length > 0;
  const hasAudit = Boolean(lead.recommended_service || lead.opportunity_angle);

  if ((hasGmb || hasReviews) && hasGaps && hasAudit) {
    return 'High';
  }
  if (lead.business_name && (lead.city || lead.niche)) {
    return 'Medium';
  }
  return 'Low';
}

/**
 * Storage for SMS Messages & Shared 60s Visibility-Aware Poller
 */
let lastSmsSync = 0;
let lastSmsSyncIso: string | null = null;
let smsSyncSeq = 0;
let inFlightSmsSyncPromise: Promise<void> | null = null;
const optimisticReadMsgIds = new Map<number, number>();
const optimisticReadLeadKeys = new Map<string, number>();
let optimisticReadAllUntil = 0;

export const SHARED_SMS_POLL_INTERVAL_MS = 15_000;
const CLIENT_MIN_SEND_INTERVAL_MS = 1000;

export interface SharedSmsPollSnapshot {
  unreadByLead: Record<string, LeadSMSUnreadInfo>;
  totalUnread: number;
  unreadMessages?: SMSMessage[];
  messagesSynced: boolean;
  polledAt: number;
}

interface SharedPollSubscriber {
  listener: (snapshot: SharedSmsPollSnapshot) => void;
  syncMessages: boolean;
}

const sharedPollSubscribers = new Set<SharedPollSubscriber>();
let sharedPollTimer: ReturnType<typeof setInterval> | null = null;
let sharedVisibilityHandler: (() => void) | null = null;
let sharedPollInFlight: Promise<SharedSmsPollSnapshot | null> | null = null;
let lastSharedPollAt = 0;
let lastSharedUnreadSig: string | null = null;
let lastSharedSnapshot: SharedSmsPollSnapshot | null = null;

function buildUnreadSig(unreadByLead: Record<string, LeadSMSUnreadInfo>): string {
  return Object.keys(unreadByLead || {})
    .sort()
    .map((k) => `${k}:${unreadByLead[k]?.unreadCount ?? 0}:${unreadByLead[k]?.latestMessageId ?? ''}`)
    .join('|');
}

export async function runSharedSmsPoll(options?: {
  force?: boolean;
  syncMessages?: boolean;
}): Promise<SharedSmsPollSnapshot | null> {
  const force = Boolean(options?.force);
  if (!force && typeof document !== 'undefined' && document.hidden) {
    return lastSharedSnapshot;
  }
  if (sharedPollInFlight) {
    return await sharedPollInFlight;
  }
  const now = Date.now();
  if (!force && lastSharedSnapshot && now - lastSharedPollAt < 5000) {
    return lastSharedSnapshot;
  }

  const wantsMessages =
    Boolean(options?.syncMessages) ||
    Array.from(sharedPollSubscribers).some((s) => s.syncMessages);

  sharedPollInFlight = (async () => {
    try {
      const token = await getAuthToken();
      if (!token) return null;

      const summary = await fetchUnreadSMSSummary(false);
      const safeUnread = summary.unreadByLead || {};
      const nextSig = buildUnreadSig(safeUnread);
      const unreadChanged = lastSharedUnreadSig !== null && lastSharedUnreadSig !== nextSig;
      lastSharedUnreadSig = nextSig;

      let messagesSynced = false;
      if (wantsMessages || unreadChanged) {
        await syncSMSMessagesFromServer(true);
        messagesSynced = true;
      }

      const snapshot: SharedSmsPollSnapshot = {
        unreadByLead: safeUnread,
        totalUnread: Number(summary.totalUnread || 0),
        messagesSynced,
        polledAt: Date.now(),
      };
      lastSharedPollAt = snapshot.polledAt;
      lastSharedSnapshot = snapshot;

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('mca-unread-sms-sync', {
            detail: {
              unreadByLead: safeUnread,
              totalUnread: snapshot.totalUnread,
            },
          })
        );
      }

      for (const sub of Array.from(sharedPollSubscribers)) {
        try {
          sub.listener(snapshot);
        } catch {}
      }

      return snapshot;
    } catch (e) {
      console.warn('Shared SMS poll skipped', e);
      return lastSharedSnapshot;
    } finally {
      sharedPollInFlight = null;
    }
  })();

  return await sharedPollInFlight;
}

function startSharedSmsPoller(): void {
  if (typeof window === 'undefined' && typeof document === 'undefined') return;
  if (sharedPollTimer === null) {
    sharedPollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void runSharedSmsPoll({ force: false });
    }, SHARED_SMS_POLL_INTERVAL_MS);
  }
  if (!sharedVisibilityHandler && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    sharedVisibilityHandler = () => {
      if (!document.hidden) {
        void runSharedSmsPoll({ force: true });
      }
    };
    document.addEventListener('visibilitychange', sharedVisibilityHandler);
  }
}

function stopSharedSmsPollerIfIdle(): void {
  if (sharedPollSubscribers.size > 0) return;
  if (sharedPollTimer !== null) {
    clearInterval(sharedPollTimer);
    sharedPollTimer = null;
  }
  if (sharedVisibilityHandler && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', sharedVisibilityHandler);
    sharedVisibilityHandler = null;
  }
}

export function subscribeSharedSmsPoller(
  listener: (snapshot: SharedSmsPollSnapshot) => void,
  options?: { syncMessages?: boolean; immediate?: boolean }
): () => void {
  const entry: SharedPollSubscriber = {
    listener,
    syncMessages: Boolean(options?.syncMessages),
  };
  sharedPollSubscribers.add(entry);
  startSharedSmsPoller();

  if (options?.immediate !== false) {
    if (lastSharedSnapshot) {
      try {
        listener(lastSharedSnapshot);
      } catch {}
    }
    if (typeof document === 'undefined' || !document.hidden) {
      void runSharedSmsPoll({ force: Boolean(options?.syncMessages), syncMessages: options?.syncMessages });
    }
  }

  return () => {
    sharedPollSubscribers.delete(entry);
    stopSharedSmsPollerIfIdle();
  };
}

export function resetSharedSmsPollerForTest(): void {
  sharedPollSubscribers.clear();
  if (sharedPollTimer !== null) {
    clearInterval(sharedPollTimer);
    sharedPollTimer = null;
  }
  if (sharedVisibilityHandler && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', sharedVisibilityHandler);
  }
  sharedVisibilityHandler = null;
  sharedPollInFlight = null;
  lastSharedPollAt = 0;
  lastSharedUnreadSig = null;
  lastSharedSnapshot = null;
  lastSmsSync = 0;
  lastSmsSyncIso = null;
}

// Client-side per-sending-number throttle & Retry-After backoff
const clientSenderQueue = new Map<string, Promise<void>>();
const clientSenderNextAllowedAt = new Map<string, number>();

export function parseRetryAfterMsClient(headerVal: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!headerVal) return undefined;
  const raw = String(headerVal).trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

export function clearClientSmsThrottleForTest(): void {
  clientSenderQueue.clear();
  clientSenderNextAllowedAt.clear();
}

async function acquireClientSenderSlot(fromNumber?: string): Promise<void> {
  const key = normalizePhoneLast10(fromNumber) || String(fromNumber || '__default__').trim() || '__default__';
  const prev = clientSenderQueue.get(key) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  clientSenderQueue.set(key, gate);
  try {
    await prev;
    const now = Date.now();
    const nextAt = clientSenderNextAllowedAt.get(key) || 0;
    const waitMs = Math.max(0, nextAt - now);
    if (waitMs > 0) {
      await new Promise((res) => setTimeout(res, waitMs));
    }
    clientSenderNextAllowedAt.set(key, Date.now() + CLIENT_MIN_SEND_INTERVAL_MS);
  } finally {
    release();
  }
}

function recordClientSenderBackoff(fromNumber: string | undefined, status: number, retryAfterMs?: number): void {
  if (status !== 429 && status < 500) return;
  const key = normalizePhoneLast10(fromNumber) || String(fromNumber || '__default__').trim() || '__default__';
  const delayMs =
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
      ? Math.max(retryAfterMs, CLIENT_MIN_SEND_INTERVAL_MS)
      : CLIENT_MIN_SEND_INTERVAL_MS;
  const target = Date.now() + delayMs;
  const current = clientSenderNextAllowedAt.get(key) || 0;
  if (target > current) {
    clientSenderNextAllowedAt.set(key, target);
  }
}

function pruneOptimisticReads(nowMs: number) {
  for (const [id, exp] of optimisticReadMsgIds.entries()) {
    if (exp <= nowMs) optimisticReadMsgIds.delete(id);
  }
  for (const [key, exp] of optimisticReadLeadKeys.entries()) {
    if (exp <= nowMs) optimisticReadLeadKeys.delete(key);
  }
}

function recordOptimisticRead(params: {
  leadIds?: Array<string | number | undefined | null>;
  phone?: string;
  messageIds?: number[];
  markAll?: boolean;
}) {
  const nowMs = Date.now();
  const expiresAt = nowMs + 15000;
  pruneOptimisticReads(nowMs);
  if (params.markAll) {
    optimisticReadAllUntil = expiresAt;
    return;
  }
  for (const lid of params.leadIds || []) {
    if (lid !== undefined && lid !== null && String(lid).trim() !== '') {
      optimisticReadLeadKeys.set(`lead:${String(lid).trim()}`, expiresAt);
    }
  }
  const p10 = normalizePhoneLast10(params.phone);
  if (p10.length >= 10) {
    optimisticReadLeadKeys.set(`phone:${p10}`, expiresAt);
  }
  for (const mid of params.messageIds || []) {
    if (typeof mid === 'number' && Number.isFinite(mid) && mid > 0) {
      optimisticReadMsgIds.set(mid, expiresAt);
    }
  }
}

function applyOptimisticReadOverride(msg: SMSMessage): SMSMessage {
  if (msg.direction !== 'INBOUND' || msg.is_read === true) return msg;
  const nowMs = Date.now();
  const isAllRead = optimisticReadAllUntil > nowMs;
  const isIdRead = typeof msg.db_id === 'number' && (optimisticReadMsgIds.get(msg.db_id) || 0) > nowMs;
  const isLeadRead =
    (msg.lead_id && (optimisticReadLeadKeys.get(`lead:${msg.lead_id}`) || 0) > nowMs) ||
    (msg.metadata?.leadDbId !== undefined &&
      (optimisticReadLeadKeys.get(`lead:${String(msg.metadata.leadDbId)}`) || 0) > nowMs);
  const p10 = normalizePhoneLast10(msg.phone_e164 || msg.phone_number || msg.raw_phone);
  const isPhoneRead = p10.length >= 10 && (optimisticReadLeadKeys.get(`phone:${p10}`) || 0) > nowMs;
  if (isAllRead || isIdRead || isLeadRead || isPhoneRead) {
    return {
      ...msg,
      is_read: true,
      read_at: msg.read_at || new Date(nowMs).toISOString(),
    };
  }
  return msg;
}

function parseValidTimestampMs(value: unknown): number | null {
  if (!value) return null;
  const ms = new Date(value as string | number | Date).getTime();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export interface SMSSortOptions {
  unreadSmsByLead?: Record<string, LeadSMSUnreadInfo>;
  prioritizeUnread?: boolean;
}

export function getLatestSMSMessageTimestampMs(msg: SMSMessage): number {
  const candidates = [
    parseValidTimestampMs(msg.received_at),
    parseValidTimestampMs(msg.sent_at),
    parseValidTimestampMs(msg.created_at),
  ].filter((v): v is number => v !== null);
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

export function isSMSMessageUnread(
  msg: SMSMessage,
  unreadSmsByLead?: Record<string, LeadSMSUnreadInfo>
): boolean {
  if (msg.direction !== 'INBOUND') return false;
  if (msg.is_read === false) return true;
  if (msg.is_read === true) return false;
  if (!unreadSmsByLead) return false;
  const leadUnread =
    unreadSmsByLead[msg.lead_id] ||
    (msg.metadata?.leadDbId !== undefined
      ? unreadSmsByLead[String(msg.metadata.leadDbId)]
      : undefined);
  return Boolean(leadUnread && leadUnread.unreadCount > 0);
}

export function compareSMSMessagesDesc(
  a: SMSMessage,
  b: SMSMessage,
  options: SMSSortOptions = {}
): number {
  const { unreadSmsByLead, prioritizeUnread = true } = options;
  if (prioritizeUnread) {
    const aUnread = isSMSMessageUnread(a, unreadSmsByLead) ? 1 : 0;
    const bUnread = isSMSMessageUnread(b, unreadSmsByLead) ? 1 : 0;
    if (aUnread !== bUnread) return bUnread - aUnread;
  }

  const tsDiff = getLatestSMSMessageTimestampMs(b) - getLatestSMSMessageTimestampMs(a);
  if (tsDiff !== 0) return tsDiff;

  const aInbound = a.direction === 'INBOUND' ? 1 : 0;
  const bInbound = b.direction === 'INBOUND' ? 1 : 0;
  if (aInbound !== bInbound) return bInbound - aInbound;

  return Number(b.db_id || 0) - Number(a.db_id || 0);
}

export function sortSMSMessages(
  messages: SMSMessage[],
  options: SMSSortOptions = {}
): SMSMessage[] {
  return [...messages].sort((a, b) => compareSMSMessagesDesc(a, b, options));
}

function computeNextSyncIso(serverRows: any[]): string {
  let maxMs = 0;
  for (const r of serverRows) {
    const createdMs = parseValidTimestampMs(r?.createdAt) ?? 0;
    const sentMs = parseValidTimestampMs(r?.sentAt) ?? 0;
    const rowMax = Math.max(createdMs, sentMs);
    if (rowMax > maxMs && rowMax <= Date.now() + 60_000) {
      maxMs = rowMax;
    }
  }
  const baseMs = maxMs > 0 ? Math.min(maxMs, Date.now()) : Date.now();
  return new Date(Math.max(0, baseMs - 2000)).toISOString();
}

function normalizeServerSmsStatus(rawStatus?: string, direction?: string, text?: string): SMSStatus {
  const s = String(rawStatus || '').trim().toUpperCase();
  const isInbound = String(direction || '').toUpperCase() === 'INBOUND';
  if (isInbound) {
    if (s === 'OPTED_OUT' || detectOptOutKeyword(String(text || '')).isOptOut) {
      return 'OPTED_OUT';
    }
    return 'RECEIVED';
  }
  if (s === 'TIMEOUT') return 'TIMEOUT';
  if (
    s === 'FAILED' ||
    s === 'ERROR' ||
    s === 'UNDELIVERED' ||
    s === 'DELIVERY_FAILED' ||
    s === 'SENDING_FAILED' ||
    s === 'REJECTED' ||
    s === 'CANCELLED'
  ) {
    return 'FAILED';
  }
  if (s === 'DELIVERED') return 'DELIVERED';
  if (s === 'QUEUED') return 'QUEUED';
  return 'SENT';
}

function mapServerSmsRecord(r: any): SMSMessage {
  const dirUpper = String(r.direction || '').toUpperCase() === 'INBOUND' ? 'INBOUND' : 'OUTBOUND';
  const createdMs = parseValidTimestampMs(r.createdAt);
  const sentMs = parseValidTimestampMs(r.sentAt);
  // Anchor on server createdAt for inbound (and prevent future-skewed sentAt from pinning old SMS on top).
  // Never synthesize Date.now() for rows with missing DB timestamps.
  let chosenMs: number;
  if (dirUpper === 'INBOUND') {
    if (createdMs !== null) {
      chosenMs = createdMs;
    } else if (sentMs !== null) {
      chosenMs = sentMs;
    } else {
      chosenMs = 0;
    }
  } else {
    if (sentMs !== null && createdMs !== null) {
      chosenMs = sentMs > createdMs + 60_000 ? createdMs : sentMs;
    } else if (sentMs !== null) {
      chosenMs = sentMs;
    } else if (createdMs !== null) {
      chosenMs = createdMs;
    } else {
      chosenMs = 0;
    }
  }
  const ts = new Date(chosenMs).toISOString();
  const deliveredMs = parseValidTimestampMs(r.deliveredAt);
  const deliveredIso = deliveredMs !== null ? new Date(deliveredMs).toISOString() : undefined;
  const rawPhone = String(r.phone || '');
  const norm = validateAndNormalizePhone(rawPhone);
  const text = String(r.message || r.content || '');
  const mediaUrls = normalizeSmsMediaList(r.mediaUrls ?? r.media_urls ?? r.media);
  const pid = r.externalMessageId || `srv_${dirUpper === 'INBOUND' ? 'in' : 'out'}_${r.id}`;
  const status = normalizeServerSmsStatus(r.status, dirUpper, text);
  const { characterCount, segmentsCount } = calculateSmsSegments(text);
  const last10 = normalizePhoneLast10(norm.valid ? norm.e164 : rawPhone);
  const rawLeadId =
    r.leadId !== undefined && r.leadId !== null && String(r.leadId).trim() !== ''
      ? String(r.leadId)
      : r.leadDbId !== undefined && r.leadDbId !== null
      ? String(r.leadDbId)
      : last10.length >= 10
      ? `unlinked:${last10}`
      : '';
  const isUnlinked = Boolean(
    r.isUnlinked ??
      ((r.leadDbId === null || r.leadDbId === undefined) &&
        (!rawLeadId || rawLeadId.startsWith('unlinked:')))
  );

  const errorCode =
    r.errorCode !== undefined && r.errorCode !== null && String(r.errorCode).trim() !== ''
      ? String(r.errorCode).trim()
      : r.error_code !== undefined && r.error_code !== null && String(r.error_code).trim() !== ''
      ? String(r.error_code).trim()
      : undefined;

  return {
    sms_id: `sms-${dirUpper === 'INBOUND' ? 'in' : 'out'}-${r.id ?? pid}`,
    db_id: typeof r.id === 'number' ? r.id : undefined,
    lead_id: rawLeadId,
    business_name: r.businessName || undefined,
    contact_name: r.contactName || undefined,
    phone_number: norm.valid ? norm.display : rawPhone,
    phone_e164: norm.valid ? norm.e164 : rawPhone,
    raw_phone: rawPhone,
    direction: dirUpper,
    content: text,
    ...(mediaUrls.length > 0 ? { media_urls: mediaUrls, message_type: 'MMS' as const } : { message_type: 'SMS' as const }),
    status,
    ...(errorCode ? { error_code: errorCode } : {}),
    provider_message_id: pid,
    segments_count: mediaUrls.length > 0 && !text.trim() ? 0 : segmentsCount,
    character_count: characterCount,
    sent_at: dirUpper === 'OUTBOUND' ? ts : undefined,
    delivered_at: deliveredIso,
    received_at: dirUpper === 'INBOUND' ? ts : undefined,
    created_at: ts,
    updated_at: deliveredIso || ts,
    opt_out_status: status === 'OPTED_OUT',
    is_read: typeof r.isRead === 'boolean' ? r.isRead : dirUpper === 'OUTBOUND',
    read_at: r.readAt ?? null,
    is_unlinked: isUnlinked,
    metadata: {
      provider: r.provider || (dirUpper === 'INBOUND' ? 'Telnyx Inbound Webhook' : 'Telnyx Messaging v2'),
      leadDbId: r.leadDbId,
      ...(errorCode ? { error_code: errorCode } : {}),
    },
  };
}

/**
 * Pull all SMS records (outbound, inbound, failed) stored in PostgreSQL into the local message store.
 * Throttled so frequent callers don't spam the API.
 */
async function syncSMSMessagesFromServer(force = false): Promise<void> {
  if (inFlightSmsSyncPromise) {
    return await inFlightSmsSyncPromise;
  }

  const now = Date.now();
  if (!force && now - lastSmsSync < 2000) return;

  const token = await getAuthToken();
  if (!token) return;

  lastSmsSync = now;
  const mySeq = ++smsSyncSeq;
  inFlightSmsSyncPromise = (async () => {
    try {
      const sinceParam = '';
      const syncLimit = 200;
      let res = await fetch(`/api/sms/messages?limit=${syncLimit}${sinceParam}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
    if (res.status === 404) {
      res = await fetch('/api/sms/inbound', {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
    }
    if (!res.ok) return;
    const parsed = await parseJsonResponseSafe<any>(res, 'SMS messages sync');
    if (parsed.isHtml || !parsed.data) return;

    // Discard stale response if a newer sync or local read mutation happened while in-flight
    if (mySeq !== smsSyncSeq) return;

    const serverRows: any[] = Array.isArray(parsed.data?.messages) ? parsed.data.messages : [];
    if (serverRows.length === 0) {
      if (!sinceParam) {
        const localOnly = inMemorySmsMessages.filter((m) => typeof m.db_id !== 'number');
        if (localOnly.length !== inMemorySmsMessages.length) {
          saveAllSMSMessages(localOnly);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('sms-messages-updated', { detail: { added: 0, updated: true } }));
          }
        }
      }
      lastSmsSyncIso = lastSmsSyncIso || new Date(Math.max(0, Date.now() - 2000)).toISOString();
      return;
    }

    const existing: SMSMessage[] = [...inMemorySmsMessages];
    const byPid = new Map<string, number>();
    const byDbId = new Map<number, number>();
    const byContentBucket = new Map<string, number>();
    const makeSyncBucket = (m: SMSMessage): string | null => {
      const trimmed = String(m.content || '').trim();
      if (!trimmed) return null;
      const ts = new Date(m.received_at || m.sent_at || m.created_at).getTime();
      if (!Number.isFinite(ts) || ts <= 0) return null;
      const phoneKey = normalizePhoneLast10(m.phone_e164 || m.phone_number || m.raw_phone) || String(m.lead_id || '');
      return `${m.direction}:${phoneKey}:${Math.floor(ts / 120000)}:${trimmed}`;
    };

    existing.forEach((m, idx) => {
      if (m.provider_message_id) byPid.set(m.provider_message_id, idx);
      if (typeof m.db_id === 'number') byDbId.set(m.db_id, idx);
      const bucket = makeSyncBucket(m);
      if (bucket && !byContentBucket.has(bucket)) byContentBucket.set(bucket, idx);
    });

    // On full sync (no since param), rebuild authoritatively from serverRows so timestamps, read states,
    // and removals are always exact, preserving only local-only unsynced records (no db_id).
    if (!sinceParam) {
      const authoritative: SMSMessage[] = [];
      const seenDbIds = new Set<number>();
      const seenPids = new Set<string>();
      const seenBuckets = new Set<string>();
      let addedCount = 0;
      let changed = false;

      for (const r of serverRows) {
        const mapped = applyOptimisticReadOverride(mapServerSmsRecord(r));
        if (typeof mapped.db_id === 'number') {
          if (seenDbIds.has(mapped.db_id)) continue;
          seenDbIds.add(mapped.db_id);
        }
        if (mapped.provider_message_id) {
          seenPids.add(mapped.provider_message_id);
        }
        const bucket = makeSyncBucket(mapped);
        if (bucket) seenBuckets.add(bucket);

        const existingIdx =
          (typeof mapped.db_id === 'number' ? byDbId.get(mapped.db_id) : undefined) ??
          (mapped.provider_message_id ? byPid.get(mapped.provider_message_id) : undefined) ??
          (bucket ? byContentBucket.get(bucket) : undefined);

        if (existingIdx !== undefined) {
          const cur = existing[existingIdx];
          const mergedRow: SMSMessage = {
            ...mapped,
            reply_analysis: cur.reply_analysis || mapped.reply_analysis,
            sms_type: cur.sms_type || mapped.sms_type,
            business_name: mapped.business_name || cur.business_name,
            contact_name: mapped.contact_name || cur.contact_name,
          };
          const mediaChanged =
            JSON.stringify(cur.media_urls || []) !== JSON.stringify(mergedRow.media_urls || []);
          if (
            cur.is_read !== mergedRow.is_read ||
            cur.read_at !== mergedRow.read_at ||
            cur.status !== mergedRow.status ||
            cur.error_code !== mergedRow.error_code ||
            cur.created_at !== mergedRow.created_at ||
            cur.db_id !== mergedRow.db_id ||
            cur.lead_id !== mergedRow.lead_id ||
            mediaChanged
          ) {
            changed = true;
          }
          authoritative.push(mergedRow);
        } else {
          addedCount += 1;
          changed = true;
          authoritative.push(mapped);
        }
      }

      // Preserve only client-only unsynced messages (e.g., locally recorded failed attempts with no db_id)
      const unsyncedLocal = existing.filter((e) => {
        if (typeof e.db_id === 'number') return false;
        if (e.provider_message_id && seenPids.has(e.provider_message_id)) return false;
        const b = makeSyncBucket(e);
        if (b && seenBuckets.has(b)) return false;
        return true;
      });

      const nextAll = sortSMSMessages([...authoritative, ...unsyncedLocal]);

      if (nextAll.length !== existing.length) changed = true;
      saveAllSMSMessages(nextAll);
      lastSmsSyncIso = computeNextSyncIso(serverRows);
      if (changed && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('sms-messages-updated', {
            detail: { added: addedCount, updated: changed },
          })
        );
      }
      return;
    }

    const fresh: SMSMessage[] = [];
    let mutatedExisting = false;

    for (const r of serverRows) {
      const mapped = applyOptimisticReadOverride(mapServerSmsRecord(r));
      const pid = mapped.provider_message_id;
      const bucket = makeSyncBucket(mapped);
      const existingIdx =
        (typeof mapped.db_id === 'number' ? byDbId.get(mapped.db_id) : undefined) ??
        (pid ? byPid.get(pid) : undefined) ??
        (bucket ? byContentBucket.get(bucket) : undefined);

      if (existingIdx !== undefined) {
        const cur = existing[existingIdx];
        const nextStatus = mapped.status;
        const nextDeliveredAt = mapped.delivered_at || cur.delivered_at;
        const nextIsRead = typeof mapped.is_read === 'boolean' ? mapped.is_read : cur.is_read;
        const nextReadAt = mapped.read_at ?? cur.read_at ?? null;
        const nextLeadId = mapped.lead_id || cur.lead_id;
        const nextPid = mapped.provider_message_id || cur.provider_message_id;
        const nextMedia = mapped.media_urls && mapped.media_urls.length > 0 ? mapped.media_urls : cur.media_urls;
        const mediaChanged = JSON.stringify(cur.media_urls || []) !== JSON.stringify(nextMedia || []);
        if (
          cur.db_id !== mapped.db_id ||
          cur.status !== nextStatus ||
          cur.error_code !== mapped.error_code ||
          cur.delivered_at !== nextDeliveredAt ||
          cur.is_read !== nextIsRead ||
          cur.read_at !== nextReadAt ||
          cur.lead_id !== nextLeadId ||
          cur.provider_message_id !== nextPid ||
          cur.created_at !== mapped.created_at ||
          mediaChanged
        ) {
          existing[existingIdx] = {
            ...cur,
            db_id: mapped.db_id ?? cur.db_id,
            provider_message_id: nextPid,
            lead_id: nextLeadId,
            business_name: mapped.business_name || cur.business_name,
            contact_name: mapped.contact_name || cur.contact_name,
            ...(nextMedia && nextMedia.length > 0 ? { media_urls: nextMedia, message_type: 'MMS' as const } : {}),
            status: nextStatus,
            ...(mapped.error_code ? { error_code: mapped.error_code } : {}),
            delivered_at: nextDeliveredAt,
            sent_at: mapped.sent_at ?? cur.sent_at,
            received_at: mapped.received_at ?? cur.received_at,
            created_at: mapped.created_at,
            is_read: nextIsRead,
            read_at: nextReadAt,
            metadata: { ...(cur.metadata || {}), ...(mapped.metadata || {}) },
          };
          mutatedExisting = true;
        }
        continue;
      }

      fresh.push(mapped);
    }

    if (fresh.length > 0 || mutatedExisting) {
      const merged = sortSMSMessages([...fresh, ...existing]);
      saveAllSMSMessages(merged);
      lastSmsSyncIso = computeNextSyncIso(serverRows);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('sms-messages-updated', {
            detail: { added: fresh.length, updated: mutatedExisting },
          })
        );
      }
    } else {
      lastSmsSyncIso = computeNextSyncIso(serverRows);
    }
    } catch (e) {
      console.warn('Server SMS sync skipped', e);
    }
  })();

  try {
    await inFlightSmsSyncPromise;
  } finally {
    inFlightSmsSyncPromise = null;
  }
}



export interface NoReplySmsArchiveSettings {
  enabled: boolean;
  afterDays: number;
  lastAutoRunAt: string | null;
  lastAutoArchivedCount: number;
}

export interface NoReplySmsArchiveCandidate {
  id: number;
  leadId: string;
  businessName: string;
  phone: string;
  leadStatus: string;
  firstOutboundAt: string;
  daysSinceFirstOutbound: number;
}

export interface NoReplySmsArchiveSummary {
  settings: NoReplySmsArchiveSettings;
  allNoReplyCount: number;
  autoEligibleCount: number;
  allCandidates: NoReplySmsArchiveCandidate[];
  autoEligibleCandidates: NoReplySmsArchiveCandidate[];
}

export interface NoReplySmsArchiveRunResult {
  success: boolean;
  dryRun: boolean;
  minAgeDays: number;
  archivedCount: number;
  eligibleCount: number;
  archivedIds: string[];
  candidates: NoReplySmsArchiveCandidate[];
  ranAt: string;
  summary?: NoReplySmsArchiveSummary;
}

export async function fetchNoReplySmsArchiveSummary(): Promise<NoReplySmsArchiveSummary | null> {
  const token = await getAuthToken();
  if (!token) return null;

  const res = await fetch('/api/sms/no-reply-archive/preview', {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${token}` },
  });
  const parsed = await parseJsonResponseSafe<any>(res, 'No-reply SMS archive preview');
  if (!res.ok || parsed.isHtml || !parsed.data) {
    throw new Error(parsed.data?.error || `Failed to load no-reply archive summary (HTTP ${res.status}).`);
  }
  return {
    settings: parsed.data.settings,
    allNoReplyCount: Number(parsed.data.allNoReplyCount || 0),
    autoEligibleCount: Number(parsed.data.autoEligibleCount || 0),
    allCandidates: Array.isArray(parsed.data.allCandidates) ? parsed.data.allCandidates : [],
    autoEligibleCandidates: Array.isArray(parsed.data.autoEligibleCandidates)
      ? parsed.data.autoEligibleCandidates
      : [],
  };
}

export async function runNoReplySmsArchive(options: {
  minAgeDays: number;
  dryRun?: boolean;
  reason?: string;
}): Promise<NoReplySmsArchiveRunResult> {
  const token = await getAuthToken();
  if (!token) {
    throw new Error('Authentication required to archive no-reply SMS leads.');
  }

  const res = await fetch('/api/sms/no-reply-archive/run', {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      minAgeDays: options.minAgeDays,
      dryRun: Boolean(options.dryRun),
      ...(options.reason ? { reason: options.reason } : {}),
    }),
  });

  const parsed = await parseJsonResponseSafe<any>(res, 'No-reply SMS archive run');
  if (!res.ok || parsed.isHtml || !parsed.data) {
    throw new Error(parsed.data?.error || `Failed to archive no-reply SMS leads (HTTP ${res.status}).`);
  }
  return parsed.data as NoReplySmsArchiveRunResult;
}

export async function updateNoReplySmsArchiveSettings(options: {
  enabled?: boolean;
  afterDays?: number;
  applyNow?: boolean;
}): Promise<{
  settings: NoReplySmsArchiveSettings;
  autoArchivedCount: number;
  archivedIds: string[];
  summary?: NoReplySmsArchiveSummary;
}> {
  const token = await getAuthToken();
  if (!token) {
    throw new Error('Authentication required to update auto-archive settings.');
  }

  const res = await fetch('/api/sms/no-reply-archive/settings', {
    method: 'PUT',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(options),
  });

  const parsed = await parseJsonResponseSafe<any>(res, 'No-reply SMS auto-archive settings');
  if (!res.ok || parsed.isHtml || !parsed.data) {
    throw new Error(parsed.data?.error || `Failed to update auto-archive settings (HTTP ${res.status}).`);
  }
  return parsed.data;
}

export async function fetchUnreadSMSSummary(includeMessages = false): Promise<{
  unreadByLead: Record<string, LeadSMSUnreadInfo>;
  totalUnread: number;
  unreadMessages?: SMSMessage[];
}> {
  const token = await getAuthToken();
  if (!token) {
    return { unreadByLead: {}, totalUnread: 0, ...(includeMessages ? { unreadMessages: [] } : {}) };
  }

  try {
    const url = includeMessages ? '/api/sms/unread?includeMessages=true' : '/api/sms/unread';
    const res = await fetch(url, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      return { unreadByLead: {}, totalUnread: 0, ...(includeMessages ? { unreadMessages: [] } : {}) };
    }
    const parsed = await parseJsonResponseSafe<any>(res, 'SMS unread summary');
    if (parsed.isHtml || !parsed.data) {
      return { unreadByLead: {}, totalUnread: 0, ...(includeMessages ? { unreadMessages: [] } : {}) };
    }
    const data = parsed.data;
    const mappedMessages =
      includeMessages && Array.isArray(data?.unreadMessages)
        ? sortSMSMessages(
            data.unreadMessages.map((r: any) => applyOptimisticReadOverride(mapServerSmsRecord(r))),
            { prioritizeUnread: false }
          )
        : undefined;
    return {
      unreadByLead: (data?.unreadByLead && typeof data.unreadByLead === 'object' ? data.unreadByLead : {}) as Record<string, LeadSMSUnreadInfo>,
      totalUnread: Number(data?.totalUnread || 0),
      ...(mappedMessages !== undefined ? { unreadMessages: mappedMessages } : {}),
    };
  } catch (e) {
    console.warn('Failed to fetch unread SMS summary', e);
    return { unreadByLead: {}, totalUnread: 0, ...(includeMessages ? { unreadMessages: [] } : {}) };
  }
}

export async function fetchUnreadSMSMessages(): Promise<SMSMessage[]> {
  const res = await fetchUnreadSMSSummary(true);
  return (res.unreadMessages || []).filter(
    (m) => String(m.direction || '').toUpperCase() === 'INBOUND' && !m.read_at && !m.is_read
  );
}

export function getCachedSMSMessages(leadId?: string): SMSMessage[] {
  const messages: SMSMessage[] = sortSMSMessages(
    inMemorySmsMessages.map(applyOptimisticReadOverride)
  );
  if (leadId) {
    return messages.filter((m) => String(m.lead_id) === String(leadId));
  }
  return messages;
}

export async function markLeadSMSAsRead(
  leadId?: string | number,
  messageIds?: number[],
  phone?: string
): Promise<{ success: boolean; unreadCount?: number; markedCount?: number }> {
  const leadStr = leadId !== undefined && leadId !== null ? String(leadId).trim() : '';
  const phoneLast10 = normalizePhoneLast10(phone);

  // Optimistically mark matching messages read right away and invalidate stale in-flight syncs
  smsSyncSeq += 1;
  recordOptimisticRead({
    leadIds: leadStr ? [leadStr] : [],
    phone,
    messageIds,
  });

  try {
    const msgs: SMSMessage[] = [...inMemorySmsMessages];
    if (msgs.length > 0) {
      const nowIso = new Date().toISOString();
      let changed = false;
      const updated = msgs.map((m) => {
        if (m.direction !== 'INBOUND' || m.is_read === true) return m;
        const matchesLead =
          Boolean(leadStr) &&
          (String(m.lead_id) === leadStr ||
            (m.metadata?.leadDbId !== undefined && String(m.metadata.leadDbId) === leadStr));
        const matchesPhone =
          phoneLast10.length >= 10 &&
          normalizePhoneLast10(m.phone_e164 || m.phone_number || m.raw_phone) === phoneLast10;
        const matchesId =
          Array.isArray(messageIds) &&
          messageIds.length > 0 &&
          typeof m.db_id === 'number' &&
          messageIds.includes(m.db_id);

        if (matchesLead || matchesPhone || matchesId) {
          changed = true;
          return { ...m, is_read: true, read_at: m.read_at || nowIso };
        }
        return m;
      });
      if (changed) {
        saveAllSMSMessages(updated);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('sms-messages-updated', { detail: { added: 0, updated: true } }));
        }
      }
    }
  } catch {
    // ignore local cache update failure
  }

  const token = await getAuthToken();
  if (!token) {
    return { success: false };
  }

  try {
    const res = await fetch('/api/sms/read', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ...(leadStr ? { leadId: leadStr } : {}),
        ...(phone ? { phone } : {}),
        ...(Array.isArray(messageIds) && messageIds.length > 0 ? { messageIds } : {}),
      }),
    });

    if (!res.ok) {
      return { success: false };
    }

    const parsed = await parseJsonResponseSafe<any>(res, 'Mark SMS read');
    const data = parsed.data || {};

    recordOptimisticRead({
      leadIds: [leadStr, data?.leadId, data?.leadDbId],
      phone,
      messageIds,
    });

    // Ensure canonical server leadId/leadDbId matches are also marked read in memory
    try {
      const msgs: SMSMessage[] = [...inMemorySmsMessages];
      if (msgs.length > 0 && (data?.leadId || data?.leadDbId)) {
        const nowIso = new Date().toISOString();
        let changed = false;
        const updated = msgs.map((m) => {
          if (m.direction !== 'INBOUND' || m.is_read === true) return m;
          const matchesCanonical =
            (data?.leadId && String(m.lead_id) === String(data.leadId)) ||
            (data?.leadDbId !== undefined &&
              data?.leadDbId !== null &&
              (String(m.lead_id) === String(data.leadDbId) ||
                String(m.metadata?.leadDbId) === String(data.leadDbId)));
          if (matchesCanonical) {
            changed = true;
            return { ...m, is_read: true, read_at: m.read_at || nowIso };
          }
          return m;
        });
        if (changed) {
          saveAllSMSMessages(updated);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('sms-messages-updated', { detail: { added: 0, updated: true } }));
          }
        }
      }
    } catch {
      // ignore local cache update failure
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('sms-unread-changed', {
          detail: {
            leadId: String(data?.leadId || leadStr),
            leadDbId: data?.leadDbId,
            unreadCount: Number(data?.unreadCount ?? 0),
          },
        })
      );
    }

    return {
      success: true,
      unreadCount: Number(data?.unreadCount ?? 0),
      markedCount: Number(data?.markedCount ?? 0),
    };
  } catch (e) {
    console.warn('Failed to mark SMS messages as read', e);
    return { success: false };
  }
}

export async function markSingleSMSMessageAsRead(
  msg: SMSMessage
): Promise<{ success: boolean; unreadCount?: number }> {
  const targetDbId =
    typeof msg.db_id === 'number' && Number.isFinite(msg.db_id) && msg.db_id > 0
      ? msg.db_id
      : undefined;

  smsSyncSeq += 1;
  if (targetDbId) {
    recordOptimisticRead({ messageIds: [targetDbId] });
  }

  try {
    const nowIso = new Date().toISOString();
    let changed = false;
    const updated = inMemorySmsMessages.map((m) => {
      if (m.direction !== 'INBOUND' || m.is_read === true) return m;
      const isMatch = targetDbId
        ? m.db_id === targetDbId
        : Boolean(msg.sms_id && m.sms_id === msg.sms_id);
      if (isMatch) {
        changed = true;
        return { ...m, is_read: true, read_at: m.read_at || nowIso };
      }
      return m;
    });
    if (changed) {
      saveAllSMSMessages(updated);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('sms-messages-updated', { detail: { added: 0, updated: true } })
        );
      }
    }
  } catch {
    // ignore local cache update failure
  }

  if (!targetDbId) {
    return { success: true };
  }

  const token = await getAuthToken();
  if (!token) {
    return { success: false };
  }

  try {
    const res = await fetch(`/api/sms/messages/${targetDbId}/read`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) {
      return { success: false };
    }
    const parsed = await parseJsonResponseSafe<any>(res, 'Mark single SMS read');
    const data = parsed.data || {};
    recordOptimisticRead({ messageIds: [targetDbId] });

    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('sms-unread-changed', {
          detail: {
            leadId: String(data?.leadId || msg.lead_id || ''),
            leadDbId: data?.leadDbId,
            unreadCount: Number(data?.unreadCount ?? 0),
          },
        })
      );
    }

    return {
      success: true,
      unreadCount: Number(data?.unreadCount ?? 0),
    };
  } catch (e) {
    console.warn('Failed to mark single SMS message as read', e);
    return { success: false };
  }
}

export async function markAllSMSAsRead(): Promise<{ success: boolean; markedCount?: number }> {
  smsSyncSeq += 1;
  recordOptimisticRead({ markAll: true });

  try {
    const nowIso = new Date().toISOString();
    let changed = false;
    const updated = inMemorySmsMessages.map((m) => {
      if (m.direction === 'INBOUND' && m.is_read !== true) {
        changed = true;
        return { ...m, is_read: true, read_at: m.read_at || nowIso };
      }
      return m;
    });
    if (changed) {
      saveAllSMSMessages(updated);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('sms-messages-updated', { detail: { added: 0, updated: true } }));
      }
    }
  } catch {
    // ignore local update failure
  }

  const token = await getAuthToken();
  if (!token) {
    return { success: false };
  }

  try {
    const res = await fetch('/api/sms/read', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ markAll: true }),
    });
    if (!res.ok) return { success: false };
    const parsed = await parseJsonResponseSafe<any>(res, 'Mark all SMS read');
    const data = parsed.data || {};
    recordOptimisticRead({ markAll: true });

    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('sms-unread-changed', {
          detail: { markAll: true, unreadCount: 0 },
        })
      );
    }

    return { success: true, markedCount: Number(data?.markedCount ?? 0) };
  } catch (e) {
    console.warn('Failed to mark all SMS messages as read', e);
    return { success: false };
  }
}

export async function getSMSMessages(leadId?: string, forceSync = false): Promise<SMSMessage[]> {
  try {
    await syncSMSMessagesFromServer(forceSync);
  } catch (e) {
    console.warn('SMS sync failed, using cached data', e);
  }
  try {
    return getCachedSMSMessages(leadId);
  } catch (e) {
    console.error('Error reading SMS cache', e);
    return [];
  }
}

/**
 * Fetches complete chronological SMS history for a single lead from DB + local storage + communication logs,
 * matching reliably across lead_id, numeric id, and normalized 10-digit phone number.
 */
export async function getLeadSMSHistory(lead: Lead, forceSync = true): Promise<SMSMessage[]> {
  const byKey = new Map<string, SMSMessage>();
  const contentKeyToPrimaryKey = new Map<string, string>();

  const makeDedupKey = (m: SMSMessage): string => {
    if (typeof m.db_id === 'number') return `db:${m.db_id}`;
    if (m.provider_message_id) return `pid:${m.provider_message_id}`;
    const twoMinBucket = Math.floor(new Date(m.sent_at || m.received_at || m.created_at).getTime() / 120000);
    return `txt:${m.direction}:${twoMinBucket}:${String(m.content || '').trim()}`;
  };

  const makeContentBucketKey = (m: SMSMessage): string | null => {
    const trimmed = String(m.content || '').trim();
    if (!trimmed) return null;
    const ts = new Date(m.sent_at || m.received_at || m.created_at).getTime();
    if (!Number.isFinite(ts) || ts <= 0) return null;
    const twoMinBucket = Math.floor(ts / 120000);
    return `${m.direction}:${twoMinBucket}:${trimmed}`;
  };

  const addRecord = (m: SMSMessage) => {
    const primaryKey = makeDedupKey(m);
    const contentKey = makeContentBucketKey(m);
    const matchedKey = byKey.has(primaryKey)
      ? primaryKey
      : contentKey && contentKeyToPrimaryKey.has(contentKey)
      ? contentKeyToPrimaryKey.get(contentKey)!
      : primaryKey;

    const existing = byKey.get(matchedKey);
    if (!existing) {
      byKey.set(matchedKey, m);
      if (contentKey) contentKeyToPrimaryKey.set(contentKey, matchedKey);
      return;
    }
    const mergedMedia =
      m.media_urls && m.media_urls.length > 0 ? m.media_urls : existing.media_urls;
    const merged: SMSMessage = {
      ...existing,
      ...m,
      sms_id: existing.sms_id || m.sms_id,
      db_id: m.db_id ?? existing.db_id,
      provider_message_id: existing.provider_message_id && !m.provider_message_id
        ? existing.provider_message_id
        : m.db_id !== undefined
        ? m.provider_message_id || existing.provider_message_id
        : existing.provider_message_id || m.provider_message_id,
      ...(mergedMedia && mergedMedia.length > 0
        ? { media_urls: mergedMedia, message_type: 'MMS' as const }
        : {}),
      reply_analysis: existing.reply_analysis || m.reply_analysis,
      sms_type: existing.sms_type || m.sms_type,
      is_read: typeof m.is_read === 'boolean' ? m.is_read : existing.is_read,
    };
    byKey.set(matchedKey, merged);
    if (contentKey) contentKeyToPrimaryKey.set(contentKey, matchedKey);
  };

  // 1. Server/DB history (authoritative across lead_id, numeric id, and normalized phone)
  if (forceSync) {
    const token = await getAuthToken();
    if (token) {
      try {
        const phoneQuery = lead.phone_e164 || lead.phone ? `?phone=${encodeURIComponent(lead.phone_e164 || lead.phone || '')}` : '';
        const res = await fetch(`/api/sms/history/${encodeURIComponent(lead.lead_id)}${phoneQuery}`, {
          cache: 'no-store',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const parsed = await parseJsonResponseSafe<any>(res, 'Lead SMS history');
          const serverRows: any[] = !parsed.isHtml && Array.isArray(parsed.data?.messages) ? parsed.data.messages : [];
          for (const row of serverRows) {
            addRecord(mapServerSmsRecord(row));
          }
        }
      } catch (e) {
        console.warn('getLeadSMSHistory server fetch failed, using cached history', e);
      }
    }
  }

  // 2. Local SMS storage (matches by lead_id, id, OR normalized phone)
  try {
    const localMsgs: SMSMessage[] = [...inMemorySmsMessages];
    for (const m of localMsgs) {
      if (messageMatchesLead(m, lead)) {
        addRecord({
          ...m,
          lead_id: lead.lead_id,
          business_name: m.business_name || lead.business_name,
        });
      }
    }
  } catch {
    // ignore storage read issues
  }

  // 3. Legacy communication service SMS logs
  try {
    const comms = getCommunications();
    const leadPhoneNorm = validateAndNormalizePhone(lead.phone_e164 || lead.phone);
    for (const c of comms) {
      if (c.channel !== 'SMS') continue;
      const commPhone = String(c.metadata?.phone_e164 || c.metadata?.phone_number || '');
      const matches =
        String(c.lead_id) === String(lead.lead_id) ||
        (lead.id !== undefined && String(c.lead_id) === String(lead.id)) ||
        (commPhone &&
          normalizePhoneLast10(commPhone) !== '' &&
          normalizePhoneLast10(commPhone) === normalizePhoneLast10(leadPhoneNorm.e164 || lead.phone));
      if (!matches) continue;

      const ts = c.timestamp || new Date().toISOString();
      const { characterCount, segmentsCount } = calculateSmsSegments(c.content || '');
      const commStatusUpper = String(c.status || '').trim().toUpperCase();
      const isTimeout = commStatusUpper === 'TIMEOUT';
      const isFailed = !isTimeout && isSmsFailureStatus(commStatusUpper);
      const isOptOut = Boolean(c.metadata?.opt_out) || commStatusUpper === 'CANCELLED';

      addRecord({
        sms_id: c.metadata?.sms_id || c.communication_id || `comm-${ts}`,
        lead_id: lead.lead_id,
        business_name: lead.business_name,
        contact_name: lead.contact_name,
        phone_number: c.metadata?.phone_number || leadPhoneNorm.display || commPhone || '',
        phone_e164: c.metadata?.phone_e164 || leadPhoneNorm.e164 || commPhone || '',
        direction: c.direction === 'INBOUND' ? 'INBOUND' : 'OUTBOUND',
        content: c.content || '',
        status: isTimeout
          ? 'TIMEOUT'
          : isFailed
          ? 'FAILED'
          : isOptOut
          ? 'OPTED_OUT'
          : c.direction === 'INBOUND'
          ? 'RECEIVED'
          : commStatusUpper === 'DELIVERED'
          ? 'DELIVERED'
          : 'SENT',
        provider_message_id: c.metadata?.provider_message_id || c.provider_id,
        sms_type: c.metadata?.sms_type,
        segments_count: segmentsCount,
        character_count: characterCount,
        sent_at: c.direction === 'OUTBOUND' ? ts : undefined,
        received_at: c.direction === 'INBOUND' ? ts : undefined,
        created_at: ts,
        updated_at: ts,
        opt_out_status: isOptOut,
      });
    }
  } catch {
    // ignore comm read issues
  }

  return Array.from(byKey.values()).sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );
}

export async function saveSMSMessage(msg: SMSMessage): Promise<SMSMessage> {
  const all = await getSMSMessages();
  const idx = all.findIndex((m) => m.sms_id === msg.sms_id);
  const updatedMsg: SMSMessage = {
    ...msg,
    updated_at: new Date().toISOString(),
  };

  if (idx !== -1) {
    all[idx] = updatedMsg;
  } else {
    all.unshift(updatedMsg);
  }

  saveAllSMSMessages(all);
  return updatedMsg;
}

export async function deleteSMSMessage(smsId: string): Promise<void> {
  const all = await getSMSMessages();
  const filtered = all.filter((m) => m.sms_id !== smsId);
  saveAllSMSMessages(filtered);
}

function saveAllSMSMessages(messages: SMSMessage[]): void {
  inMemorySmsMessages = sortSMSMessages(messages);
  inMemorySmsLoaded = true;
}

/**
 * Uploads any browser-local SMS records (e.g. from older sessions where DB write failed or timed out)
 * directly to Neon /api/leads/:id/sms idempotently and reconciles New Lead -> Contacted.
 */
export async function backfillLocalSmsToServer(leads: Lead[]): Promise<{
  uploadedCount: number;
  correctedLeads: number;
}> {
  if (typeof window === 'undefined' || !leads || leads.length === 0) {
    return { uploadedCount: 0, correctedLeads: 0 };
  }
  const token = await getAuthToken();
  if (!token) return { uploadedCount: 0, correctedLeads: 0 };

  // Build active lead lookup indexes
  const byLeadId = new Map<string, Lead>();
  const byDbId = new Map<string, Lead>();
  const byPhoneLast10 = new Map<string, Lead>();
  for (const l of leads) {
    if (l.lead_id) byLeadId.set(String(l.lead_id), l);
    if (l.id !== undefined && l.id !== null) byDbId.set(String(l.id), l);
    const p10 = normalizePhoneLast10(l.phone_e164 || l.phone);
    if (p10.length >= 10) byPhoneLast10.set(p10, l);
  }

  interface RawLocalSmsCandidate {
    lead: Lead;
    phone: string;
    message: string;
    direction: 'Outbound' | 'Inbound';
    status: string;
    externalMessageId: string;
    sentAt: string;
    bucket: number;
    p10: string;
  }

  const rawCandidates: RawLocalSmsCandidate[] = [];
  const seenLocalKeys = new Set<string>();

  const collectCandidate = (
    leadRef: string | undefined,
    phoneRef: string | undefined,
    messageText: string,
    direction: 'Outbound' | 'Inbound',
    status: string,
    extId: string,
    tsIso: string
  ) => {
    const msg = String(messageText || '').trim();
    if (!msg) return;
    if (isSmsFailureStatus(status)) return;
    if (String(extId || '').startsWith('msg_telnyx')) return;
    const p10 = normalizePhoneLast10(phoneRef);
    const lead =
      (leadRef ? byLeadId.get(String(leadRef)) || byDbId.get(String(leadRef)) : undefined) ||
      (p10.length >= 10 ? byPhoneLast10.get(p10) : undefined);
    if (!lead) return;

    const tsMs = new Date(tsIso).getTime();
    const bucket = Number.isFinite(tsMs) && tsMs > 0 ? Math.floor(tsMs / 120000) : 0;
    const dirKey = direction.toLowerCase();
    const localKey = `${lead.lead_id}:${dirKey}:${bucket}:${msg}`;
    if (seenLocalKeys.has(localKey)) return;
    seenLocalKeys.add(localKey);

    rawCandidates.push({
      lead,
      phone: phoneRef || lead.phone_e164 || lead.phone || '',
      message: msg,
      direction,
      status,
      externalMessageId: extId || `local-backfill-${lead.lead_id}-${tsMs || Date.now()}`,
      sentAt: Number.isFinite(tsMs) && tsMs > 0 ? new Date(tsMs).toISOString() : new Date().toISOString(),
      bucket,
      p10,
    });
  };

  // Source 1: in-memory SMS store (skip records that already came from server with db_id)
  try {
    const msgs: SMSMessage[] = [...inMemorySmsMessages];
    for (const m of msgs) {
      if (typeof m.db_id === 'number') continue;
      if (isSmsFailureStatus(m.status)) continue;
      collectCandidate(
        m.lead_id,
        m.phone_e164 || m.phone_number || m.raw_phone,
        m.content,
        m.direction === 'INBOUND' ? 'Inbound' : 'Outbound',
        m.status || (m.direction === 'INBOUND' ? 'RECEIVED' : 'SENT'),
        m.provider_message_id || m.sms_id,
        m.sent_at || m.received_at || m.created_at
      );
    }
  } catch {
    // ignore storage parse failure
  }

  // Source 2: mca_communications_v1
  try {
    const comms = getCommunications();
    for (const c of comms) {
      if (c.channel !== 'SMS') continue;
      collectCandidate(
        c.lead_id,
        c.metadata?.phone_e164 || c.metadata?.phone_number,
        c.content,
        c.direction === 'INBOUND' ? 'Inbound' : 'Outbound',
        String(c.status || '').toUpperCase() === 'FAILED'
          ? 'FAILED'
          : c.direction === 'INBOUND'
          ? 'RECEIVED'
          : 'SENT',
        c.metadata?.provider_message_id || c.metadata?.sms_id || c.communication_id,
        c.timestamp
      );
    }
  } catch {
    // ignore comms read failure
  }

  // Source 3: mca_leads_activities (sms_sent)
  try {
    const acts = getActivities();
    for (const a of acts) {
      const t = a.activity_type || a.type;
      if (t !== 'sms_sent' && t !== 'sms_received') continue;
      const st = String((a.metadata as any)?.status || '').toUpperCase() || (t === 'sms_received' ? 'RECEIVED' : 'SENT');
      collectCandidate(
        a.lead_id,
        (a.metadata as any)?.phone_e164 || (a.metadata as any)?.phone_number,
        a.description,
        t === 'sms_received' ? 'Inbound' : 'Outbound',
        st,
        (a.metadata as any)?.provider_message_id || (a.metadata as any)?.sms_id || a.id,
        a.timestamp
      );
    }
  } catch {
    // ignore activity read failure
  }

  // Fast exit: avoid downloading 5,000 SMS rows when there are no local candidates to backfill
  if (rawCandidates.length === 0) {
    return { uploadedCount: 0, correctedLeads: 0 };
  }

  // Fetch existing server SMS only when local candidates exist
  const serverExtIds = new Set<string>();
  const serverBuckets = new Set<string>();
  try {
    const res = await fetch('/api/sms/messages?limit=200', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      const data = await res.json();
      const rows: any[] = Array.isArray(data?.messages) ? data.messages : [];
      for (const r of rows) {
        if (r.externalMessageId) serverExtIds.add(String(r.externalMessageId));
        const tsMs = new Date(r.sentAt || r.createdAt || 0).getTime();
        const dir = String(r.direction || 'outbound').toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
        const p10 = normalizePhoneLast10(r.phone);
        const leadKey = r.leadId ? String(r.leadId) : p10;
        const msgText = String(r.message || '').trim();
        if (leadKey && msgText && Number.isFinite(tsMs) && tsMs > 0) {
          serverBuckets.add(`${leadKey}:${dir}:${Math.floor(tsMs / 120000)}:${msgText}`);
          if (p10) serverBuckets.add(`${p10}:${dir}:${Math.floor(tsMs / 120000)}:${msgText}`);
        }
      }
    }
  } catch {
    return { uploadedCount: 0, correctedLeads: 0 };
  }

  const candidates = rawCandidates.filter((item) => {
    if (item.externalMessageId && serverExtIds.has(item.externalMessageId)) return false;
    const dirKey = item.direction.toLowerCase();
    const serverLeadBucket = `${item.lead.lead_id}:${dirKey}:${item.bucket}:${item.message}`;
    const serverPhoneBucket = item.p10 ? `${item.p10}:${dirKey}:${item.bucket}:${item.message}` : '';
    if (serverBuckets.has(serverLeadBucket) || (serverPhoneBucket && serverBuckets.has(serverPhoneBucket))) {
      return false;
    }
    return true;
  });

  let uploadedCount = 0;
  for (const item of candidates) {
    try {
      const resp = await fetch(`/api/leads/${encodeURIComponent(item.lead.lead_id)}/sms`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          phone: item.phone,
          message: item.message,
          direction: item.direction,
          status: item.status,
          provider: 'Telnyx Messaging v2 (Synced)',
          externalMessageId: item.externalMessageId,
          sentAt: item.sentAt,
        }),
      });
      if (resp.ok) {
        uploadedCount += 1;
      }
    } catch {
      // retry next cycle
    }
  }

  return { uploadedCount, correctedLeads: 0 };
}

/**
 * Sophia SMS Generation (Client side caller with server fallback)
 */
export async function generateSophiaSMS(
  lead: Lead,
  options: {
    smsType?: SMSType;
    personalizationLevel?: PersonalizationLevel;
    conversationHistory?: SMSMessage[];
  } = {}
): Promise<{
  content: string;
  sms_type: SMSType;
  personalization_level: PersonalizationLevel;
  character_count: number;
  segments_count: number;
  source: string;
}> {
  const agencyConfig = getAgencyConfig();
  const smsType = options.smsType || await detectSMSType(lead);
  const personalizationLevel = options.personalizationLevel || detectSMSPersonalizationLevel(lead);

  const CONFIRM_FIRST_TYPES: SMSType[] = [
    'Confirm Contact',
    'Website Hook',
    'Website Pitch',
    'Objection Handler',
  ];

  if (CONFIRM_FIRST_TYPES.includes(smsType)) {
    return generateLocalDeterministicSMS(lead, smsType, personalizationLevel, agencyConfig);
  }

  let rawHistory = options.conversationHistory;
  if (!Array.isArray(rawHistory) || rawHistory.length === 0) {
    rawHistory = await getLeadSMSHistory(lead, false).catch(() => []);
  }
  const formattedHistory = (Array.isArray(rawHistory) ? rawHistory : [])
    .filter((m) => !(m.direction === 'OUTBOUND' && isSmsFailureStatus(m.status)))
    .sort((a, b) => getLatestSMSMessageTimestampMs(a) - getLatestSMSMessageTimestampMs(b))
    .slice(-80)
    .map((m) => {
      const text = String(m.content || '').trim();
      const mediaCount = Array.isArray(m.media_urls) ? m.media_urls.length : 0;
      const mediaNote = mediaCount > 0 ? `[MMS with ${mediaCount} attachment${mediaCount === 1 ? '' : 's'}]` : '';
      const content = text && mediaNote ? `${text} (${mediaNote})` : text || mediaNote;
      return {
        direction: m.direction,
        content,
        created_at: m.sent_at || m.received_at || m.created_at,
        status: m.status,
      };
    })
    .filter((m) => Boolean(m.content));

  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch('/api/ai/generate-sms', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        lead,
        smsType,
        personalizationLevel,
        agencyConfig,
        conversationHistory: formattedHistory,
      }),
    });

    if (res.ok) {
      const data = await res.json();
      return {
        content: data.content,
        sms_type: data.sms_type || smsType,
        personalization_level: data.personalization_level || personalizationLevel,
        character_count: data.character_count || data.content.length,
        segments_count: data.segments_count || calculateSmsSegments(data.content).segmentsCount,
        source: data.source || 'gemini',
      };
    }
  } catch (e) {
    console.warn('Backend SMS generation failed, using local deterministic fallback', e);
  }

  return generateLocalDeterministicSMS(lead, smsType, personalizationLevel, agencyConfig);
}

function generateLocalDeterministicSMS(
  lead: Lead,
  smsType: SMSType,
  personalizationLevel: PersonalizationLevel,
  agencyConfig: any
): {
  content: string;
  sms_type: SMSType;
  personalization_level: PersonalizationLevel;
  character_count: number;
  segments_count: number;
  source: string;
} {
  const senderAgency = agencyConfig?.agency_name || 'Marketing Charm Agency';
  const businessName = lead.business_name || 'team';
  const contactName = lead.contact_name ? lead.contact_name.split(' ')[0] : '';
  const city = lead.city || 'Oregon';
  const gaps = lead.gaps || [];

  let opp = 'your online presence';
  if (gaps.includes('No Website')) {
    opp = 'establishing a mobile quote site';
  } else if (gaps.includes('No GMB')) {
    opp = 'setting up your Google Business Profile';
  } else if (gaps.includes('Thin Reviews')) {
    opp = 'boosting Google Maps reviews';
  } else if (lead.recommended_service) {
    opp = lead.recommended_service.toLowerCase();
  }

  const nameGreeting = contactName ? `Hi ${contactName}` : `Hi ${businessName} team`;
  let content = '';

  switch (smsType) {
    case 'Follow-Up':
      content = `${nameGreeting} — Sophia from ${senderAgency} following up. Did you have a moment to review my previous note on ${opp} in ${city}? Happy to text over a 2-minute overview.`;
      break;
    case 'Audit Follow-Up':
      content = `${nameGreeting} — Sophia with ${senderAgency}. I put together a quick local visibility breakdown for ${businessName} in ${city}. Would you be open to me texting over the link?`;
      break;
    case 'Information Follow-Up':
      content = `${nameGreeting} — Sophia here from ${senderAgency}. Touching base with the information regarding ${opp} for ${businessName}. Let me know if you'd like a quick 5-min walk-through this week.`;
      break;
    case 'Proposal Follow-Up':
      content = `${nameGreeting} — Sophia from ${senderAgency}. Wanted to see if you had any questions on the proposal we prepared for ${businessName}. Looking forward to connecting!`;
      break;
    case 'Re-Engagement':
      content = `${nameGreeting} — Sophia with ${senderAgency}. Reconnecting to see if expanding ${businessName}'s customer acquisition in ${city} is still a focus this quarter?`;
      break;
    case 'Confirm Contact':
      content = `Hi, is this ${businessName}?`;
      break;

    case 'Website Hook':
      content = `Great, actually I was looking for your business on Google and I think your website is playing hide and seek because I couldn't find it. Just wanna ask, if I wanted to request a quote where would I go? Do you got a website where I can do that?`;
      break;

    case 'Website Pitch':
      content = `To be honest this is what I do for a living. I created a modern, professional website demo for your business. It's completely free to view and if you like it, you can keep it for a small one time fee. If it's not the right fit, there's absolutely no obligation and you won't owe me anything. Would you be available for a quick call?`;
      break;

    case 'Objection Handler':
      content = `I totally understand that. But if you are not having a website in 2026, clients will not trust you and will call one of your competitors who does. Not having a website today is like a shop without a nameboard — people may pass by but they won't know who you are. A website makes clients confident to choose you over others. And nowadays it's your most loyal employee — it keeps working even when you are snoring.`;
      break;

    case 'Initial Outreach':
    default:
      if (personalizationLevel === 'High' && lead.gmb_rating && lead.gmb_review_count) {
        content = `${nameGreeting} — Sophia from ${senderAgency}. Noticed your ${lead.gmb_rating}★ reputation in ${city}. We identified a simple way to convert that into more direct calls. Open to a quick look?`;
      } else {
        content = `${nameGreeting} — Sophia from ${senderAgency} here. I noticed an opportunity with ${businessName}'s online presence in ${city} that could be worth a quick look. Open to me sending a breakdown?`;
      }
      break;
  }

  if (content.length > 320) {
    content = content.substring(0, 317) + '...';
  }

  const { characterCount, segmentsCount } = calculateSmsSegments(content);
  return {
    content,
    sms_type: smsType,
    personalization_level: personalizationLevel,
    character_count: characterCount,
    segments_count: segmentsCount,
    source: 'deterministic_fallback',
  };
}

const FAIL_SMS_LOCKED_STAGES = new Set([
  'audit sent',
  'proposal sent',
  'negotiation',
  'won',
  'retainer',
  'won retainer',
  'archived',
  'fail sms',
]);

export function canLeadAutoMoveToFailSms(stage?: string | null): boolean {
  const norm = String(stage || '')
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, ' ');
  return !FAIL_SMS_LOCKED_STAGES.has(norm);
}

export async function markLeadFailSmsAfterAttempt(
  lead: Lead,
  reason: string,
  phoneDisplay?: string,
  providerMessageId?: string,
  options?: { serverAlreadyUpdated?: boolean }
): Promise<void> {
  const failTs = new Date().toISOString();
  addActivity({
    id: `act-sms-fail-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    activity_id: `act-sms-fail-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    lead_id: lead.lead_id,
    lead_name: lead.business_name,
    timestamp: failTs,
    type: 'sms_failed',
    activity_type: 'sms_failed',
    channel: 'SMS',
    title: `SMS Failed to ${phoneDisplay || lead.phone || 'Unknown'}`,
    description: reason.slice(0, 180),
    author: 'Sophia (AI Sales Rep)',
    source: 'Sophia (AI)',
    metadata: {
      phone_number: phoneDisplay || lead.phone,
      status: 'FAILED',
      provider_message_id: providerMessageId,
    },
  });

  if (!canLeadAutoMoveToFailSms(lead.pipeline_stage)) {
    return;
  }

  if (!options?.serverAlreadyUpdated) {
    try {
      await updateLead(
        lead.lead_id,
        {
          pipeline_stage: 'Fail SMS',
          stage_change_reason: reason.slice(0, 200),
        } as any,
        lead
      );
    } catch (err) {
      console.warn('markLeadFailSmsAfterAttempt updateLead fallback warning:', err);
    }
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('lead-stage-changed', {
        detail: {
          leadId: lead.lead_id,
          changed: true,
          status: 'Fail SMS',
          channel: 'SMS_FAIL',
        },
      })
    );
  }
}

export async function recordSmsSendAttemptClient(params: {
  batchId?: string;
  leadId?: string;
  phone?: string;
  fromNumber?: string;
  httpStatus?: number;
  errorCode?: string;
  errorMessage: string;
}): Promise<void> {
  if (!params.batchId) return;
  try {
    const token = await getAuthToken();
    if (!token) return;
    await fetch('/api/sms/attempts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        batchId: params.batchId,
        leadId: params.leadId,
        phone: params.phone || '',
        ...(params.fromNumber ? { fromNumber: params.fromNumber } : {}),
        httpStatus: params.httpStatus ?? 422,
        errorCode: params.errorCode || 'SMS_FAILED',
        errorMessage: params.errorMessage,
      }),
    });
  } catch {
    // Non-fatal attempt log failure
  }
}

/**
 * Dispatch an Outbound SMS (calls backend provider abstraction)
 */
export async function sendOutboundSMS(options: SendSMSOptions): Promise<{
  success: boolean;
  duplicate?: boolean;
  message: SMSMessage;
  activity: ActivityEvent;
}> {
  const {
    lead,
    content,
    smsType = 'Initial Outreach',
    personalizationLevel = 'High',
    recipientPhone,
    batchId,
    fromNumber,
    idempotencyKey,
    allowResend,
  } = options;
  const isUnlinked = Boolean(
    (lead as any).is_unlinked ||
      String(lead.lead_id || '').startsWith('unlinked:') ||
      (!lead.id && !lead.lead_id)
  );
  const phoneVal = validateAndNormalizePhone(recipientPhone || lead.phone);

  const eligibility = checkSMSEligibility(lead, phoneVal);
  if (!eligibility.canSend) {
    const reason = eligibility.reason || 'SMS sending is blocked for this contact.';
    if (!isUnlinked && (!phoneVal.valid || !phoneVal.e164 || eligibility.status === 'BLOCKED')) {
      await markLeadFailSmsAfterAttempt(
        lead,
        reason,
        phoneVal.display || lead.phone
      ).catch(() => {});
    }
    await recordSmsSendAttemptClient({
      batchId,
      leadId: lead.lead_id,
      phone: phoneVal.e164 || phoneVal.display || lead.phone || '',
      fromNumber,
      httpStatus: 422,
      errorCode: eligibility.status || 'SMS_BLOCKED',
      errorMessage: reason,
    });
    const err: any = new Error(reason);
    err.httpStatus = 422;
    err.errorCode = eligibility.status || 'SMS_BLOCKED';
    throw err;
  }

  const effectiveIdempotencyKey =
    (idempotencyKey && idempotencyKey.trim()) ||
    (batchId && phoneVal.e164
      ? `bulk:${batchId}:${phoneVal.e164}`
      : generateSmsIdempotencyKey(lead.lead_id ? `sms_${lead.lead_id}` : 'manual'));

  const { characterCount, segmentsCount } = calculateSmsSegments(content);
  const agencyConfig = getAgencyConfig();

  const senderKey = fromNumber || '__default__';
  await acquireClientSenderSlot(senderKey);

  let providerMessageId = '';
  let status: SMSStatus = 'SENT';
  let serverDbId: number | undefined;
  let serverSentAt: string | undefined;
  let isDuplicate = false;
  let serverContacted: {
    changed?: boolean;
    status?: string;
    firstConnectionAttempt?: string;
    firstConnectionLabel?: string;
  } | null = null;
  let serverMarkedFailSms = false;
  let resolvedServerLeadId = lead.lead_id;

  try {
    const token = await getAuthToken();
    const res = await fetch('/api/sms/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        to: phoneVal.e164,
        leadId: lead.lead_id,
        content,
        smsType,
        idempotencyKey: effectiveIdempotencyKey,
        ...(allowResend ? { allowResend: true } : {}),
        agencyConfig,
        ...(batchId ? { batchId } : {}),
        ...(fromNumber ? { fromNumber } : {}),
      }),
    });

    const parsed = await parseJsonResponseSafe<any>(res, 'SMS send endpoint');
    const retryHeaderMs = parseRetryAfterMsClient(res.headers?.get?.('retry-after'));

    if (res.ok) {
      if (parsed.isHtml || !parsed.data) {
        throw new Error(
          `SMS API returned an HTML page instead of JSON (HTTP ${res.status}). Verify the backend server is running and serving /api/sms/send.`
        );
      }
      const data = parsed.data;
      if (data.success === false) {
        serverMarkedFailSms = data.leadStage === 'Fail SMS';
        const failErr: any = new Error(data.error || 'SMS provider rejected the message.');
        failErr.httpStatus = Number(data.httpStatus || res.status || 422);
        failErr.errorCode = data.code;
        throw failErr;
      }
      providerMessageId = data.provider_message_id || '';
      serverContacted = data.contacted || null;
      isDuplicate = Boolean(data.duplicate);
      if (typeof data.db_id === 'number') {
        serverDbId = data.db_id;
      }
      if (data.sent_at) {
        serverSentAt = String(data.sent_at);
      }
      if (data.lead_id) {
        resolvedServerLeadId = String(data.lead_id);
      }
      status = normalizeServerSmsStatus(data.status || 'SENT', 'OUTBOUND');
    } else {
      const errData = parsed.data || {};
      serverMarkedFailSms = errData?.leadStage === 'Fail SMS';
      const retryAfterMs =
        retryHeaderMs ??
        (typeof errData?.retryAfterMs === 'number' ? errData.retryAfterMs : undefined);
      if (res.status === 429 || res.status >= 500) {
        recordClientSenderBackoff(senderKey, res.status, retryAfterMs);
      }
      const errMsg =
        errData?.error ||
        (parsed.isHtml
          ? `SMS server error (HTTP ${res.status}): unexpected HTML response received.`
          : `SMS provider rejected the message (HTTP ${res.status})`);
      console.error('SMS provider rejected the message:', errMsg);
      const err: any = new Error(errMsg);
      err.httpStatus = res.status;
      err.errorCode = errData?.code;
      err.retryAfterMs = retryAfterMs;
      throw err;
    }
  } catch (e: any) {
    // Failures are not messages: record Fail SMS stage/activity only — never write a failed row to sms_messages
    const errReason = e?.message || 'SMS send failed';
    const isGuardRejection =
      e?.httpStatus === 409 &&
      (e?.errorCode === 'ALREADY_CONTACTED' ||
        e?.errorCode === 'RECENT_SEND_BLOCKED' ||
        e?.errorCode === 'OPTED_OUT');

    if (!isUnlinked && !isGuardRejection) {
      await markLeadFailSmsAfterAttempt(
        lead,
        errReason,
        phoneVal.display || lead.phone,
        providerMessageId || undefined,
        { serverAlreadyUpdated: serverMarkedFailSms }
      ).catch(() => {});
    }

    throw e instanceof Error ? e : new Error('Failed to send SMS');
  }

  const timestamp = serverSentAt || new Date().toISOString();
  const smsId = `sms-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

  const message: SMSMessage = {
    sms_id: smsId,
    ...(serverDbId !== undefined ? { db_id: serverDbId } : {}),
    lead_id: resolvedServerLeadId,
    contact_id: lead.contact_name,
    business_name: lead.business_name,
    contact_name: lead.contact_name,
    phone_number: phoneVal.display,
    phone_e164: phoneVal.e164,
    raw_phone: phoneVal.original,
    direction: 'OUTBOUND',
    content,
    status,
    provider_message_id: providerMessageId,
    sms_type: smsType,
    personalization_level: personalizationLevel,
    segments_count: segmentsCount,
    character_count: characterCount,
    sent_at: timestamp,
    delivered_at: (status as SMSStatus) === 'DELIVERED' ? timestamp : undefined,
    created_at: timestamp,
    updated_at: timestamp,
    consent_status: 'IMPLIED',
    opt_out_status: false,
    is_unlinked: isUnlinked,
    metadata: {
      provider: 'Telnyx Messaging Network',
      sender_name: 'Sophia (AI Sales Rep)',
      agency_name: agencyConfig.agency_name,
    },
  };

  await saveSMSMessage(message);
  void syncSMSMessagesFromServer(true);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('sms-messages-updated', { detail: { leadId: resolvedServerLeadId } }));
  }

  // 1. Record Lead Activity Timeline before refreshing UI listeners
  const activity: ActivityEvent = {
    id: `act-sms-${Date.now()}`,
    activity_id: `act-sms-${Date.now()}`,
    lead_id: resolvedServerLeadId,
    lead_name: lead.business_name,
    timestamp,
    type: 'sms_sent',
    activity_type: 'sms_sent',
    channel: 'SMS',
    title: `SMS Sent to ${phoneVal.display}`,
    description: content,
    author: 'Sophia (AI Sales Rep)',
    source: 'Sophia (AI)',
    metadata: {
      sms_id: message.sms_id,
      phone_number: phoneVal.display,
      phone_e164: phoneVal.e164,
      status: 'SENT',
      segments_count: segmentsCount,
      sms_type: smsType,
      provider_message_id: providerMessageId,
      unlinked: isUnlinked,
    },
  };

  addActivity(activity);

  // 2. Log in Communication Service
  try {
    saveCommunication({
      lead_id: resolvedServerLeadId,
      channel: 'SMS',
      direction: 'OUTBOUND',
      status: status === 'DELIVERED' ? 'DELIVERED' : 'SENT',
      content,
      metadata: {
        sms_id: message.sms_id,
        phone_number: phoneVal.display,
        phone_e164: phoneVal.e164,
        sms_type: smsType,
        provider_message_id: providerMessageId,
      },
    });
  } catch (e) {
    console.error('Failed to log SMS communication', e);
  }

  // 3. New Lead -> Contacted and 1st connection -> SMS-1 in the main DB as soon as SMS goes out
  if (!isUnlinked) {
    const contactedOk = await markLeadContacted(lead.lead_id, 'SMS', lead.pipeline_stage);
    const normalizedStage = String(lead.pipeline_stage || '')
      .trim()
      .toLowerCase()
      .replace(/[-_\s]+/g, ' ');
    const wasNewLead = !normalizedStage || normalizedStage === 'new lead' || normalizedStage === 'new';

    if (!contactedOk && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('lead-stage-changed', {
          detail: {
            leadId: lead.lead_id,
            changed: Boolean(serverContacted?.changed) || wasNewLead,
            status: serverContacted?.status || (wasNewLead ? 'Contacted' : lead.pipeline_stage),
            channel: 'SMS',
            firstConnectionAttempt:
              serverContacted?.firstConnectionAttempt || lead.first_connection_attempt || timestamp,
            firstConnectionLabel:
              serverContacted?.firstConnectionLabel ||
              lead.first_connection_label ||
              (!lead.first_connection_attempt ? 'SMS-1' : undefined),
          },
        })
      );
    }
  }

  // Replying to a lead clears its unread SMS indicator for the active user (including phone-matched & unlinked threads)
  await markLeadSMSAsRead(resolvedServerLeadId, undefined, phoneVal.e164 || lead.phone_e164 || lead.phone);

  return { success: true, ...(isDuplicate ? { duplicate: true } : {}), message, activity };
}

export interface BulkSmsPreparedRecipient {
  lead: Lead;
  phoneE164: string;
  phoneDisplay: string;
}

export interface BulkSmsSkippedLead {
  lead: Lead;
  reason: string;
  category: 'duplicate' | 'already_contacted' | 'opted_out' | 'invalid';
}

export interface BulkSmsPreparationSummary {
  recipients: BulkSmsPreparedRecipient[];
  skipped: BulkSmsSkippedLead[];
  duplicateCount: number;
  alreadyContactedCount: number;
  optedOutCount: number;
  invalidCount: number;
}

export function prepareBulkConfirmContactRecipients(
  selectedLeads: Lead[],
  options?: {
    existingMessages?: SMSMessage[];
    existingCommunications?: Array<{
      channel?: string;
      direction?: string;
      status?: string;
      metadata?: Record<string, any>;
    }>;
  }
): BulkSmsPreparationSummary {
  const msgs = options?.existingMessages ?? inMemorySmsMessages;
  const comms =
    options?.existingCommunications ??
    (() => {
      try {
        return getCommunications();
      } catch {
        return [];
      }
    })();

  const contactedPhonesE164 = new Set<string>();
  const contactedPhonesLast10 = new Set<string>();

  for (const m of msgs) {
    if (String(m.direction || '').toUpperCase() !== 'OUTBOUND') continue;
    if (isSmsFailureStatus(m.status)) continue;
    const norm = validateAndNormalizePhone(m.phone_e164 || m.phone_number || m.raw_phone);
    if (norm.valid && norm.e164) contactedPhonesE164.add(norm.e164);
    const l10 = normalizePhoneLast10(m.phone_e164 || m.phone_number || m.raw_phone);
    if (l10.length >= 10) contactedPhonesLast10.add(l10);
  }

  for (const c of comms) {
    if (String(c.channel || '').toUpperCase() !== 'SMS') continue;
    if (String(c.direction || '').toUpperCase() !== 'OUTBOUND') continue;
    if (isSmsFailureStatus(c.status)) continue;
    const raw = String(c.metadata?.phone_e164 || c.metadata?.phone_number || '');
    const norm = validateAndNormalizePhone(raw);
    if (norm.valid && norm.e164) contactedPhonesE164.add(norm.e164);
    const l10 = normalizePhoneLast10(raw);
    if (l10.length >= 10) contactedPhonesLast10.add(l10);
  }

  const seenPhones = new Set<string>();
  const recipients: BulkSmsPreparedRecipient[] = [];
  const skipped: BulkSmsSkippedLead[] = [];
  let duplicateCount = 0;
  let alreadyContactedCount = 0;
  let optedOutCount = 0;
  let invalidCount = 0;

  for (const lead of selectedLeads) {
    const phoneVal = validateAndNormalizePhone(lead.phone_e164 || lead.phone);
    if (!phoneVal.valid || !phoneVal.e164) {
      invalidCount += 1;
      skipped.push({
        lead,
        reason: phoneVal.reason || 'No valid phone number available.',
        category: 'invalid',
      });
      continue;
    }

    const eligibility = checkSMSEligibility(lead, phoneVal);
    if (!eligibility.canSend) {
      if (eligibility.status === 'OPTED_OUT') {
        optedOutCount += 1;
        skipped.push({
          lead,
          reason: eligibility.reason || 'Opted out of SMS.',
          category: 'opted_out',
        });
      } else {
        invalidCount += 1;
        skipped.push({
          lead,
          reason: eligibility.reason || 'SMS sending blocked.',
          category: 'invalid',
        });
      }
      continue;
    }

    if (seenPhones.has(phoneVal.e164)) {
      duplicateCount += 1;
      skipped.push({
        lead,
        reason: `Duplicate phone number (${phoneVal.display}) in selection.`,
        category: 'duplicate',
      });
      continue;
    }

    const l10 = normalizePhoneLast10(phoneVal.e164);
    if (
      contactedPhonesE164.has(phoneVal.e164) ||
      (l10.length >= 10 && contactedPhonesLast10.has(l10))
    ) {
      alreadyContactedCount += 1;
      skipped.push({
        lead,
        reason: `Already contacted via SMS (${phoneVal.display}).`,
        category: 'already_contacted',
      });
      continue;
    }

    seenPhones.add(phoneVal.e164);
    recipients.push({
      lead,
      phoneE164: phoneVal.e164,
      phoneDisplay: phoneVal.display,
    });
  }

  return {
    recipients,
    skipped,
    duplicateCount,
    alreadyContactedCount,
    optedOutCount,
    invalidCount,
  };
}

/**
 * Capture an Inbound SMS Reply, check opt-out, analyze with Sophia, and update timeline
 */
export async function receiveInboundSMS(options: ReceiveSMSOptions): Promise<{
  message: SMSMessage;
  activity: ActivityEvent;
  analysis: SophiaReplyAnalysis;
  stageChanged?: boolean;
}> {
  const { leadId, content, fromNumber, replyToId } = options;
  const leads = await getLeads();
  const lead = leads.find((l) => l.lead_id === leadId);
  const timestamp = new Date().toISOString();

  const phoneVal = validateAndNormalizePhone(fromNumber || lead?.phone);

  // Check for opt-out keywords
  const optOutCheck = detectOptOutKeyword(content);
  const isOptOut = optOutCheck.isOptOut;

  // Analyze reply with Sophia (provide full chronological ascending history from DB + local cache)
  const historyTargetLead =
    lead ||
    ({
      lead_id: leadId,
      phone: phoneVal.e164 || fromNumber || '',
      phone_e164: phoneVal.e164 || '',
    } as Lead);
  const history = await getLeadSMSHistory(historyTargetLead, true).catch(async () =>
    [...(await getSMSMessages(leadId))].sort(
      (a, b) => getLatestSMSMessageTimestampMs(a) - getLatestSMSMessageTimestampMs(b)
    )
  );
  const analysis = await analyzeSophiaReply(content, lead, history);

  const smsId = `sms-in-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  const { characterCount, segmentsCount } = calculateSmsSegments(content);

  const message: SMSMessage = {
    sms_id: smsId,
    lead_id: leadId,
    contact_id: lead?.contact_name,
    business_name: lead?.business_name,
    contact_name: lead?.contact_name,
    phone_number: phoneVal.display,
    phone_e164: phoneVal.e164,
    raw_phone: phoneVal.original,
    direction: 'INBOUND',
    content,
    status: isOptOut ? 'OPTED_OUT' : 'RECEIVED',
    provider_message_id: `msg_inbound_${Date.now()}`,
    segments_count: segmentsCount,
    character_count: characterCount,
    received_at: timestamp,
    created_at: timestamp,
    updated_at: timestamp,
    opt_out_status: isOptOut,
    is_read: false,
    opt_out_timestamp: isOptOut ? timestamp : undefined,
    suppression_reason: isOptOut ? `Opt-out triggered by keyword "${optOutCheck.keyword}"` : undefined,
    reply_analysis: analysis,
    reply_to_sms_id: replyToId,
    metadata: {
      provider: 'Telnyx Inbound Webhook',
      intent: analysis.intent,
      summary: analysis.summary,
    },
  };

  await saveSMSMessage(message);

  let stageChanged = false;

  // Handle opt-out in CRM
  if (isOptOut) {
    recordOptOut(leadId, phoneVal.e164 || phoneVal.display, content, `Opt-out keyword "${optOutCheck.keyword}"`);
    if (lead) {
      updateLead(leadId, {
        sms_opt_out: true,
        sms_eligibility: 'OPTED_OUT',
        sms_opt_out_timestamp: timestamp,
        sms_opt_out_reason: `Contact opted out via SMS ("${optOutCheck.keyword}")`,
      });
    }

    const optOutActivity: ActivityEvent = {
      id: `act-opt-${Date.now()}`,
      activity_id: `act-opt-${Date.now()}`,
      lead_id: leadId,
      lead_name: lead?.business_name,
      timestamp,
      type: 'contact_opted_out',
      activity_type: 'contact_opted_out',
      channel: 'SMS',
      title: 'Contact Opted Out of SMS',
      description: `Inbound message: "${content}". All future automated and manual SMS outreach has been blocked.`,
      author: 'Compliance System',
      source: 'SMS Compliance',
      metadata: {
        phone_number: phoneVal.display,
        phone_e164: phoneVal.e164,
        keyword: optOutCheck.keyword,
      },
    };
    addActivity(optOutActivity);
  } else {
    // Pipeline Automation: If a reply is received from a New Lead -> Contacted, preserving later stages
    if (lead) {
      const stageNorm = String(lead.pipeline_stage || '').trim().toLowerCase().replace(/[-_\s]+/g, ' ');
      const isNew = !stageNorm || stageNorm === 'new lead' || stageNorm === 'new' || stageNorm === 'new leads';
      updateLead(leadId, {
        ...(isNew ? { pipeline_stage: 'Contacted' } : {}),
        last_activity_at: timestamp,
      });
      if (isNew) stageChanged = true;
    }
  }

  // Record Activity in Lead Timeline
  const activity: ActivityEvent = {
    id: `act-sms-in-${Date.now()}`,
    activity_id: `act-sms-in-${Date.now()}`,
    lead_id: leadId,
    lead_name: lead?.business_name,
    timestamp,
    type: 'sms_received',
    activity_type: 'sms_received',
    channel: 'SMS',
    title: `SMS Received from ${phoneVal.display}`,
    description: `"${content}"\n\nSophia Analysis: ${analysis.intent} — ${analysis.summary}`,
    author: lead?.contact_name || lead?.business_name || 'Prospect',
    source: 'Inbound SMS',
    metadata: {
      sms_id: message.sms_id,
      phone_number: phoneVal.display,
      phone_e164: phoneVal.e164,
      status: 'RECEIVED',
      intent: analysis.intent,
      suggested_response: analysis.suggested_response,
      recommended_next_action: analysis.recommended_next_action,
    },
  };

  addActivity(activity);

  // Log in Communication Service
  try {
    saveCommunication({
      lead_id: leadId,
      channel: 'SMS',
      direction: 'INBOUND',
      status: isOptOut ? 'CANCELLED' : 'RECEIVED',
      content,
      metadata: {
        sms_id: message.sms_id,
        phone_number: phoneVal.display,
        intent: analysis.intent,
        opt_out: isOptOut,
      },
    });
  } catch (e) {
    console.error('Failed to log inbound SMS communication', e);
  }

  return { message, activity, analysis, stageChanged };
}

/**
 * Sophia Reply Analysis
 */
export async function analyzeSophiaReply(
  replyText: string,
  lead?: Lead,
  conversationHistory?: SMSMessage[]
): Promise<SophiaReplyAnalysis> {
  // Check explicit opt-out first
  const optOutCheck = detectOptOutKeyword(replyText);
  if (optOutCheck.isOptOut) {
    return {
      intent: 'Opt-Out',
      summary: 'Prospect sent an opt-out keyword to unsubscribe from SMS.',
      suggested_response: 'You have been unsubscribed from SMS notifications. No further messages will be sent.',
      recommended_next_action: 'Contact opted out. Suppress all future SMS communication.',
      confidence: 1.0,
    };
  }

  try {
    const formattedHistory = (Array.isArray(conversationHistory) ? conversationHistory : [])
      .filter((m) => !(m.direction === 'OUTBOUND' && isSmsFailureStatus(m.status)))
      .sort((a, b) => getLatestSMSMessageTimestampMs(a) - getLatestSMSMessageTimestampMs(b))
      .slice(-80)
      .map((m) => {
        const text = String(m.content || '').trim();
        const mediaCount = Array.isArray(m.media_urls) ? m.media_urls.length : 0;
        const mediaNote = mediaCount > 0 ? `[MMS with ${mediaCount} attachment${mediaCount === 1 ? '' : 's'}]` : '';
        const content = text && mediaNote ? `${text} (${mediaNote})` : text || mediaNote;
        return {
          direction: m.direction,
          content,
          created_at: m.sent_at || m.received_at || m.created_at,
          status: m.status,
        };
      })
      .filter((m) => Boolean(m.content));

    const token = await getAuthToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch('/api/ai/analyze-sms-reply', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        replyText,
        lead,
        leadId: lead?.lead_id,
        phone: lead?.phone_e164 || lead?.phone,
        conversationHistory: formattedHistory,
      }),
    });

    if (res.ok) {
      const data = await res.json();
      return {
        intent: data.intent || 'Interested',
        summary: data.summary || 'Prospect replied.',
        suggested_response: data.suggested_response || 'Thanks for reaching out! Let me know when is a good time to connect.',
        recommended_next_action: data.recommended_next_action || 'Review conversation and follow up.',
        confidence: data.confidence || 0.9,
      };
    }
  } catch (e) {
    console.warn('Backend SMS reply analysis failed, falling back locally', e);
  }

  return fallbackLocalReplyAnalysis(replyText, lead);
}

function fallbackLocalReplyAnalysis(replyText: string, lead?: Lead): SophiaReplyAnalysis {
  const lower = replyText.toLowerCase().trim();
  const businessName = lead?.business_name || 'your business';

  if (
    lower.includes('yes') ||
    lower.includes('sure') ||
    lower.includes('send') ||
    lower.includes('interested') ||
    lower.includes('ok') ||
    lower.includes('sounds good')
  ) {
    return {
      intent: 'Interested',
      summary: 'Prospect expressed positive interest in learning more.',
      suggested_response: `Great to hear! I just put together a short overview for ${businessName}. Would this phone number or an email work best?`,
      recommended_next_action: 'Send audit overview and schedule follow-up.',
      confidence: 0.95,
    };
  }

  if (lower.includes('price') || lower.includes('cost') || lower.includes('how much') || lower.includes('fee')) {
    return {
      intent: 'Pricing',
      summary: 'Prospect requested pricing and retainer details.',
      suggested_response: `Our local growth retainers typically start around $1,500–$2,000/mo depending on service scope. Would a quick 5-min call help clarify?`,
      recommended_next_action: 'Send pricing overview and offer quick introductory call.',
      confidence: 0.9,
    };
  }

  if (lower.includes('not interested') || lower.includes('no thanks') || lower.includes('pass') || lower.includes('busy')) {
    return {
      intent: 'Not Interested',
      summary: 'Prospect politely declined the current offer.',
      suggested_response: `Understood! Thank you for letting me know, and wishing ${businessName} continued success.`,
      recommended_next_action: 'Log response and schedule re-engagement in 60–90 days.',
      confidence: 0.9,
    };
  }

  if (lower.includes('call me') || lower.includes('phone') || lower.includes('meet') || lower.includes('schedule')) {
    return {
      intent: 'Meeting Request',
      summary: 'Prospect requested a phone call or meeting.',
      suggested_response: `I'd love to connect. What time works best for you this afternoon or tomorrow morning?`,
      recommended_next_action: 'Schedule phone consultation and prepare lead brief.',
      confidence: 0.92,
    };
  }

  if (lower.includes('who') || lower.includes('what') || lower.includes('how') || lower.endsWith('?')) {
    return {
      intent: 'Question',
      summary: 'Prospect inquired with a clarifying question.',
      suggested_response: `We specialize in Google Maps optimization and conversion funnels for Oregon contractors. We noticed a couple of quick wins for ${businessName} that we'd love to share.`,
      recommended_next_action: 'Answer questions clearly and reiterate value proposition.',
      confidence: 0.85,
    };
  }

    return {
    intent: 'Unclear',
    summary: 'Prospect reply requires manual review.',
    suggested_response: `Thanks for getting back to me! Would you like me to send over the brief overview for ${businessName}?`,
    recommended_next_action: 'Review conversation and reply with tailored clarification.',
    confidence: 0.7,
  };
}
