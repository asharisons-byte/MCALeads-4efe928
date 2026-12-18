/**
 * Telnyx configuration — environment-driven, fail closed.
 *
 * Sprint 1 P0 (batch 3): no production identity is hardcoded. Every Telnyx
 * identifier (from-number, messaging profile, SIP connection/username, voice
 * application/profile) comes from environment variables. When a value is not
 * configured the getters return null and callers must treat the feature as
 * unavailable — never fall back to a production default. This keeps staging
 * physically unable to send from the production number/profile.
 *
 * Required env (set per environment in Vercel):
 * - TELNYX_FROM_NUMBER (or VITE_TELNYX_FROM_NUMBER for client display)
 * - TELNYX_MESSAGING_PROFILE_ID
 * - TELNYX_CONNECTION_ID, TELNYX_SIP_USERNAME (or TELNYX_WEBRTC_SIP_USERNAME)
 * - TELNYX_VOICE_API_APPLICATION_ID (or TELNYX_VOICE_APPLICATION_ID)
 * - TELNYX_OUTBOUND_VOICE_PROFILE
 */

const PLACEHOLDER_NUMBERS = [
  '+15035550199',
  '15035550199',
  '(503) 555-0199',
  '503-555-0199',
] as const;

export const DEPRECATED_TELNYX = {
  OLD_NUMBERS: [
    '+14052853816',
    '+15035550199',
    '14052853816',
    '15035550199',
    '(405) 285-3816',
    '(503) 555-0199',
    '503-555-0199',
    '405-285-3816',
  ],
  OLD_CONNECTIONS: ['3050571859167806808', '3080159476620199847'],
  OLD_SIP_USERNAMES: ['usermarketingcharmagency24446'],
} as const;

/**
 * Returns safe environment variable value across Node (process.env) and Browser (import.meta.env).
 */
function getEnv(key: string): string | undefined {
  if (typeof process !== 'undefined' && process?.env && process.env[key]) {
    return process.env[key];
  }
  try {
    const meta = (import.meta as any)?.env;
    if (meta && meta[key]) return meta[key];
  } catch (_) {
    // browser or bundler environment where import.meta might be unavailable
  }
  return undefined;
}

function stripWrappingQuotes(value: string): string {
  return value.trim().replace(/^['"]+|['"]+$/g, '').trim();
}

export function normalizeTelnyxPhoneE164(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = stripWrappingQuotes(raw);
  if (!cleaned) return null;
  const digits = cleaned.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (cleaned.startsWith('+') && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

function isPlaceholderOrDeprecatedPhone(raw: string, normalized: string | null): boolean {
  if (PLACEHOLDER_NUMBERS.includes(raw as any)) return true;
  if (normalized && PLACEHOLDER_NUMBERS.includes(normalized as any)) return true;
  if (DEPRECATED_TELNYX.OLD_NUMBERS.includes(raw as any)) return true;
  if (normalized && DEPRECATED_TELNYX.OLD_NUMBERS.includes(normalized as any)) return true;
  const digits = (normalized || raw).replace(/\D/g, '');
  if (digits.endsWith('5550199') || digits === '15035550199' || digits === '5035550199') {
    return true;
  }
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  return DEPRECATED_TELNYX.OLD_NUMBERS.some((oldNum) => {
    const oldDigits = String(oldNum).replace(/\D/g, '');
    const oldLast10 = oldDigits.length >= 10 ? oldDigits.slice(-10) : oldDigits;
    return Boolean(oldLast10) && oldLast10 === last10;
  });
}

/**
 * Resolves the configured Telnyx Caller ID / SMS From Number from env.
 * Returns null when unconfigured, placeholder, or deprecated — callers must
 * fail closed (feature unavailable), never substitute a production number.
 */
export function getAuthoritativeFromNumber(): string | null {
  const envVal = getEnv('TELNYX_FROM_NUMBER') || getEnv('VITE_TELNYX_FROM_NUMBER');
  if (!envVal) return null;
  const cleaned = stripWrappingQuotes(envVal);
  const normalized = normalizeTelnyxPhoneE164(cleaned);
  if (!normalized || isPlaceholderOrDeprecatedPhone(cleaned, normalized)) return null;
  return normalized;
}

/**
 * Resolves the configured Telnyx WebRTC SIP Connection ID from env.
 * Returns null when unconfigured or deprecated.
 */
export function getAuthoritativeConnectionId(): string | null {
  const envVal = getEnv('TELNYX_CONNECTION_ID');
  if (!envVal) return null;
  const cleaned = stripWrappingQuotes(envVal);
  if (!cleaned || DEPRECATED_TELNYX.OLD_CONNECTIONS.includes(cleaned as any)) return null;
  return cleaned;
}

/**
 * Resolves the configured WebRTC SIP Username from env.
 * Returns null when unconfigured or deprecated.
 */
export function getAuthoritativeSipUsername(): string | null {
  const envVal = getEnv('TELNYX_SIP_USERNAME') || getEnv('TELNYX_WEBRTC_SIP_USERNAME');
  if (!envVal) return null;
  const cleaned = stripWrappingQuotes(envVal);
  if (!cleaned || DEPRECATED_TELNYX.OLD_SIP_USERNAMES.includes(cleaned as any)) return null;
  return cleaned;
}

/**
 * Resolves the configured Telnyx Messaging Profile ID from env.
 * Returns null when unconfigured.
 */
export function getAuthoritativeMessagingProfileId(): string | null {
  const envVal = getEnv('TELNYX_MESSAGING_PROFILE_ID');
  const cleaned = envVal ? stripWrappingQuotes(envVal) : '';
  return cleaned || null;
}

/**
 * Resolves the configured Telnyx Voice API Application ID from env.
 * Supports both TELNYX_VOICE_API_APPLICATION_ID and TELNYX_VOICE_APPLICATION_ID.
 * Returns null when unconfigured.
 */
export function getAuthoritativeVoiceApiAppId(): string | null {
  const envVal =
    getEnv('TELNYX_VOICE_API_APPLICATION_ID') || getEnv('TELNYX_VOICE_APPLICATION_ID');
  const cleaned = envVal ? stripWrappingQuotes(envVal) : '';
  return cleaned || null;
}

/**
 * Resolves the configured Telnyx Outbound Voice Profile from env.
 * Returns null when unconfigured.
 */
export function getAuthoritativeOutboundVoiceProfile(): string | null {
  const envVal = getEnv('TELNYX_OUTBOUND_VOICE_PROFILE');
  return envVal && envVal.trim() ? envVal.trim() : null;
}

/**
 * Resolves the configured Telnyx WebRTC JWT Token (login_token).
 * Discards old connection IDs or invalid non-JWT tokens.
 */
export function getAuthoritativeWebRtcToken(): string | undefined {
  const envVal = getEnv('TELNYX_WEBRTC_TOKEN') || getEnv('TELNYX_LOGIN_TOKEN');
  if (!envVal) return undefined;
  const trimmed = envVal.trim();
  if (DEPRECATED_TELNYX.OLD_CONNECTIONS.includes(trimmed as any)) return undefined;
  const connectionId = getAuthoritativeConnectionId();
  if (connectionId && trimmed === connectionId) return undefined;
  if (trimmed.startsWith('eyJ') && trimmed.split('.').length === 3) {
    return trimmed;
  }
  return undefined;
}
