/**
 * Phone/email verification flags + enrichment hooks (Sprint 4 batch B,
 * MCA-033).
 *
 * Honesty rules:
 * - Local checks are format/heuristics only. A locally valid value is
 *   'format_valid_unverified' — never 'verified'. No DNS/MX lookup, no
 *   carrier lookup and no deliverability claim is made locally.
 * - 'provider_verified' / 'provider_invalid' are written only from the
 *   response of an env-configured provider
 *   (LEAD_VERIFICATION_PROVIDER_URL + LEAD_VERIFICATION_PROVIDER_API_KEY,
 *   optional LEAD_VERIFICATION_PROVIDER_NAME). Without both URL and key
 *   the provider is not called and the status stays unverified.
 * - Enrichment is the same shape (LEAD_ENRICHMENT_PROVIDER_URL +
 *   LEAD_ENRICHMENT_PROVIDER_API_KEY): without a provider the result is
 *   status 'unavailable' with empty fields. Locally derived facts (from
 *   data already on the lead) are reported separately as `derived` and
 *   are never presented as enriched data.
 * - Provider failures fail closed: verification falls back to the local
 *   result with a 'provider_error' flag; enrichment records 'failed'
 *   with empty fields. Provider responses are whitelisted/sanitised.
 *
 * Provider contract (operator-configured HTTPS endpoint):
 *   Verification: POST {channel: 'phone'|'email', value, normalizedValue}
 *     -> {status: 'verified'|'invalid'|'unknown', details?: object}
 *   Enrichment:   POST {businessName, websiteDomain, city, stateRegion}
 *     -> {fields: {<whitelisted keys only>}}
 * The API key is sent as a Bearer token and is never logged or stored.
 */
import { getDbLeadById } from '../db/repository.js';
import { canUserAccessLead } from '../db/repositoryShared.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import {
  listLeadContactVerificationsForLead,
  listLeadEnrichmentsForLead,
  upsertLeadContactVerification,
  upsertLeadEnrichment,
  type ContactVerificationStatus,
  type LeadContactVerification,
  type LeadEnrichment,
} from '../db/leadManagementRepository.js';
import {
  normalizeEmailForDedup,
  normalizePhoneForDedup,
  normalizeWebsiteForDedup,
} from '../utils/leadDeduplication.js';
import { recordAudit } from './auditLog.js';
import {
  LeadManagementError,
  type LeadManagementActor,
  type LeadManagementCtx,
} from './leadManagementService.js';

export interface VerificationFlag {
  code: string;
  label: string;
}

export interface LocalVerification {
  channel: 'phone' | 'email';
  value: string | null;
  normalizedValue: string | null;
  status: ContactVerificationStatus;
  flags: VerificationFlag[];
  details: Record<string, unknown>;
}

const flag = (code: string, label: string): VerificationFlag => ({ code, label });

const TOLL_FREE_AREA_CODES = new Set([
  '800', '888', '877', '866', '855', '844', '833', '822',
]);
const PREMIUM_AREA_CODES = new Set(['900', '976']);

