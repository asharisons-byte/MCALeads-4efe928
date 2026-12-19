/**
 * PII redaction primitives (Sprint 6 batch A, MCA-044) — pure
 * functions with no service imports, so central paths (audit log,
 * exports, AI prompts) can redact without import cycles. Policy
 * loading/updating lives in piiRedaction.ts.
 *
 * Non-destructive: redaction applies to copies (logs, exports,
 * prompts). Stored lead data is never changed by these helpers.
 */
import type { PiiField, PiiMaskStyle } from '../db/costAttributionRepository.js';

export const PII_FIELDS: PiiField[] = [
  'phone', 'email', 'contact_name', 'business_name', 'address',
];

export interface EffectivePiiPolicy {
  fields: PiiField[];
  applyToLogs: boolean;
  applyToExports: boolean;
  applyToPrompts: boolean;
  maskStyle: PiiMaskStyle;
  isActive: boolean;
  /** 'stored' = org policy row; 'default' = no row (or store unavailable). */
  source: 'stored' | 'default';
  storeAvailable: boolean;
  updatedByUserId: number | null;
  updatedAt: string | null;
}

export const DEFAULT_PII_POLICY: EffectivePiiPolicy = {
  fields: ['phone', 'email'],
  applyToLogs: true,
  // Exports are an explicit, permission-gated, audited operator
  // action; redacting them is opt-in per org so the legitimate SMS
  // export keeps working until the org turns export redaction on.
  applyToExports: false,
  applyToPrompts: true,
  maskStyle: 'full',
  isActive: true,
  source: 'default',
  storeAvailable: true,
  updatedByUserId: null,
  updatedAt: null,
};

// ---------------------------------------------------------------------------
// Masking primitives
// ---------------------------------------------------------------------------

export function maskValue(value: string, field: PiiField, style: PiiMaskStyle): string {
  const v = String(value ?? '');
  if (!v) return v;
  if (style === 'partial') {
    if (field === 'email') {
      const [local, domain] = v.split('@');
      if (domain) return `${(local || '').slice(0, 1)}***@${domain}`;
    }
    if (field === 'phone') {
      const digits = v.replace(/\D/g, '');
      if (digits.length >= 4) return `***${digits.slice(-4)}`;
    }
    return `${v.slice(0, 1)}***`;
  }
  return `[redacted:${field}]`;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Phone-ish runs: optional +, at least 7 digits with common separators.
// Deliberately conservative so ids/dates/short numbers survive.
const PHONE_RE = /\+?\d[\d\s().-]{5,}\d/g;

function looksLikePhone(candidate: string): boolean {
  const digits = candidate.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15;
}

export interface KnownPiiValues {
  phone?: string | null;
  email?: string | null;
  contact_name?: string | null;
  business_name?: string | null;
  address?: string | null;
}

/**
 * Redact free text per policy. Known values (the lead's own name,
 * address, ...) are replaced exactly; email/phone patterns are
 * masked wherever they appear. Returns the copy — input untouched.
 */
export function redactText(
  text: string | null | undefined,
  policy: EffectivePiiPolicy,
  known: KnownPiiValues = {}
): string {
  let out = String(text ?? '');
  if (!out || !policy.isActive) return out;
  for (const field of policy.fields) {
    const value = known[field]?.trim();
    if (value && value.length >= 3) {
      out = out.split(value).join(maskValue(value, field, policy.maskStyle));
    }
  }
  if (policy.fields.includes('email')) {
    out = out.replace(EMAIL_RE, (m) => maskValue(m, 'email', policy.maskStyle));
  }
  if (policy.fields.includes('phone')) {
    out = out.replace(PHONE_RE, (m) =>
      looksLikePhone(m) ? maskValue(m, 'phone', policy.maskStyle) : m);
  }
  return out;
}

/** Field-name based redaction for export rows / log objects. */
const FIELD_KEYS: Record<PiiField, string[]> = {
  phone: ['phone', 'phonee164', 'contactphonenumber', 'fromnumber', 'tonumber',
    'sendernumber', 'receivernumber', 'destination', 'normalizedphone'],
  email: ['email', 'fromemail'],
  contact_name: ['contactname', 'contactrecipientname'],
  business_name: ['businessname', 'companyname'],
  address: ['address'],
};

function fieldForKey(key: string): PiiField | null {
  const normalized = key.toLowerCase().replace(/[^a-z]/g, '');
  for (const field of PII_FIELDS) {
    if (FIELD_KEYS[field].includes(normalized)) return field;
  }
  return null;
}

export function redactRecord<T extends Record<string, unknown>>(
  record: T,
  policy: EffectivePiiPolicy,
  surface: 'logs' | 'exports' | 'prompts'
): T {
  const applies =
    surface === 'logs' ? policy.applyToLogs
    : surface === 'exports' ? policy.applyToExports
    : policy.applyToPrompts;
  if (!applies || !policy.isActive) return { ...record };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const field = fieldForKey(key);
    if (field && policy.fields.includes(field) && typeof value === 'string' && value) {
      out[key] = maskValue(value, field, policy.maskStyle);
    } else if (typeof value === 'string') {
      out[key] = redactText(value, policy);
    } else if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
      out[key] = redactRecord(value as Record<string, unknown>, policy, surface);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

/** Deep-redact an arbitrary log/audit payload (strings + sensitive keys). */
export function redactForLog(value: unknown, policy: EffectivePiiPolicy): unknown {
  if (!policy.applyToLogs || !policy.isActive) return value;
  if (typeof value === 'string') return redactText(value, policy);
  if (Array.isArray(value)) return value.map((v) => redactForLog(v, policy));
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return redactRecord(value as Record<string, unknown>, policy, 'logs');
  }
  return value;
}

