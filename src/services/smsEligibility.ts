/**
 * SMS phone validation, opt-out registry, eligibility and message
 * classification helpers (Sprint 7 batch C, MCA-059): extracted
 * verbatim from messagingService.ts, which re-exports this module so
 * existing imports are unchanged.
 */
import {
  Lead,
  SMSMessage,
  SMSEligibilityStatus,
  SMSType,
  PersonalizationLevel,
  ActivityEvent,
} from '../types';

const OPTOUT_STORAGE_KEY = 'mca_sms_optout_registry_v1';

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
  } else if (/^03\d{9}$/.test(digitsOnly)) {
    // Pakistan local mobile 03xxxxxxxxx -> +923xxxxxxxxx
    return {
      valid: true,
      e164: `+92${digitsOnly.slice(1)}`,
      display: `+92${digitsOnly.slice(1)}`,
      original,
    };
  } else if (/^0092\d{10}$/.test(digitsOnly)) {
    return {
      valid: true,
      e164: `+${digitsOnly.slice(2)}`,
      display: `+${digitsOnly.slice(2)}`,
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