export function verifyPhoneLocal(raw: unknown): LocalVerification {
  const value = raw == null ? '' : String(raw).trim();
  if (!value) {
    return {
      channel: 'phone', value: null, normalizedValue: null, status: 'missing',
      flags: [flag('missing', 'No phone number on the lead')],
      details: { method: 'local_format' },
    };
  }
  const norm = normalizePhoneForDedup(value);
  const flags: VerificationFlag[] = [];
  if (!norm.valid) {
    if (norm.digits.length < 7) flags.push(flag('too_short', 'Fewer than 7 digits'));
    else if (norm.digits.length > 15) flags.push(flag('too_long', 'More than 15 digits'));
    else flags.push(flag('placeholder_or_invalid', 'Looks like a placeholder or invalid number'));
    return {
      channel: 'phone', value, normalizedValue: null, status: 'format_invalid',
      flags, details: { method: 'local_format', digits: norm.digits.length },
    };
  }
  const canonical = norm.canonical10;
  if (canonical) {
    const area = canonical.slice(0, 3);
    const exchange = canonical.slice(3, 6);
    const subscriber = canonical.slice(6);
    if (!/^[2-9]/.test(area)) flags.push(flag('invalid_area_code', 'Area code cannot start with 0/1'));
    if (!/^[2-9]/.test(exchange)) flags.push(flag('invalid_exchange', 'Exchange cannot start with 0/1'));
    if (area[1] === '1' && area[2] === '1') flags.push(flag('n11_area_code', 'N11 service code, not a business line'));
    if (TOLL_FREE_AREA_CODES.has(area)) flags.push(flag('toll_free', 'Toll-free number'));
    if (PREMIUM_AREA_CODES.has(area)) flags.push(flag('premium_rate', 'Premium-rate number'));
    if (exchange === '555' && subscriber >= '0100' && subscriber <= '0199') {
      flags.push(flag('fictional_555', '555-01xx fictional/reserved range'));
    }
    if (/^(\d)\1{9}$/.test(canonical)) flags.push(flag('repeated_digits', 'All digits repeated'));
  } else if (norm.digits.length === 7) {
    flags.push(flag('local_only', '7-digit local number without area code'));
  } else {
    flags.push(flag('international', 'Non-North-American format; not validated beyond length'));
  }
  const hardInvalid = flags.some((f) =>
    ['invalid_area_code', 'invalid_exchange', 'n11_area_code', 'fictional_555', 'repeated_digits'].includes(f.code)
  );
  return {
    channel: 'phone',
    value,
    normalizedValue: norm.e164,
    status: hardInvalid ? 'format_invalid' : 'format_valid_unverified',
    flags,
    details: {
      method: 'local_format',
      note: 'Format/heuristics only — line existence, carrier and reachability are not checked locally.',
    },
  };
}

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com',
  'throwawaymail.com', 'yopmail.com', 'sharklasers.com', 'getnada.com',
  'maildrop.cc', 'dispostable.com', 'fakeinbox.com', 'trashmail.com',
]);
const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com',
  'icloud.com', 'protonmail.com', 'gmx.com', 'mail.com', 'yandex.com',
]);
const ROLE_LOCAL_PARTS = new Set([
  'info', 'sales', 'support', 'admin', 'contact', 'office', 'hello',
  'enquiries', 'inquiries', 'service', 'billing', 'noreply', 'no-reply',
]);
const COMMON_DOMAIN_TYPOS: Record<string, string> = {
  'gmial.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gmail.co': 'gmail.com',
  'yahooo.com': 'yahoo.com', 'hotmial.com': 'hotmail.com',
  'outlok.com': 'outlook.com', 'iclod.com': 'icloud.com',
};

export function verifyEmailLocal(raw: unknown): LocalVerification {
  const value = raw == null ? '' : String(raw).trim();
  if (!value) {
    return {
      channel: 'email', value: null, normalizedValue: null, status: 'missing',
      flags: [flag('missing', 'No email address on the lead')],
      details: { method: 'local_format' },
    };
  }
  const normalized = normalizeEmailForDedup(value) || value.toLowerCase();
  const flags: VerificationFlag[] = [];
  const syntaxOk =
    /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized) &&
    !normalized.includes('..') &&
    normalized.length <= 254;
  if (!syntaxOk) {
    return {
      channel: 'email', value, normalizedValue: null, status: 'format_invalid',
      flags: [flag('invalid_syntax', 'Not a syntactically valid email address')],
      details: { method: 'local_format' },
    };
  }
  const [localPart, domain] = normalized.split('@');
  if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) {
    flags.push(flag('disposable_domain', 'Disposable/temporary email domain'));
  }
  if (FREE_EMAIL_DOMAINS.has(domain)) {
    flags.push(flag('free_provider', 'Free consumer email provider, not a business domain'));
  }
  if (ROLE_LOCAL_PARTS.has(localPart)) {
    flags.push(flag('role_account', 'Role account (info@/sales@/…) rather than a person'));
  }
  if (COMMON_DOMAIN_TYPOS[domain]) {
    flags.push(flag('possible_typo', `Domain looks like a typo of ${COMMON_DOMAIN_TYPOS[domain]}`));
  }
  if (/^(test|example|demo|sample|asdf|xxx)/.test(localPart) || domain === 'example.com') {
    flags.push(flag('placeholder', 'Looks like a placeholder address'));
  }
  const hardInvalid = flags.some((f) => f.code === 'placeholder');
  return {
    channel: 'email',
    value,
    normalizedValue: normalized,
    status: hardInvalid ? 'format_invalid' : 'format_valid_unverified',
    flags,
    details: {
      method: 'local_format',
      domain,
      note: 'Format/heuristics only — DNS/MX and mailbox existence are not checked locally.',
    },
  };
}

