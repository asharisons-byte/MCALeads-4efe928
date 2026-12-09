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
  fromNumber?: string;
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
  const raw = String(phone || '').trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (raw.startsWith('+') && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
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
  if (
    ['10004', '10010', '10009', '10011', '40300', '40310', '40001', '40002', '40003'].includes(
      normalizedCode
    )
  ) {
    return true;
  }
  return /not associated with the account|messaging.?profile|does not belong|invalid.*(from|source)|source\s*number|not authorized to send|sender.*invalid/i.test(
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
  number_pool_settings?: any;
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
  candidates: Array<{ fromNumber: string; messagingProfileId?: string }>;
  enabledProfileIds: string[];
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
  const enabledProfileIds = enabledProfiles.map((p) => String(p.id));
  const validProfileIds = new Set(enabledProfileIds);

  // If phone_numbers list was empty or unavailable, check numbers attached to enabled messaging profiles
  if (numbers.length === 0 && enabledProfileIds.length > 0) {
    const profileNumberLists = await Promise.all(
      enabledProfileIds.slice(0, 5).map(async (pid) => {
        const res = await fetchFn(
          `https://api.telnyx.com/v2/messaging_profiles/${encodeURIComponent(pid)}/phone_numbers?page[size]=50`,
          { headers }
        ).catch(() => null);
        if (!res || !res.ok) return [] as TelnyxPhoneNumberRecord[];
        const parsed = await safeParseTelnyxJson(res);
        const rows = Array.isArray(parsed.json?.data) ? parsed.json.data : [];
        return rows.map((row: any) => ({
          ...row,
          messaging_profile_id: row?.messaging_profile_id || pid,
        }));
      })
    );
    numbers = profileNumberLists.flat();
  }

  const activeNumbers = numbers.filter(
    (n) => n?.phone_number && (!n.status || String(n.status).toLowerCase() === 'active')
  );
  const candidatePool =
    activeNumbers.length > 0 ? activeNumbers : numbers.filter((n) => Boolean(n?.phone_number));
  const ownedNumbers = Array.from(
    new Set(
      candidatePool
        .map((n) => normalizeE164Phone(n.phone_number) || String(n.phone_number || '').trim())
        .filter(Boolean)
    )
  );

  if (candidatePool.length === 0) {
    return { ownedNumbers, candidates: [], enabledProfileIds };
  }

  const normalizedEnvFrom = normalizeE164Phone(envFromNumber);

  const hasSmsFeature = (n: TelnyxPhoneNumberRecord): boolean => {
    if (!Array.isArray(n.features)) return false;
    return n.features.some((f) => {
      const name = typeof f === 'string' ? f : f?.name || '';
      return name.toLowerCase().includes('sms') || name.toLowerCase().includes('mms');
    });
  };

  const scoreRecord = (n: TelnyxPhoneNumberRecord): number => {
    const num = normalizeE164Phone(n.phone_number);
    let score = 0;
    if (normalizedEnvFrom && num === normalizedEnvFrom) score += 100;
    if (n.messaging_profile_id) score += 20;
    if (hasSmsFeature(n)) score += 10;
    if (!n.status || String(n.status).toLowerCase() === 'active') score += 5;
    return score;
  };

  const sortedPool = [...candidatePool].sort((a, b) => scoreRecord(b) - scoreRecord(a));
  const resolveProfileForRecord = (record: TelnyxPhoneNumberRecord): string | undefined => {
    if (
      record.messaging_profile_id &&
      (validProfileIds.size === 0 || validProfileIds.has(record.messaging_profile_id))
    ) {
      return record.messaging_profile_id;
    }
    if (envMessagingProfileId && validProfileIds.has(envMessagingProfileId.trim())) {
      return envMessagingProfileId.trim();
    }
    if (enabledProfileIds.length > 0) {
      return enabledProfileIds[0];
    }
    return undefined;
  };

  const candidates: Array<{ fromNumber: string; messagingProfileId?: string }> = sortedPool.flatMap(
    (rec) => {
      const fromNumber =
        normalizeE164Phone(rec.phone_number) || String(rec.phone_number || '').trim();
      if (!fromNumber) return [];
      return [
        {
          fromNumber,
          messagingProfileId: resolveProfileForRecord(rec),
        },
      ];
    }
  );

  const chosen = candidates[0];

  return {
    fromNumber: chosen?.fromNumber,
    messagingProfileId: chosen?.messagingProfileId,
    ownedNumbers,
    candidates,
    enabledProfileIds,
  };
}

async function postTelnyxMessage(
  apiKey: string,
  fetchFn: typeof fetch,
  payload: { from?: string; to: string; text: string; messaging_profile_id?: string }
) {
  const body: Record<string, string> = {
    to: payload.to,
    text: payload.text,
  };
  if (payload.from) {
    body.from = payload.from;
  }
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
      fromNumber:
        normalizeE164Phone(params.preferredFromNumber) || getAuthoritativeFromNumber(),
      autoResolved: false,
      errorDetail: `Invalid recipient phone number: "${params.to}". Expected a valid 10+ digit phone number.`,
    };
  }

  const keyHash = hashApiKey(params.apiKey);
  const now = Date.now();
  const cached = senderCacheByKeyHash.get(keyHash);
  const activeCache = cached && cached.expiresAt > now ? cached : undefined;

  const fallbackFrom = getAuthoritativeFromNumber();
  const rawInitialFrom = activeCache
    ? activeCache.fromNumber
    : params.preferredFromNumber || fallbackFrom;
  const initialFrom = activeCache
    ? activeCache.fromNumber
      ? normalizeE164Phone(activeCache.fromNumber) || activeCache.fromNumber
      : undefined
    : normalizeE164Phone(rawInitialFrom) || fallbackFrom;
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
    const resolvedFrom =
      firstAttempt.data?.data?.from?.phone_number || initialFrom || fallbackFrom;
    return {
      ok: true,
      httpStatus: firstAttempt.res.status,
      providerMessageId: firstAttempt.data?.data?.id,
      fromNumber: resolvedFrom,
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
  const effectiveInitialFrom = initialFrom || fallbackFrom;

  // If cached config stopped working or default sender/profile is invalid or belongs to another account, try safe fallbacks
  if (isRecoverableAccountMismatch(firstAttempt.res.status, firstCode, firstDetail)) {
    senderCacheByKeyHash.delete(keyHash);

    const envFromRaw =
      params.envFromNumber ??
      process.env.TELNYX_FROM_NUMBER ??
      process.env.VITE_TELNYX_FROM_NUMBER;
    const envFromNormalized = normalizeE164Phone(envFromRaw);
    const envProfileRaw =
      params.envMessagingProfileId ?? process.env.TELNYX_MESSAGING_PROFILE_ID;
    const envProfile = envProfileRaw && envProfileRaw.trim() ? envProfileRaw.trim() : undefined;

    const triedKeys = new Set<string>([`${initialFrom || ''}|${initialProfile || ''}`]);
    const candidates: Array<{ fromNumber?: string; messagingProfileId?: string; source: string }> = [];
    const enqueueCandidate = (
      fromNumber: string | null | undefined,
      messagingProfileId: string | undefined,
      source: string
    ) => {
      const normalizedFrom = fromNumber ? normalizeE164Phone(fromNumber) || fromNumber : undefined;
      if (!normalizedFrom && !messagingProfileId) return;
      const key = `${normalizedFrom || ''}|${messagingProfileId || ''}`;
      if (triedKeys.has(key)) return;
      triedKeys.add(key);
      candidates.push({ fromNumber: normalizedFrom, messagingProfileId, source });
    };

    const isProfileOnlyError =
      /messaging.?profile/i.test(firstDetail) && !/not associated with the account/i.test(firstDetail);

    // 1. If the error looks profile-specific, immediately try the same number without explicit messaging_profile_id
    if (isProfileOnlyError && initialFrom && initialProfile) {
      enqueueCandidate(initialFrom, undefined, 'number-default-profile');
    }

    // 2. Discover all owned numbers & profiles from Telnyx account API
    const discovered = await discoverTelnyxAccountSender(
      params.apiKey,
      fetchFn,
      envFromRaw,
      envProfile
    );

    for (const disc of discovered.candidates) {
      enqueueCandidate(disc.fromNumber, disc.messagingProfileId, 'discovered-account-sender');
      if (disc.messagingProfileId) {
        enqueueCandidate(disc.fromNumber, undefined, 'discovered-sender-number-profile');
      }
      for (const profileId of discovered.enabledProfileIds) {
        enqueueCandidate(disc.fromNumber, profileId, 'discovered-sender-alt-profile');
      }
    }

    // 3. Explicit envFromNumber fallback (covers API keys without phone_numbers:read scope)
    if (envFromNormalized) {
      if (envProfile) {
        enqueueCandidate(envFromNormalized, envProfile, 'env-from-with-profile');
      }
      enqueueCandidate(envFromNormalized, undefined, 'env-from-number-profile');
      for (const profileId of discovered.enabledProfileIds) {
        enqueueCandidate(envFromNormalized, profileId, 'env-from-discovered-profile');
      }
    }

    // 4. Retry initialFrom without explicit messaging_profile_id (or with discovered enabled profiles)
    if (initialFrom) {
      if (initialProfile) {
        enqueueCandidate(initialFrom, undefined, 'initial-from-number-profile');
      }
      for (const profileId of discovered.enabledProfileIds) {
        enqueueCandidate(initialFrom, profileId, 'initial-from-discovered-profile');
      }
    }

    // 5. Messaging Profile Number Pool fallback (no explicit `from` when profile manages its own sender pool)
    for (const profileId of discovered.enabledProfileIds) {
      enqueueCandidate(undefined, profileId, 'discovered-profile-number-pool');
    }
    if (envProfile) {
      enqueueCandidate(undefined, envProfile, 'env-profile-number-pool');
    }

    let lastFailure: {
      status: number;
      fromNumber: string;
      messagingProfileId?: string;
      errCode: string;
      detail: string;
      rawData: any;
    } | null = null;

    for (const candidate of candidates) {
      const attempt = await postTelnyxMessage(params.apiKey, fetchFn, {
        from: candidate.fromNumber,
        to: normalizedTo,
        text: params.text,
        messaging_profile_id: candidate.messagingProfileId,
      });

      if (attempt.res.ok) {
        const resolvedFrom =
          candidate.fromNumber ||
          attempt.data?.data?.from?.phone_number ||
          effectiveInitialFrom;
        senderCacheByKeyHash.set(keyHash, {
          fromNumber: candidate.fromNumber,
          messagingProfileId: candidate.messagingProfileId,
          expiresAt: Date.now() + CACHE_TTL_MS,
        });
        console.log(
          `[SMS Send] Auto-resolved Telnyx sender ${resolvedFrom} (${candidate.source}, profile ${candidate.messagingProfileId || 'number-default'}).`
        );
        return {
          ok: true,
          httpStatus: attempt.res.status,
          providerMessageId: attempt.data?.data?.id,
          fromNumber: resolvedFrom,
          messagingProfileId: candidate.messagingProfileId,
          autoResolved: true,
        };
      }

      const attemptErrObj = attempt.data?.errors?.[0] || {};
      lastFailure = {
        status: attempt.res.status,
        fromNumber: candidate.fromNumber || effectiveInitialFrom,
        messagingProfileId: candidate.messagingProfileId,
        errCode: String(attemptErrObj?.code || firstCode),
        detail:
          attemptErrObj?.detail ||
          attemptErrObj?.title ||
          `Telnyx HTTP ${attempt.res.status}`,
        rawData: attempt.data,
      };
    }

    if (lastFailure && discovered.fromNumber) {
      return {
        ok: false,
        httpStatus:
          lastFailure.status >= 400 && lastFailure.status < 500 ? 422 : 502,
        fromNumber: lastFailure.fromNumber,
        messagingProfileId: lastFailure.messagingProfileId,
        autoResolved: false,
        telnyxErrorCode: lastFailure.errCode,
        accountId,
        rawError: lastFailure.rawData,
        errorDetail: `Telnyx rejected SMS for account${accountId ? ` ${accountId}` : ''}. Tried configured number ${effectiveInitialFrom} and account number ${discovered.fromNumber}: ${lastFailure.detail}`,
      };
    }

    if (discovered.ownedNumbers.length === 0) {
      return {
        ok: false,
        httpStatus: 422,
        fromNumber: effectiveInitialFrom,
        messagingProfileId: initialProfile,
        autoResolved: false,
        telnyxErrorCode: firstCode,
        accountId,
        rawError: firstAttempt.data,
        errorDetail: `Telnyx authorization failed (${firstDetail}, code ${firstCode}): '${effectiveInitialFrom}' is not associated with account${accountId ? ` '${accountId}'` : ''} for the configured TELNYX_API_KEY, and no active numbers were found on that account. Update TELNYX_API_KEY or TELNYX_FROM_NUMBER in environment variables to match an active SMS-enabled Telnyx number.`,
      };
    }

    return {
      ok: false,
      httpStatus: 422,
      fromNumber: effectiveInitialFrom,
      messagingProfileId: initialProfile,
      autoResolved: false,
      telnyxErrorCode: firstCode,
      accountId,
      rawError: firstAttempt.data,
      errorDetail: `Telnyx rejected sender '${effectiveInitialFrom}' (code ${firstCode}${accountId ? `, account '${accountId}'` : ''}; account numbers: ${discovered.ownedNumbers.slice(0, 5).join(', ')}). ${firstDetail}`,
    };
  }

  return {
    ok: false,
    httpStatus:
      firstAttempt.res.status >= 400 && firstAttempt.res.status < 500 ? 422 : 502,
    fromNumber: effectiveInitialFrom,
    messagingProfileId: initialProfile,
    autoResolved: false,
    telnyxErrorCode: firstCode,
    accountId,
    rawError: firstAttempt.data,
    errorDetail: firstDetail,
  };
}
