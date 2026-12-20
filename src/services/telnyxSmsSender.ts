import {
  getAuthoritativeFromNumber,
  getAuthoritativeMessagingProfileId,
} from '../config/telnyxConfig.js';

/** Allowlist is exactly the env-configured sender; empty when unconfigured. */
export function getAllowedSmsFromNumbers(): Set<string> {
  const configured = getAuthoritativeFromNumber();
  return new Set<string>(configured ? [configured] : []);
}
export const DEFAULT_TELNYX_TIMEOUT_MS = 15_000;

export interface SendTelnyxSmsParams {
  /**
   * MCA-039 per-tenant numbers: additional From numbers the caller has
   * already verified against the org's sender registry. Without this,
   * only the env-configured sender is authorised (unchanged behaviour).
   */
  authorizedFromNumbers?: string[];
  apiKey: string;
  to: string;
  text: string;
  preferredFromNumber?: string;
  preferredMessagingProfileId?: string;
  envFromNumber?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export type TelnyxSendOutcome = 'SENT' | 'FAILED' | 'UNKNOWN';

export interface SendTelnyxSmsResult {
  ok: boolean;
  outcome: TelnyxSendOutcome;
  httpStatus: number;
  providerMessageId?: string;
  fromNumber: string;
  messagingProfileId?: string;
  timedOut?: boolean;
  retryAfterMs?: number;
  errorDetail?: string;
  telnyxErrorCode?: string;
  sanitizedText?: string;
  warnings?: string[];
  rawError?: any;
}

const MIN_SEND_INTERVAL_PER_NUMBER_MS = 1000;
const MAX_SERVER_RETRY_AFTER_WAIT_MS = 20_000;
const senderThrottleQueue = new Map<string, Promise<void>>();
const senderNextAllowedAt = new Map<string, number>();

export function clearTelnyxSmsSenderCache(): void {
  senderThrottleQueue.clear();
  senderNextAllowedAt.clear();
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now()
): number | undefined {
  if (!headerValue) return undefined;
  const raw = String(headerValue).trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}

async function acquireSenderThrottleSlot(fromNumber?: string): Promise<void> {
  const key = normalizeE164Phone(fromNumber) || 'unconfigured-sender';
  const prev = senderThrottleQueue.get(key) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  senderThrottleQueue.set(key, gate);

  try {
    await prev;
    const now = Date.now();
    const nextAllowed = senderNextAllowedAt.get(key) || 0;
    const waitMs = Math.max(0, nextAllowed - now);
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    senderNextAllowedAt.set(key, Date.now() + MIN_SEND_INTERVAL_PER_NUMBER_MS);
  } finally {
    release();
  }
}

function recordSenderBackoff(fromNumber: string | undefined, status: number, retryAfterMs?: number): void {
  if (status !== 429 && status < 500) return;
  const key = normalizeE164Phone(fromNumber) || 'unconfigured-sender';
  const backoffMs =
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
      ? Math.min(Math.max(retryAfterMs, MIN_SEND_INTERVAL_PER_NUMBER_MS), MAX_SERVER_RETRY_AFTER_WAIT_MS)
      : MIN_SEND_INTERVAL_PER_NUMBER_MS;
  const targetTs = Date.now() + backoffMs;
  const current = senderNextAllowedAt.get(key) || 0;
  if (targetTs > current) {
    senderNextAllowedAt.set(key, targetTs);
  }
}

export function normalizeE164Phone(phone?: string): string | null {
  const raw = String(phone || '').trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (raw.startsWith('+') && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

// Standard GSM-7 basic + extended character sets plus LF/CR
const GSM7_ALLOWED_CHARS = new Set(
  Array.from(
    "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\x1BÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà" +
      '^{}\\[~]|€'
  )
);

export function sanitizeSmsBody(input: string): {
  text: string;
  warnings: string[];
  hasNonGsm: boolean;
  length: number;
} {
  const text = String(input || '')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .trim();

  const warnings: string[] = [];
  let hasNonGsm = false;
  for (const ch of text) {
    if (!GSM7_ALLOWED_CHARS.has(ch)) {
      hasNonGsm = true;
      break;
    }
  }

  if (hasNonGsm) {
    warnings.push('Message contains non-GSM characters and may incur UCS-2 segmentation.');
  }
  if (text.length > 160) {
    warnings.push(`Message length (${text.length} chars) exceeds 160 characters.`);
  }

  if (warnings.length > 0) {
    console.warn(`[SMS Sanitize] ${warnings.join(' ')}`);
  }

  return {
    text,
    warnings,
    hasNonGsm,
    length: text.length,
  };
}

export function resolveAndValidateSenderNumber(options?: {
  requestedFromNumber?: string;
  envFromNumber?: string;
  authorizedFromNumbers?: string[];
}): { ok: boolean; fromNumber: string; errorDetail?: string } {
  const authoritative = getAuthoritativeFromNumber();
  const extraAuthorized = (options?.authorizedFromNumbers || [])
    .map((n) => normalizeE164Phone(n))
    .filter(Boolean) as string[];

  if (!authoritative && extraAuthorized.length === 0) {
    return {
      ok: false,
      fromNumber: '',
      errorDetail:
        'SMS sender is not configured (TELNYX_FROM_NUMBER). Sending is unavailable in this environment.',
    };
  }
  const allowed = new Set<string>([
    ...(authoritative ? [authoritative] : []),
    ...extraAuthorized,
  ]);
  const fallbackFrom = authoritative || extraAuthorized[0];

  // An envFromNumber override is only honoured when it exactly matches the
  // configured sender; anything else (deprecated, placeholder, other number)
  // is rejected rather than silently substituted.
  if (options?.envFromNumber !== undefined && String(options.envFromNumber).trim()) {
    const normalizedEnv = normalizeE164Phone(options.envFromNumber);
    if (!normalizedEnv || !allowed.has(normalizedEnv)) {
      return {
        ok: false,
        fromNumber: fallbackFrom,
        errorDetail: `Configured sender override "${options.envFromNumber}" is not in the authorized SMS sender allowlist (${[...allowed].join(', ')}).`,
      };
    }
  }

  const trimmedRequested = options?.requestedFromNumber
    ? String(options.requestedFromNumber).trim().replace(/^['"]+|['"]+$/g, '').trim()
    : '';
  if (trimmedRequested) {
    const normalizedRequested = normalizeE164Phone(trimmedRequested);
    if (!normalizedRequested || !allowed.has(normalizedRequested)) {
      return {
        ok: false,
        fromNumber: fallbackFrom,
        errorDetail: `Sender number "${trimmedRequested}" is not in the authorized SMS sender allowlist (${[...allowed].join(', ')}).`,
      };
    }
    return { ok: true, fromNumber: normalizedRequested };
  }

  return { ok: true, fromNumber: fallbackFrom };
}

async function safeParseTelnyxJson(res: Response): Promise<{ json: any; text: string }> {
  const text = await res.text().catch(() => '');
  if (!text) return { json: {}, text: '' };
  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { json: {}, text };
  }
}

export async function sendTelnyxSms(params: SendTelnyxSmsParams): Promise<SendTelnyxSmsResult> {
  const fetchFn = params.fetchImpl || fetch;
  const senderCheck = resolveAndValidateSenderNumber({
    requestedFromNumber: params.preferredFromNumber,
    envFromNumber: params.envFromNumber,
    authorizedFromNumbers: params.authorizedFromNumbers,
  });

  if (!senderCheck.ok) {
    return {
      ok: false,
      outcome: 'FAILED',
      httpStatus: 400,
      fromNumber: senderCheck.fromNumber,
      telnyxErrorCode: 'INVALID_SENDER',
      errorDetail: senderCheck.errorDetail,
    };
  }

  const fromNumber = senderCheck.fromNumber;
  const messagingProfileId =
    params.preferredMessagingProfileId || getAuthoritativeMessagingProfileId() || undefined;

  const normalizedTo = normalizeE164Phone(params.to);
  if (!normalizedTo) {
    return {
      ok: false,
      outcome: 'FAILED',
      httpStatus: 400,
      fromNumber,
      messagingProfileId,
      errorDetail: `Invalid recipient phone number: "${params.to}". Expected a valid E.164 phone number.`,
    };
  }

  const sanitized = sanitizeSmsBody(params.text);
  if (!sanitized.text) {
    return {
      ok: false,
      outcome: 'FAILED',
      httpStatus: 400,
      fromNumber,
      messagingProfileId,
      sanitizedText: sanitized.text,
      warnings: sanitized.warnings,
      errorDetail: 'SMS content cannot be empty.',
    };
  }

  await acquireSenderThrottleSlot(fromNumber);

  const timeoutMs =
    typeof params.timeoutMs === 'number' && params.timeoutMs > 0
      ? params.timeoutMs
      : DEFAULT_TELNYX_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetchFn('https://api.telnyx.com/v2/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify({
        from: fromNumber,
        to: normalizedTo,
        text: sanitized.text,
        ...(messagingProfileId ? { messaging_profile_id: messagingProfileId } : {}),
        // Per-message delivery-receipt webhook (Telnyx messages API
        // webhook_url): without it receipts depend entirely on the
        // messaging profile webhook, and a profile with no webhook
        // leaves every message stuck at SENT with no delivery truth.
        ...(() => {
          const explicit = String(process.env.TELNYX_SMS_WEBHOOK_URL || '').trim();
          const base = String(process.env.APP_BASE_URL || '').trim().replace(/\/$/, '');
          const webhookUrl = explicit || (base ? `${base}/webhooks/telnyx/sms` : '');
          return webhookUrl
            ? { webhook_url: webhookUrl, use_profile_webhooks: true }
            : {};
        })(),
      }),
      signal: controller.signal,
    });
  } catch (err: any) {
    clearTimeout(timeoutHandle);
    const isAbort =
      err?.name === 'AbortError' ||
      /aborted|abort|timed?\s*out/i.test(String(err?.message || ''));
    return {
      ok: false,
      outcome: 'UNKNOWN',
      timedOut: isAbort,
      httpStatus: isAbort ? 408 : 502,
      fromNumber,
      messagingProfileId,
      sanitizedText: sanitized.text,
      warnings: sanitized.warnings,
      telnyxErrorCode: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
      errorDetail: isAbort
        ? `Telnyx SMS request timed out after ${timeoutMs}ms`
        : err?.message || 'Telnyx network failure',
    };
  } finally {
    clearTimeout(timeoutHandle);
  }