// ---------------------------------------------------------------------------
// Provider hooks (env-configured, fail-closed)
// ---------------------------------------------------------------------------

export interface ProviderConfig {
  name: string;
  url: string;
  apiKey: string;
}

export function verificationProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ProviderConfig | null {
  const url = String(env.LEAD_VERIFICATION_PROVIDER_URL || '').trim();
  const apiKey = String(env.LEAD_VERIFICATION_PROVIDER_API_KEY || '').trim();
  if (!url.startsWith('https://') || !apiKey) return null;
  return {
    name: String(env.LEAD_VERIFICATION_PROVIDER_NAME || 'configured-provider').trim(),
    url,
    apiKey,
  };
}

export function enrichmentProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ProviderConfig | null {
  const url = String(env.LEAD_ENRICHMENT_PROVIDER_URL || '').trim();
  const apiKey = String(env.LEAD_ENRICHMENT_PROVIDER_API_KEY || '').trim();
  if (!url.startsWith('https://') || !apiKey) return null;
  return {
    name: String(env.LEAD_ENRICHMENT_PROVIDER_NAME || 'configured-provider').trim(),
    url,
    apiKey,
  };
}

export type FetchFn = typeof fetch;

async function postProvider(
  provider: ProviderConfig,
  payload: Record<string, unknown>,
  fetchFn: FetchFn,
  timeoutMs = 5000
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(provider.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Provider responded HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Keep only small, plain provider detail values; never echo secrets. */
function sanitiseDetails(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 20)) {
    if (/key|secret|token|password/i.test(key)) continue;
    if (['string', 'number', 'boolean'].includes(typeof value)) {
      out[key] = typeof value === 'string' ? value.slice(0, 200) : value;
    }
  }
  return out;
}

export const ENRICHMENT_FIELD_WHITELIST = [
  'industry', 'employeeCount', 'employeeRange', 'foundedYear', 'revenueRange',
  'linkedinUrl', 'facebookUrl', 'instagramUrl', 'twitterUrl', 'description',
  'technologies', 'serviceArea', 'businessHours', 'rating', 'reviewCount',
] as const;

function sanitiseEnrichmentFields(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const key of ENRICHMENT_FIELD_WHITELIST) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      out[key] = value.slice(0, 20).map((v) => String(v).slice(0, 200));
    } else if (['string', 'number', 'boolean'].includes(typeof value)) {
      out[key] = typeof value === 'string' ? value.slice(0, 500) : value;
    }
  }
  return out;
}

/** Facts derived from data already on the lead — labelled, not enrichment. */
export function deriveLeadFacts(lead: any): Record<string, unknown> {
  const website = normalizeWebsiteForDedup(lead?.website);
  const email = normalizeEmailForDedup(lead?.email);
  const emailDomain = email && email.includes('@') ? email.split('@')[1] : null;
  return {
    websiteDomain: website.valid ? website.host : null,
    emailDomain,
    emailDomainMatchesWebsite:
      website.valid && emailDomain ? emailDomain === website.host : null,
    hasPhone: Boolean(String(lead?.phone || lead?.phoneE164 || '').trim()),
    hasEmail: Boolean(email),
    hasWebsite: website.valid,
    city: lead?.city ?? null,
    stateRegion: lead?.stateRegion ?? lead?.state ?? null,
  };
}

// ---------------------------------------------------------------------------
// Service (org-scoped, audited; routes add RBAC + plan gate)
// ---------------------------------------------------------------------------

