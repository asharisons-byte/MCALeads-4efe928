/**
 * Sender identity registry (Sprint 2, MCA-014).
 *
 * A sender number may only send when registered for the organisation with
 * verification_status='verified' for that channel. Toll-free numbers need
 * toll-free verification; 10DLC numbers need brand+campaign registration.
 * The registry fixes the Sprint 1-era mislabel (toll-free shown as 10DLC)
 * by deriving type from the number itself and rejecting mismatches.
 *
 * Bootstrap: SENDER_REGISTRY_BOOTSTRAP env (JSON array) or the legacy
 * TELNYX_FROM_NUMBER + TELNYX_MESSAGING_PROFILE_ID pair can seed a verified
 * toll-free sender for org 1 in single-tenant deployments — explicit env
 * opt-in only (SENDER_REGISTRY_ENFORCE=false disables enforcement for
 * local dev; production default is enforce).
 */

export type SenderType = 'toll_free' | '10dlc' | 'short_code' | 'local';
export type SenderChannel = 'sms' | 'voice' | 'both';
export type VerificationStatus = 'unverified' | 'pending' | 'verified' | 'rejected' | 'suspended';

export interface SenderIdentity {
  id?: number;
  organizationId: number;
  phoneE164: string;
  senderType: SenderType;
  channel: SenderChannel;
  verificationStatus: VerificationStatus;
  provider: string;
  messagingProfileId?: string | null;
  brandId?: string | null;
  campaignId?: string | null;
  verifiedAt?: Date | null;
  notes?: string | null;
  /** Provider verification reference (e.g. Telnyx toll-free verification id). */
  proofReference?: string | null;
  /** Admin who attested the current verification status (MCA-030). */
  attestedBy?: string | null;
  attestedAt?: Date | null;
  /** Evidence note supplied with the attested status change. */
  evidenceNote?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const TOLL_FREE_AREA_CODES = new Set(['800', '833', '844', '855', '866', '877', '888']);

export function normalizeE164(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (String(phone).trim().startsWith('+') && digits.length >= 8 && digits.length <= 15) {
    return `+${digits}`;
  }
  return null;
}

/** Derive sender type from the number; null when not a US sender shape. */
export function deriveSenderType(phoneE164: string): SenderType | null {
  const digits = phoneE164.replace(/\D/g, '');
  if (digits.length <= 6) return 'short_code';
  if (digits.length === 11 && digits.startsWith('1')) {
    const area = digits.slice(1, 4);
    return TOLL_FREE_AREA_CODES.has(area) ? 'toll_free' : '10dlc';
  }
  return null;
}

export interface SenderCheckResult {
  allowed: boolean;
  code: string;
  reason: string;
  sender?: SenderIdentity;
}

export function evaluateSender(
  senders: SenderIdentity[],
  params: { organizationId: number; fromNumber: string; channel: 'sms' | 'voice' }
): SenderCheckResult {
  const from = normalizeE164(params.fromNumber);
  if (!from) {
    return { allowed: false, code: 'SENDER_INVALID', reason: `Sender number ${params.fromNumber} is not valid E.164` };
  }
  const match = senders.find(
    (s) =>
      s.organizationId === params.organizationId &&
      normalizeE164(s.phoneE164) === from &&
      (s.channel === params.channel || s.channel === 'both')
  );
  if (!match) {
    return {
      allowed: false,
      code: 'SENDER_NOT_REGISTERED',
      reason: `Sender ${from} is not registered for this organisation/${params.channel}; unverified senders cannot send`,
    };
  }
  const derived = deriveSenderType(from);
  if (derived && match.senderType !== derived && match.senderType !== 'local') {
    return {
      allowed: false,
      code: 'SENDER_TYPE_MISMATCH',
      reason: `Sender ${from} registered as ${match.senderType} but number is ${derived}; correct the registry`,
      sender: match,
    };
  }
  if (match.verificationStatus !== 'verified') {
    return {
      allowed: false,
      code: 'SENDER_NOT_VERIFIED',
      reason: `Sender ${from} verification status is ${match.verificationStatus}; only verified senders may send`,
      sender: match,
    };
  }
  if (match.senderType === '10dlc' && params.channel === 'sms' && (!match.brandId || !match.campaignId)) {
    return {
      allowed: false,
      code: 'SENDER_10DLC_INCOMPLETE',
      reason: `10DLC sender ${from} lacks brand/campaign registration`,
      sender: match,
    };
  }
  return { allowed: true, code: 'OK', reason: 'Sender verified', sender: match };
}

export function senderRegistryEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SENDER_REGISTRY_ENFORCE === 'true') return true;
  if (env.SENDER_REGISTRY_ENFORCE === 'false') return false;
  // Enforced in production by default; dev/test opt in explicitly so
  // existing suites do not depend on registry seed data.
  return env.NODE_ENV === 'production';
}

/**
 * Explicit env bootstrap for single-tenant deployments: when
 * TELNYX_FROM_NUMBER + TELNYX_MESSAGING_PROFILE_ID are configured, treat
 * that number as a verified sender of its derived type for org 1.
 * Returns [] unless both are set — never invents verification silently
 * for other orgs/numbers.
 */
export function bootstrapSendersFromEnv(env: NodeJS.ProcessEnv = process.env): SenderIdentity[] {
  const from = normalizeE164(env.TELNYX_FROM_NUMBER);
  if (!from || !env.TELNYX_MESSAGING_PROFILE_ID) return [];
  const type = deriveSenderType(from);
  if (!type) return [];
  return [
    {
      organizationId: 1,
      phoneE164: from,
      senderType: type,
      channel: 'both',
      verificationStatus: 'verified',
      provider: 'Telnyx',
      messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID,
      brandId: env.TELNYX_10DLC_BRAND_ID || null,
      campaignId: env.TELNYX_10DLC_CAMPAIGN_ID || null,
    },
  ];
}