  const retryAfterMs =
    res.status === 429 || res.status >= 500
      ? parseRetryAfterMs(res.headers?.get?.('retry-after'))
      : undefined;
  recordSenderBackoff(fromNumber, res.status, retryAfterMs);

  const parsed = await safeParseTelnyxJson(res);
  const data = parsed.json;

  if (res.ok) {
    const providerMessageId = data?.data?.id ? String(data.data.id) : undefined;
    return {
      ok: true,
      outcome: 'SENT',
      httpStatus: res.status,
      providerMessageId,
      fromNumber: data?.data?.from?.phone_number || fromNumber,
      messagingProfileId,
      sanitizedText: sanitized.text,
      warnings: sanitized.warnings,
    };
  }

  const errObj = data?.errors?.[0] || {};
  const errCode = errObj?.code !== undefined && errObj?.code !== null ? String(errObj.code) : '';
  const detail =
    errObj?.detail ||
    errObj?.title ||
    (parsed.text && !parsed.text.trim().startsWith('<')
      ? parsed.text.slice(0, 300)
      : `Telnyx HTTP ${res.status}`);

  const isIndeterminate = res.status === 408 || res.status >= 500;
  return {
    ok: false,
    outcome: isIndeterminate ? 'UNKNOWN' : 'FAILED',
    timedOut: res.status === 408,
    httpStatus: res.status,
    fromNumber,
    messagingProfileId,
    retryAfterMs,
    telnyxErrorCode: errCode || (res.status === 408 ? 'TIMEOUT' : undefined),
    sanitizedText: sanitized.text,
    warnings: sanitized.warnings,
    rawError: data,
    errorDetail: detail,
  };
}