function audit(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  action: string,
  resourceId: string,
  newData?: unknown
) {
  return recordAudit(getAuditStore(), {
    organizationId,
    userId: actor.userId,
    actorEmail: actor.email,
    actorRole: actor.role,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    action,
    resourceType: 'lead',
    resourceId,
    ...(newData !== undefined ? { newData } : {}),
  });
}

async function requireVisibleLeadRow(
  organizationId: number,
  actor: LeadManagementActor,
  leadIdentifier: string | number
): Promise<any> {
  const row = await getDbLeadById(leadIdentifier);
  if (
    !row ||
    row.deletedAt ||
    !canUserAccessLead(
      { id: actor.userId, role: actor.role, organizationId },
      { assignedUserId: row.assignedUserId, organizationId: row.organizationId, deletedAt: row.deletedAt }
    )
  ) {
    throw new LeadManagementError('NOT_FOUND', 404, 'Lead not found in this organisation');
  }
  return row;
}

function publicVerification(v: LeadContactVerification) {
  return {
    id: v.id, leadId: v.leadId, channel: v.channel, value: v.value,
    normalizedValue: v.normalizedValue, status: v.status, method: v.method,
    provider: v.provider, flags: v.flags ?? [], details: v.details ?? {},
    checkedAt: v.checkedAt ? new Date(v.checkedAt).toISOString() : null,
    verified: v.status === 'provider_verified',
  };
}

function publicEnrichment(e: LeadEnrichment) {
  return {
    id: e.id, leadId: e.leadId, provider: e.provider, status: e.status,
    fields: e.fields ?? {}, derived: e.derived ?? {}, error: e.error,
    checkedAt: e.checkedAt ? new Date(e.checkedAt).toISOString() : null,
  };
}

export async function getLeadVerification(
  organizationId: number,
  actor: LeadManagementActor,
  leadIdentifier: string | number
) {
  const lead = await requireVisibleLeadRow(organizationId, actor, leadIdentifier);
  let verifications: LeadContactVerification[] = [];
  let enrichments: LeadEnrichment[] = [];
  let storeAvailable = true;
  try {
    [verifications, enrichments] = await Promise.all([
      listLeadContactVerificationsForLead(organizationId, Number(lead.id)),
      listLeadEnrichmentsForLead(organizationId, Number(lead.id)),
    ]);
  } catch (err: any) {
    if (err?.code !== 'LEAD_MANAGEMENT_STORE_UNAVAILABLE') throw err;
    storeAvailable = false;
  }
  return {
    leadId: Number(lead.id),
    storeAvailable,
    verifications: verifications.map(publicVerification),
    enrichments: enrichments.map(publicEnrichment),
    providerConfigured: {
      verification: Boolean(verificationProviderFromEnv()),
      enrichment: Boolean(enrichmentProviderFromEnv()),
    },
    note:
      'Local checks are format/heuristics only and stay unverified; ' +
      'provider_verified is set only from a configured provider response.',
  };
}

export interface VerificationRunOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: FetchFn;
  /** Skip the audit entry (bulk import path audits the run instead). */
  skipAudit?: boolean;
}

/**
 * Run local (+ provider when configured) verification for one lead and
 * persist the flags. Used by the API and by async import when the
 * verifyContacts option is set.
 */
