import { createHash } from 'crypto';
import {
  getAuthoritativeFromNumber,
  getAuthoritativeMessagingProfileId,
} from '../config/telnyxConfig.js';

export interface SendTelnyxSmsParams {
  apiKey: string;
  to: string;
  text: string;
  preferredFromNumber?: string;
  preferredMessagingProfileId?: string;
  envFromNumber?: string;
  envMessagingProfileId?: string;
  fetchImpl?: typeof fetch;
}

export interface SendTelnyxSmsResult {
  ok: boolean;
  httpStatus: number;
  providerMessageId?: string;
  fromNumber: string;
  messagingProfileId?: string;
  autoResolved: boolean;
  errorDetail?: string;
  telnyxErrorCode?: string;
  accountId?: string;
  rawError?: any;
}

interface CachedSenderConfig {
  fromNumber: string;
  messagingProfileId?: string;
  expiresAt: number;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const senderCacheByKeyHash = new Map<string, CachedSenderConfig>();

function hashApiKey(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex');
}

export function clearTelnyxSmsSenderCache(): void {
  senderCacheByKeyHash.clear();
}

export function normalizeE164Phone(phone?: string): string | null {
  const raw = String(phone || '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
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

function extractAccountIdFromDetail(detail: string): string | undefined {
  const match = detail.match(/account\s+['"]([0-9a-f-]{8,})['"]/i);
  return match?.[1];
}

function isRecoverableAccountMismatch(status: number, errCode: string, detail: string): boolean {
  if (status !== 400 && status !== 403 && status !== 404 && status !== 422) {
    return false;
  }
  const normalizedCode = String(errCode || '').trim();
  if (['10010', '10009', '10011', '40300', '40310', '40001', '40002', '40003'].includes(normalizedCode)) {
    return true;
  }
  return /not associated with the account|messaging.?profile|does not belong|invalid.*from|not authorized to send/i.test(
    detail
  );
}

interface TelnyxPhoneNumberRecord {
  phone_number?: string;
  status?: string;
  messaging_profile_id?: string | null;
  messaging_profile_name?: string | null;
  features?: Array<{ name?: string } | string>;
}

interface TelnyxMessagingProfileRecord {
  id?: string;
  name?: string;
  enabled?: boolean;
}

async function discoverTelnyxAccountSender(
  apiKey: string,
  fetchFn: typeof fetch,
  envFromNumber?: string,
  envMessagingProfileId?: string
): Promise<{
  fromNumber?: string;
  messagingProfileId?: string;
  ownedNumbers: string[];
}> {
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  const [numbersRes, profilesRes] = await Promise.all([
    fetchFn('https://api.telnyx.com/v2/phone_numbers?page[size]=50', { headers }).catch(() => null),
    fetchFn('https://api.telnyx.com/v2/messaging_profiles?page[size]=20', { headers }).catch(() => null),
  ]);

  let numbers: TelnyxPhoneNumberRecord[] = [];
  if (numbersRes && numbersRes.ok) {
    const parsed = await safeParseTelnyxJson(numbersRes);
    if (Array.isArray(parsed.json?.data)) {
      numbers = parsed.json.data;
    }
  }

  let profiles: TelnyxMessagingProfileRecord[] = [];
  if (profilesRes && profilesRes.ok) {
    const parsed = await safeParseTelnyxJson(profilesRes);
    if (Array.isArray(parsed.json?.data)) {
      profiles = parsed.json.data;
    }
  }

  const enabledProfiles = profiles.filter((p) => p?.id && p.enabled !== false);
  const validProfileIds = new Set(enabledProfiles.map((p) => String(p.id)));
  const activeNumbers = numbers.filter(
    (n) => n?.phone_number && (!n.status || String(n.status).toLowerCase() === 'active')
  );
  const candidatePool = activeNumbers.length > 0 ? activeNumbers : numbers.filter((n) => Boolean(n?.phone_number));
  const ownedNumbers = candidatePool
    .map((n) => normalizeE164Phone(n.phone_number) || String(n.phone_number || '').trim())
    .filter(Boolean);

  if (candidatePool.length === 0) {
    return { ownedNumbers };
  }

  const normalizedEnvFrom = normalizeE164Phone(envFromNumber);
  const envMatched = normalizedEnvFrom
    ? candidatePool.find((n) => normalizeE164Phone(n.phone_number) === normalizedEnvFrom)
    : undefined;

  const hasSmsFeature = (n: TelnyxPhoneNumberRecord): boolean => {
    if (!Array.isArray(n.features)) return false;
    return n.features.some((f) => {
      const name = typeof f === 'string' ? f : f?.name || '';
      return name.toLowerCase().includes('sms') || name.toLowerCase().includes('mms');
    });
  };

  const chosen =
    envMatched ||
    candidatePool.find((n) => Boolean(n.messaging_profile_id) && hasSmsFeature(n)) ||
    candidatePool.find((n) => Boolean(n.messaging_profile_id)) ||
    candidatePool.find((n) => hasSmsFeature(n)) ||
    candidatePool[0];

  const chosenFrom = normalizeE164Phone(chosen.phone_number) || String(chosen.phone_number || '').trim();

  let chosenProfileId: string | undefined;
  if (chosen.messaging_profile_id && (validProfileIds.size === 0 || validProfileIds.has(chosen.messaging_profile_id))) {
    chosenProfileId = chosen.messaging_profile_id;
  } else if (envMessagingProfileId && validProfileIds.has(envMessagingProfileId.trim())) {
    chosenProfileId = envMessagingProfileId.trim();
  } else if (enabledProfiles.length > 0 && enabledProfiles[0].id) {
    chosenProfileId = String(enabledProfiles[0].id);
  }

  return {
    fromNumber: chosenFrom,
    messagingProfileId: chosenProfileId,
    ownedNumbers,
  };
}

async function postTelnyxMessage(
  apiKey: string,
  fetchFn: typeof fetch,
  payload: { from: string; to: string; text: string; messaging_profile_id?: string }
) {
  const body: Record<string, string> = {
    from: payload.from,
    to: payload.to,
    text: payload.text,
  };
  if (payload.messaging_profile_id) {
    body.messaging_profile_id = payload.messaging_profile_id;
  }

  const res = await fetchFn('https://api.telnyx.com/v2/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  const parsed = await safeParseTelnyxJson(res);
  return { res, data: parsed.json, rawText: parsed.text };
}

export async function sendTelnyxSmsWithAutoDiscovery(
  params: SendTelnyxSmsParams
): Promise<SendTelnyxSmsResult> {
  const fetchFn = params.fetchImpl || fetch;
  const normalizedTo = normalizeE164Phone(params.to);
  if (!normalizedTo) {
    return {
      ok: false,
      httpStatus: 400,
      fromNumber: params.preferredFromNumber || getAuthoritativeFromNumber(),
      autoResolved: false,
      errorDetail: `Invalid recipient phone number: "${params.to}". Expected a valid 10+ digit phone number.`,
    };
  }

  const keyHash = hashApiKey(params.apiKey);
  const now = Date.now();
  const cached = senderCacheByKeyHash.get(keyHash);
  const activeCache = cached && cached.expiresAt > now ? cached : undefined;

  const initialFrom =
    activeCache?.fromNumber || params.preferredFromNumber || getAuthoritativeFromNumber();
  const initialProfile =
    activeCache !== undefined
      ? activeCache.messagingProfileId
      : params.preferredMessagingProfileId ?? getAuthoritativeMessagingProfileId();

  const firstAttempt = await postTelnyxMessage(params.apiKey, fetchFn, {
    from: initialFrom,
    to: normalizedTo,
    text: params.text,
    messaging_profile_id: initialProfile,
  });

  if (firstAttempt.res.ok) {
    return {
      ok: true,
      httpStatus: firstAttempt.res.status,
      providerMessageId: firstAttempt.data?.data?.id,
      fromNumber: initialFrom,
      messagingProfileId: initialProfile,
      autoResolved: Boolean(activeCache),
    };
  }

  const firstErrObj = firstAttempt.data?.errors?.[0] || {};
  const firstCode = String(firstErrObj?.code || '');
  const firstDetail =
    firstErrObj?.detail ||
    firstErrObj?.title ||
    (firstAttempt.rawText && !firstAttempt.rawText.trim().startsWith('<')
      ? firstAttempt.rawText.slice(0, 300)
      : `Telnyx HTTP ${firstAttempt.res.status}`);
  const accountId = extractAccountIdFromDetail(firstDetail);

  // If cached config stopped working or default sender is on a different account, discover active sender from Telnyx
  if (isRecoverableAccountMismatch(firstAttempt.res.status, firstCode, firstDetail)) {
    senderCacheByKeyHash.delete(keyHash);

    const envFrom =
      params.envFromNumber ??
      process.env.TELNYX_FROM_NUMBER ??
      process.env.VITE_TELNYX_FROM_NUMBER;
    const envProfile =
      params.envMessagingProfileId ?? process.env.TELNYX_MESSAGING_PROFILE_ID;

    const discovered = await discoverTelnyxAccountSender(
      params.apiKey,
      fetchFn,
      envFrom,
      envProfile
    );

    if (
      discovered.fromNumber &&
      (discovered.fromNumber !== initialFrom ||
        discovered.messagingProfileId !== initialProfile)
    ) {
      const retryAttempt = await postTelnyxMessage(params.apiKey, fetchFn, {
        from: discovered.fromNumber,
        to: normalizedTo,
        text: params.text,
        messaging_profile_id: discovered.messagingProfileId,
      });

      if (retryAttempt.res.ok) {
        senderCacheByKeyHash.set(keyHash, {
          fromNumber: discovered.fromNumber,
          messagingProfileId: discovered.messagingProfileId,
          expiresAt: Date.now() + CACHE_TTL_MS,
        });
        console.log(
          `[SMS Send] Auto-resolved Telnyx sender ${discovered.fromNumber} (profile ${discovered.messagingProfileId || 'number-default'}) for configured TELNYX_API_KEY account.`
        );
        return {
          ok: true,
          httpStatus: retryAttempt.res.status,
          providerMessageId: retryAttempt.data?.data?.id,
          fromNumber: discovered.fromNumber,
          messagingProfileId: discovered.messagingProfileId,
          autoResolved: true,
        };
      }

      // If passing messaging_profile_id failed when the number already owns a profile, try without explicit profile
      if (discovered.messagingProfileId) {
        const retryWithoutProfile = await postTelnyxMessage(params.apiKey, fetchFn, {
          from: discovered.fromNumber,
          to: normalizedTo,
          text: params.text,
        });
        if (retryWithoutProfile.res.ok) {
          senderCacheByKeyHash.set(keyHash, {
            fromNumber: discovered.fromNumber,
            messagingProfileId: undefined,
            expiresAt: Date.now() + CACHE_TTL_MS,
          });
          console.log(
            `[SMS Send] Auto-resolved Telnyx sender ${discovered.fromNumber} (using number's linked profile).`
          );
          return {
            ok: true,
            httpStatus: retryWithoutProfile.res.status,
            providerMessageId: retryWithoutProfile.data?.data?.id,
            fromNumber: discovered.fromNumber,
            messagingProfileId: undefined,
            autoResolved: true,
          };
        }
      }

      const retryErrObj = retryAttempt.data?.errors?.[0] || {};
      const retryDetail =
        retryErrObj?.detail ||
        retryErrObj?.title ||
        `Telnyx HTTP ${retryAttempt.res.status}`;

      return {
        ok: false,
        httpStatus:
          retryAttempt.res.status >= 400 && retryAttempt.res.status < 500 ? 422 : 502,
        fromNumber: discovered.fromNumber,
        messagingProfileId: discovered.messagingProfileId,
        autoResolved: false,
        telnyxErrorCode: String(retryErrObj?.code || firstCode),
        accountId,
        rawError: retryAttempt.data,
        errorDetail: `Telnyx rejected SMS for account${accountId ? ` ${accountId}` : ''}. Tried configured number ${initialFrom} and account number ${discovered.fromNumber}: ${retryDetail}`,
      };
    }

    if (discovered.ownedNumbers.length === 0) {
      return {
        ok: false,
        httpStatus: 422,
        fromNumber: initialFrom,
        messagingProfileId: initialProfile,
        autoResolved: false,
        telnyxErrorCode: firstCode,
        accountId,
        rawError: firstAttempt.data,
        errorDetail: `Telnyx authorization failed: '${initialFrom}' is not associated with account${accountId ? ` '${accountId}'` : ''} for the configured TELNYX_API_KEY, and no active numbers were found on that account. Update TELNYX_API_KEY in Secrets to the account owning ${initialFrom}, or assign an SMS-enabled number to this account.`,
      };
    }

    return {
      ok: false,
      httpStatus: 422,
      fromNumber: initialFrom,
      messagingProfileId: initialProfile,
      autoResolved: false,
      telnyxErrorCode: firstCode,
      accountId,
      rawError: firstAttempt.data,
      errorDetail: `Telnyx authorization failed: '${initialFrom}' is not associated with account${accountId ? ` '${accountId}'` : ''} (account numbers: ${discovered.ownedNumbers.slice(0, 5).join(', ')}). ${firstDetail}`,
    };
  }

  return {
    ok: false,
    httpStatus:
      firstAttempt.res.status >= 400 && firstAttempt.res.status < 500 ? 422 : 502,
    fromNumber: initialFrom,
    messagingProfileId: initialProfile,
    autoResolved: false,
    telnyxErrorCode: firstCode,
    accountId,
    rawError: firstAttempt.data,
    errorDetail: firstDetail,
  };
}