/**
 * MCA-019: provider status lookup for UNKNOWN outcomes. Telnyx
 * GET /v2/messages/{id} returns the message with per-recipient status.
 * Returns 'sent' | 'failed' | 'unknown' — 'unknown' (including 404 after
 * a timeout, network error, or unrecognised status) never authorises a
 * blind resend; the attempt stays UNKNOWN for operator resolution.
 */
export async function lookupTelnyxMessageStatus(params: {
  apiKey: string;
  providerMessageId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ outcome: 'sent' | 'failed' | 'unknown'; providerStatus: string | null; httpStatus: number }> {
  const fetchFn = params.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 10_000);
  try {
    const res = await fetchFn(
      `https://api.telnyx.com/v2/messages/${encodeURIComponent(params.providerMessageId)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${params.apiKey}` },
        signal: controller.signal,
      }
    );
    const parsed = await safeParseTelnyxJson(res);
    const recipients = parsed.json?.data?.to;
    const status = Array.isArray(recipients) && recipients[0]?.status
      ? String(recipients[0].status).toLowerCase()
      : null;
    if (!res.ok || !status) return { outcome: 'unknown', providerStatus: status, httpStatus: res.status };
    if (['sent', 'delivered', 'queued', 'sending'].includes(status)) {
      return { outcome: 'sent', providerStatus: status, httpStatus: res.status };
    }
    if (['failed', 'delivery_failed', 'undelivered'].includes(status)) {
      return { outcome: 'failed', providerStatus: status, httpStatus: res.status };
    }
    return { outcome: 'unknown', providerStatus: status, httpStatus: res.status };
  } catch {
    return { outcome: 'unknown', providerStatus: null, httpStatus: 0 };
  } finally {
    clearTimeout(timer);
  }
}