export async function runLeadVerification(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  leadIdentifier: string | number,
  opts: VerificationRunOptions = {}
) {
  const lead = await requireVisibleLeadRow(organizationId, actor, leadIdentifier);
  const provider = verificationProviderFromEnv(opts.env ?? process.env);
  const fetchFn = opts.fetchFn ?? fetch;
  const locals: LocalVerification[] = [
    verifyPhoneLocal(lead.phoneE164 || lead.phone),
    verifyEmailLocal(lead.email),
  ];
  const saved: LeadContactVerification[] = [];
  for (const local of locals) {
    let status = local.status;
    let method: 'local_format' | 'provider' = 'local_format';
    let providerName: string | null = null;
    let flags = [...local.flags];
    let details: Record<string, unknown> = { ...local.details };
    // Provider is consulted only for present, locally plausible values.
    if (provider && local.status === 'format_valid_unverified' && local.normalizedValue) {
      try {
        const response = await postProvider(
          provider,
          { channel: local.channel, value: local.value, normalizedValue: local.normalizedValue },
          fetchFn
        );
        const providerStatus = String(response?.status || '').toLowerCase();
        method = 'provider';
        providerName = provider.name;
        details = { ...details, provider: sanitiseDetails(response?.details) };
        if (providerStatus === 'verified') status = 'provider_verified';
        else if (providerStatus === 'invalid') status = 'provider_invalid';
        else {
          status = 'provider_unknown';
          flags.push(flag('provider_unknown', 'Provider could not confirm this value'));
        }
      } catch (err: any) {
        // Fail closed to the honest local result; never claim verified.
        flags.push(flag('provider_error', 'Verification provider unavailable; local result kept'));
        details = { ...details, providerError: String(err?.message || err).slice(0, 200) };
      }
    }
    const row = await upsertLeadContactVerification({
      id: null,
      organizationId,
      leadId: Number(lead.id),
      channel: local.channel,
      value: local.value,
      normalizedValue: local.normalizedValue,
      status,
      method,
      provider: providerName,
      flags,
      details,
      checkedAt: new Date(),
      checkedByUserId: actor.userId,
      createdAt: null,
      updatedAt: null,
    });
    if (row) saved.push(row);
  }
  if (!opts.skipAudit) {
    await audit(organizationId, actor, ctx, 'lead.verification_run', String(lead.id), {
      statuses: Object.fromEntries(saved.map((v) => [v.channel, v.status])),
      providerConfigured: Boolean(provider),
    });
  }
  return {
    leadId: Number(lead.id),
    verifications: saved.map(publicVerification),
    providerConfigured: Boolean(provider),
  };
}

export async function runLeadEnrichment(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  leadIdentifier: string | number,
  opts: VerificationRunOptions = {}
) {
  const lead = await requireVisibleLeadRow(organizationId, actor, leadIdentifier);
  const provider = enrichmentProviderFromEnv(opts.env ?? process.env);
  const fetchFn = opts.fetchFn ?? fetch;
  const derived = deriveLeadFacts(lead);
  let status: LeadEnrichment['status'] = 'unavailable';
  let fields: Record<string, unknown> = {};
  let error: string | null = null;
  if (provider) {
    try {
      // Minimal identifiers only — no phone/email is sent for enrichment.
      const response = await postProvider(
        provider,
        {
          businessName: lead.businessName ?? null,
          websiteDomain: derived.websiteDomain,
          city: lead.city ?? null,
          stateRegion: lead.stateRegion ?? lead.state ?? null,
        },
        fetchFn
      );
      fields = sanitiseEnrichmentFields(response?.fields);
      status = Object.keys(fields).length > 0 ? 'enriched' : 'no_data';
    } catch (err: any) {
      status = 'failed';
      fields = {};
      error = String(err?.message || err).slice(0, 300);
    }
  }
  const saved = await upsertLeadEnrichment({
    id: null,
    organizationId,
    leadId: Number(lead.id),
    provider: provider?.name ?? 'unconfigured',
    status,
    fields,
    derived,
    error,
    checkedAt: new Date(),
    checkedByUserId: actor.userId,
    createdAt: null,
    updatedAt: null,
  });
  if (!opts.skipAudit) {
    await audit(organizationId, actor, ctx, 'lead.enrichment_run', String(lead.id), {
      status,
      providerConfigured: Boolean(provider),
      fieldKeys: Object.keys(fields),
    });
  }
  return {
    leadId: Number(lead.id),
    enrichment: saved ? publicEnrichment(saved) : null,
    providerConfigured: Boolean(provider),
    note: provider
      ? 'Fields are exactly what the configured provider returned (whitelisted keys).'
      : 'No enrichment provider configured (LEAD_ENRICHMENT_PROVIDER_URL/API_KEY); nothing was enriched or invented. Derived facts come from data already on the lead.',
  };
}
