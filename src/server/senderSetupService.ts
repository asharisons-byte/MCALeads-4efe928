/**
 * Sender/domain setup wizard backend (Sprint 3, MCA-030).
 *
 * Senders: registration derives the type from the number (toll-free vs
 * 10DLC) and always starts 'unverified'. Status changes are
 * admin-attested only — this app makes NO provider call to verify a
 * number, so every transition records attested_by/at plus a required
 * evidence note describing what the admin checked at the provider
 * (e.g. Telnyx toll-free verification approved, 10DLC campaign active).
 * Flow: unverified -> pending -> verified | rejected; rejected ->
 * pending (resubmit); verified -> suspended -> pending (re-verify).
 * A 10DLC sender cannot be attested verified without brand_id +
 * campaign_id; a toll-free sender cannot without a proof reference.
 * Unverified senders still cannot send (Sprint 2 sender gate).
 *
 * Email domains: 'verified' only when a live DNS TXT check finds SPF +
 * DKIM + DMARC records, or an admin attests all three with an evidence
 * note (verification_method says which; attested records are labelled
 * 'attested', never shown as DNS-observed). No email sending exists
 * behind this — setup/checklist state only.
 *
 * Consent import: rows missing phone/source/consent_date/proof are
 * rejected per-row with a report; nothing is defaulted or fabricated.
 * Suppression (opt-out / revoked consent) always wins over an import
 * row, and re-importing the same evidence is idempotent.
 */
import { promises as dnsPromises } from 'node:dns';
import {
  deriveSenderType,
  normalizeE164,
  type SenderChannel,
  type SenderIdentity,
  type VerificationStatus,
} from './senderRegistry.js';
import {
  deleteSenderIdentity,
  getAuditStore,
  getSenderIdentity,
  insertSenderIdentity,
  listSenderIdentities,
  updateSenderIdentity,
} from '../db/sprint2Repository.js';
import {
  deleteDomainIdentity,
  getDomainIdentity,
  insertDomainIdentity,
  listDomainIdentities,
  updateDomainIdentity,
  type DomainIdentity,
  type DnsRecordStatus,
} from '../db/domainRepository.js';
import {
  getContactConsentStatus,
  isPhoneInSmsOptOuts,
  recordContactConsent,
} from '../db/repository.js';
import { recordAudit } from './auditLog.js';

export class SenderSetupError extends Error {
  code: string;
  httpStatus: number;
  constructor(code: string, httpStatus: number, message: string) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface SetupActor {
  userId: number;
  email: string;
  role: string;
}

interface AuditCtx {
  ip?: string | null;
  userAgent?: string | null;
}

async function audit(
  organizationId: number,
  actor: SetupActor,
  action: string,
  resourceType: string,
  resourceId: string,
  newData: unknown,
  ctx: AuditCtx = {},
  previousData?: unknown
) {
  await recordAudit(getAuditStore(), {
    organizationId,
    userId: actor.userId,
    actorEmail: actor.email,
    actorRole: actor.role,
    action,
    resourceType,
    resourceId,
    previousData: previousData ?? null,
    newData,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
  });
}

function cleanString(value: unknown, max = 500): string | null {
  if (value == null) return null;
  const text = String(value).trim().slice(0, max);
  return text || null;
}

// ---------- Senders ----------

export const SENDER_TRANSITIONS: Record<VerificationStatus, VerificationStatus[]> = {
  unverified: ['pending'],
  pending: ['verified', 'rejected'],
  verified: ['suspended'],
  rejected: ['pending'],
  suspended: ['pending'],
};

export async function listSenders(organizationId: number) {
  return listSenderIdentities(organizationId);
}

export async function createSender(params: {
  organizationId: number;
  actor: SetupActor;
  input: Record<string, unknown>;
  auditCtx?: AuditCtx;
}): Promise<SenderIdentity> {
  const { organizationId, actor, input } = params;
  const phone = normalizeE164(
    cleanString(input.phoneE164 ?? input.phone, 32) || ''
  );
  if (!phone) {
    throw new SenderSetupError('SENDER_INVALID', 400, 'A valid phone number (E.164) is required');
  }
  const derived = deriveSenderType(phone);
  if (!derived || derived === 'short_code') {
    throw new SenderSetupError(
      'SENDER_TYPE_UNSUPPORTED',
      400,
      `Number ${phone} is not a US toll-free or 10DLC sender shape; only those can be registered here`
    );
  }
  const claimedType = cleanString(input.senderType, 32);
  if (claimedType && claimedType !== derived) {
    throw new SenderSetupError(
      'SENDER_TYPE_MISMATCH',
      400,
      `Number ${phone} is ${derived}, not ${claimedType}; the type is derived from the number`
    );
  }
  const channelRaw = cleanString(input.channel, 16) || 'sms';
  if (!['sms', 'voice', 'both'].includes(channelRaw)) {
    throw new SenderSetupError('SENDER_BAD_CHANNEL', 400, 'channel must be sms, voice or both');
  }
  const claimedStatus = cleanString(input.verificationStatus, 32);
  if (claimedStatus && claimedStatus !== 'unverified') {
    throw new SenderSetupError(
      'SENDER_VERIFICATION_ATTESTATION_REQUIRED',
      400,
      'A sender always registers as unverified. Move it to pending, then attest verified with an evidence note once the provider approves it — verification is never assumed at registration.'
    );
  }
  const saved = await insertSenderIdentity({
    organizationId,
    phoneE164: phone,
    senderType: derived,
    channel: channelRaw as SenderChannel,
    verificationStatus: 'unverified',
    provider: cleanString(input.provider, 64) || 'Telnyx',
    messagingProfileId: cleanString(input.messagingProfileId, 128),
    brandId: cleanString(input.brandId, 128),
    campaignId: cleanString(input.campaignId, 128),
    verifiedAt: null,
    notes: cleanString(input.notes, 1000),
    proofReference: cleanString(input.proofReference, 256),
    attestedBy: null,
    attestedAt: null,
    evidenceNote: null,
  });
  if (!saved) {
    throw new SenderSetupError(
      'SENDER_DUPLICATE',
      409,
      `Sender ${phone} is already registered for this organisation/${channelRaw}`
    );
  }
  await audit(
    organizationId,
    actor,
    'sender.create',
    'sender',
    String(saved.id),
    { phoneE164: phone, senderType: derived, channel: channelRaw, verificationStatus: 'unverified' },
    params.auditCtx
  );
  return saved;
}

export async function patchSender(params: {
  organizationId: number;
  actor: SetupActor;
  id: number;
  input: Record<string, unknown>;
  auditCtx?: AuditCtx;
  now?: Date;
}): Promise<SenderIdentity> {
  const { organizationId, actor, id, input } = params;
  const now = params.now ?? new Date();
  const existing = await getSenderIdentity(organizationId, id);
  if (!existing) {
    throw new SenderSetupError('SENDER_NOT_FOUND', 404, 'Sender not found in this organisation');
  }
  // Identity fields are immutable: delete + re-register to change them,
  // so a verified row can never be silently repointed at another number.
  const claimedPhone = cleanString(input.phoneE164 ?? input.phone, 32);
  if (claimedPhone && normalizeE164(claimedPhone) !== existing.phoneE164) {
    throw new SenderSetupError('SENDER_IMMUTABLE', 400, 'phoneE164 cannot be changed; delete and re-register the sender');
  }
  const claimedType = cleanString(input.senderType, 32);
  if (claimedType && claimedType !== existing.senderType) {
    throw new SenderSetupError(
      'SENDER_TYPE_MISMATCH',
      400,
      `Number ${existing.phoneE164} is ${existing.senderType}, not ${claimedType}`
    );
  }
  const claimedChannel = cleanString(input.channel, 16);
  if (claimedChannel && claimedChannel !== existing.channel) {
    throw new SenderSetupError('SENDER_IMMUTABLE', 400, 'channel cannot be changed; delete and re-register the sender');
  }

  const next: SenderIdentity = { ...existing };
  if (input.provider !== undefined) next.provider = cleanString(input.provider, 64) || existing.provider;
  if (input.messagingProfileId !== undefined) next.messagingProfileId = cleanString(input.messagingProfileId, 128);
  if (input.brandId !== undefined) next.brandId = cleanString(input.brandId, 128);
  if (input.campaignId !== undefined) next.campaignId = cleanString(input.campaignId, 128);
  if (input.notes !== undefined) next.notes = cleanString(input.notes, 1000);
  if (input.proofReference !== undefined) next.proofReference = cleanString(input.proofReference, 256);

  const targetStatus = cleanString(input.verificationStatus, 32) as VerificationStatus | null;
  const statusChanged = Boolean(targetStatus && targetStatus !== existing.verificationStatus);
  if (targetStatus && !Object.prototype.hasOwnProperty.call(SENDER_TRANSITIONS, targetStatus)) {
    throw new SenderSetupError('SENDER_BAD_STATUS', 400, `Unknown verification status: ${targetStatus}`);
  }
  if (statusChanged) {
    const allowed = SENDER_TRANSITIONS[existing.verificationStatus] || [];
    if (!allowed.includes(targetStatus as VerificationStatus)) {
      throw new SenderSetupError(
        'SENDER_INVALID_TRANSITION',
        409,
        `Sender cannot move from ${existing.verificationStatus} to ${targetStatus}; allowed: ${allowed.join(', ') || 'none'}`
      );
    }
    const evidenceNote = cleanString(input.evidenceNote, 1000);
    if (!evidenceNote) {
      throw new SenderSetupError(
        'SENDER_EVIDENCE_REQUIRED',
        400,
        'An evidence note is required for every verification status change: state what you checked at the provider (this app does not verify numbers itself)'
      );
    }
    if (targetStatus === 'verified') {
      if (next.senderType === '10dlc' && (!next.brandId || !next.campaignId)) {
        throw new SenderSetupError(
          'SENDER_10DLC_INCOMPLETE',
          400,
          'A 10DLC sender cannot be verified without both brand_id and campaign_id from its 10DLC registration'
        );
      }
      if (next.senderType === 'toll_free' && !next.proofReference) {
        throw new SenderSetupError(
          'SENDER_PROOF_REQUIRED',
          400,
          'A toll-free sender cannot be verified without a proof reference (e.g. the Telnyx toll-free verification reference)'
        );
      }
    }
    next.verificationStatus = targetStatus as VerificationStatus;
    next.evidenceNote = evidenceNote;
    next.attestedBy = actor.email;
    next.attestedAt = now;
    next.verifiedAt = targetStatus === 'verified' ? now : null;
  }

  // Editing registration fields of a verified sender must not strip the
  // fields its verification depends on.
  if (next.verificationStatus === 'verified') {
    if (next.senderType === '10dlc' && (!next.brandId || !next.campaignId)) {
      throw new SenderSetupError(
        'SENDER_10DLC_INCOMPLETE',
        400,
        'A verified 10DLC sender must keep brand_id and campaign_id; suspend it first if registration changed'
      );
    }
    if (next.senderType === 'toll_free' && !next.proofReference) {
      throw new SenderSetupError(
        'SENDER_PROOF_REQUIRED',
        400,
        'A verified toll-free sender must keep its proof reference; suspend it first if verification changed'
      );
    }
  }

  const saved = await updateSenderIdentity(organizationId, id, next);
  if (!saved) {
    throw new SenderSetupError('SENDER_NOT_FOUND', 404, 'Sender not found in this organisation');
  }
  await audit(
    organizationId,
    actor,
    statusChanged ? 'sender.verification_status' : 'sender.update',
    'sender',
    String(id),
    {
      phoneE164: saved.phoneE164,
      senderType: saved.senderType,
      verificationStatus: saved.verificationStatus,
      attestedBy: saved.attestedBy,
      evidenceNote: saved.evidenceNote,
      proofReference: saved.proofReference,
      brandId: saved.brandId,
      campaignId: saved.campaignId,
    },
    params.auditCtx,
    { verificationStatus: existing.verificationStatus }
  );
  return saved;
}

export async function removeSender(params: {
  organizationId: number;
  actor: SetupActor;
  id: number;
  auditCtx?: AuditCtx;
}): Promise<void> {
  const existing = await getSenderIdentity(params.organizationId, params.id);
  if (!existing) {
    throw new SenderSetupError('SENDER_NOT_FOUND', 404, 'Sender not found in this organisation');
  }
  await deleteSenderIdentity(params.organizationId, params.id);
  await audit(
    params.organizationId,
    params.actor,
    'sender.delete',
    'sender',
    String(params.id),
    { phoneE164: existing.phoneE164, verificationStatus: existing.verificationStatus },
    params.auditCtx
  );
}

// ---------- Email domains ----------

export function normalizeDomain(value: unknown): string | null {
  const raw = cleanString(value, 253);
  if (!raw) return null;
  const domain = raw
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]
    .split('@')
    .pop()!
    .replace(/\.$/, '')
    .trim();
  if (
    domain.length < 4 ||
    domain.length > 253 ||
    !domain.includes('.') ||
    /^\d+\.\d+\.\d+\.\d+$/.test(domain) ||
    !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(domain)
  ) {
    return null;
  }
  return domain;
}

function normalizeSelector(value: unknown): string | null {
  const selector = cleanString(value, 63)?.toLowerCase() || null;
  if (selector && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(selector)) {
    throw new SenderSetupError('DOMAIN_BAD_SELECTOR', 400, 'DKIM selector must be a single DNS label');
  }
  return selector;
}

export async function listDomains(organizationId: number) {
  return listDomainIdentities(organizationId);
}

export async function createDomain(params: {
  organizationId: number;
  actor: SetupActor;
  input: Record<string, unknown>;
  auditCtx?: AuditCtx;
}): Promise<DomainIdentity> {
  const domain = normalizeDomain(params.input.domain);
  if (!domain) {
    throw new SenderSetupError('DOMAIN_INVALID', 400, 'A valid domain (e.g. example.com) is required');
  }
  const saved = await insertDomainIdentity({
    id: null,
    organizationId: params.organizationId,
    domain,
    status: 'unverified',
    dkimSelector: normalizeSelector(params.input.dkimSelector),
    spfStatus: 'unknown',
    dkimStatus: 'unknown',
    dmarcStatus: 'unknown',
    spfRecord: null,
    dkimRecord: null,
    dmarcRecord: null,
    verificationMethod: null,
    evidenceNote: null,
    attestedBy: null,
    attestedAt: null,
    lastCheckedAt: null,
    verifiedAt: null,
    notes: cleanString(params.input.notes, 1000),
    createdAt: null,
    updatedAt: null,
  });
  if (!saved) {
    throw new SenderSetupError('DOMAIN_DUPLICATE', 409, `Domain ${domain} is already registered for this organisation`);
  }
  await audit(params.organizationId, params.actor, 'domain.create', 'domain', String(saved.id), { domain }, params.auditCtx);
  return saved;
}

export async function patchDomain(params: {
  organizationId: number;
  actor: SetupActor;
  id: number;
  input: Record<string, unknown>;
  auditCtx?: AuditCtx;
}): Promise<DomainIdentity> {
  const existing = await getDomainIdentity(params.organizationId, params.id);
  if (!existing) {
    throw new SenderSetupError('DOMAIN_NOT_FOUND', 404, 'Domain not found in this organisation');
  }
  if (params.input.domain !== undefined && normalizeDomain(params.input.domain) !== existing.domain) {
    throw new SenderSetupError('DOMAIN_IMMUTABLE', 400, 'domain cannot be changed; delete and re-add it');
  }
  // Checklist/verification state is never set directly — it comes from
  // a DNS check or an attestation, so it cannot be faked via PATCH.
  for (const field of ['status', 'spfStatus', 'dkimStatus', 'dmarcStatus', 'verificationMethod']) {
    if (params.input[field] !== undefined) {
      throw new SenderSetupError(
        'DOMAIN_STATE_NOT_EDITABLE',
        400,
        `${field} is set by DNS verification or admin attestation, not edited directly`
      );
    }
  }
  const next: DomainIdentity = { ...existing };
  if (params.input.notes !== undefined) next.notes = cleanString(params.input.notes, 1000);
  if (params.input.dkimSelector !== undefined) {
    const selector = normalizeSelector(params.input.dkimSelector);
    if (selector !== existing.dkimSelector) {
      next.dkimSelector = selector;
      // A new selector invalidates the previous DKIM result.
      next.dkimStatus = 'unknown';
      next.dkimRecord = null;
      if (next.status === 'verified') {
        next.status = 'pending';
        next.verificationMethod = null;
        next.verifiedAt = null;
      }
    }
  }
  const saved = await updateDomainIdentity(params.organizationId, params.id, next);
  if (!saved) throw new SenderSetupError('DOMAIN_NOT_FOUND', 404, 'Domain not found in this organisation');
  await audit(
    params.organizationId,
    params.actor,
    'domain.update',
    'domain',
    String(params.id),
    { domain: saved.domain, dkimSelector: saved.dkimSelector, status: saved.status },
    params.auditCtx,
    { status: existing.status, dkimSelector: existing.dkimSelector }
  );
  return saved;
}

export async function removeDomain(params: {
  organizationId: number;
  actor: SetupActor;
  id: number;
  auditCtx?: AuditCtx;
}): Promise<void> {
  const existing = await getDomainIdentity(params.organizationId, params.id);
  if (!existing) {
    throw new SenderSetupError('DOMAIN_NOT_FOUND', 404, 'Domain not found in this organisation');
  }
  await deleteDomainIdentity(params.organizationId, params.id);
  await audit(params.organizationId, params.actor, 'domain.delete', 'domain', String(params.id), { domain: existing.domain }, params.auditCtx);
}

/** Injectable for tests; default is a real DNS TXT lookup. */
export type TxtResolver = (hostname: string) => Promise<string[][]>;

export const defaultTxtResolver: TxtResolver = (hostname) =>
  dnsPromises.resolveTxt(hostname);

interface RecordCheck {
  status: DnsRecordStatus;
  record: string | null;
  error: string | null;
}

async function checkTxt(
  resolver: TxtResolver,
  hostname: string,
  matches: (txt: string) => boolean
): Promise<RecordCheck> {
  try {
    const records = await resolver(hostname);
    const joined = records.map((chunks) => chunks.join(''));
    const found = joined.find(matches);
    if (found) return { status: 'present', record: found.slice(0, 500), error: null };
    return {
      status: 'missing',
      record: joined[0]?.slice(0, 500) ?? null,
      error: `No matching TXT record at ${hostname}`,
    };
  } catch (err: any) {
    const code = String(err?.code || '');
    if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'NXDOMAIN') {
      return { status: 'missing', record: null, error: `No TXT record found at ${hostname} (${code})` };
    }
    // Resolver/network failure is reported as an error, never as missing
    // or present — the checklist stays honest about what was observed.
    return { status: 'error', record: null, error: `DNS lookup failed for ${hostname}: ${err?.message || code || 'unknown error'}` };
  }
}

export interface DomainVerifyResult {
  domain: DomainIdentity;
  checks: {
    spf: RecordCheck & { hostname: string };
    dkim: RecordCheck & { hostname: string | null };
    dmarc: RecordCheck & { hostname: string };
  };
}

export async function verifyDomainDns(params: {
  organizationId: number;
  actor: SetupActor;
  id: number;
  resolver?: TxtResolver;
  auditCtx?: AuditCtx;
  now?: Date;
}): Promise<DomainVerifyResult> {
  const existing = await getDomainIdentity(params.organizationId, params.id);
  if (!existing) {
    throw new SenderSetupError('DOMAIN_NOT_FOUND', 404, 'Domain not found in this organisation');
  }
  const resolver = params.resolver || defaultTxtResolver;
  const now = params.now ?? new Date();
  const spfHost = existing.domain;
  const dmarcHost = `_dmarc.${existing.domain}`;
  const dkimHost = existing.dkimSelector
    ? `${existing.dkimSelector}._domainkey.${existing.domain}`
    : null;

  const [spf, dmarc, dkim] = await Promise.all([
    checkTxt(resolver, spfHost, (txt) => /^v=spf1(\s|$)/i.test(txt.trim())),
    checkTxt(resolver, dmarcHost, (txt) => /^v=DMARC1(\s|;|$)/i.test(txt.trim())),
    dkimHost
      ? checkTxt(
          resolver,
          dkimHost,
          (txt) => /(^|;)\s*v=DKIM1(\s|;|$)/i.test(txt) || /(^|;)\s*p=[A-Za-z0-9+/=]/.test(txt)
        )
      : Promise.resolve<RecordCheck>({
          status: 'unknown',
          record: null,
          error: 'No DKIM selector set: enter the selector your email provider gave you, then re-check',
        }),
  ]);

  const allPresent = [spf, dkim, dmarc].every((c) => c.status === 'present');
  const anyPresent = [spf, dkim, dmarc].some((c) => c.status === 'present');
  const next: DomainIdentity = {
    ...existing,
    spfStatus: spf.status,
    dkimStatus: dkim.status,
    dmarcStatus: dmarc.status,
    spfRecord: spf.record,
    dkimRecord: dkim.record,
    dmarcRecord: dmarc.record,
    lastCheckedAt: now,
    status: allPresent
      ? 'verified'
      : anyPresent || existing.status === 'verified'
        ? 'pending'
        : 'unverified',
    verificationMethod: allPresent ? 'dns' : null,
    verifiedAt: allPresent ? now : null,
  };
  const saved = await updateDomainIdentity(params.organizationId, params.id, next);
  if (!saved) throw new SenderSetupError('DOMAIN_NOT_FOUND', 404, 'Domain not found in this organisation');
  await audit(
    params.organizationId,
    params.actor,
    'domain.dns_verify',
    'domain',
    String(params.id),
    {
      domain: saved.domain,
      status: saved.status,
      spfStatus: spf.status,
      dkimStatus: dkim.status,
      dmarcStatus: dmarc.status,
    },
    params.auditCtx,
    { status: existing.status }
  );
  return {
    domain: saved,
    checks: {
      spf: { ...spf, hostname: spfHost },
      dkim: { ...dkim, hostname: dkimHost },
      dmarc: { ...dmarc, hostname: dmarcHost },
    },
  };
}

export async function attestDomain(params: {
  organizationId: number;
  actor: SetupActor;
  id: number;
  input: Record<string, unknown>;
  auditCtx?: AuditCtx;
  now?: Date;
}): Promise<DomainIdentity> {
  const existing = await getDomainIdentity(params.organizationId, params.id);
  if (!existing) {
    throw new SenderSetupError('DOMAIN_NOT_FOUND', 404, 'Domain not found in this organisation');
  }
  const evidenceNote = cleanString(params.input.evidenceNote, 1000);
  if (!evidenceNote) {
    throw new SenderSetupError(
      'DOMAIN_EVIDENCE_REQUIRED',
      400,
      'An evidence note is required to attest a domain (state where you checked the SPF/DKIM/DMARC records)'
    );
  }
  const attested = {
    spf: params.input.spf === true,
    dkim: params.input.dkim === true,
    dmarc: params.input.dmarc === true,
  };
  if (!attested.spf || !attested.dkim || !attested.dmarc) {
    throw new SenderSetupError(
      'DOMAIN_ATTESTATION_INCOMPLETE',
      400,
      'Attestation must confirm all three records (spf, dkim and dmarc) are published; use DNS verification to check partial setup'
    );
  }
  const now = params.now ?? new Date();
  const saved = await updateDomainIdentity(params.organizationId, params.id, {
    ...existing,
    status: 'verified',
    // Labelled 'attested', never 'present': no DNS observation backs it.
    spfStatus: 'attested',
    dkimStatus: 'attested',
    dmarcStatus: 'attested',
    verificationMethod: 'attestation',
    evidenceNote,
    attestedBy: params.actor.email,
    attestedAt: now,
    verifiedAt: now,
  });
  if (!saved) throw new SenderSetupError('DOMAIN_NOT_FOUND', 404, 'Domain not found in this organisation');
  await audit(
    params.organizationId,
    params.actor,
    'domain.attest',
    'domain',
    String(params.id),
    { domain: saved.domain, status: 'verified', verificationMethod: 'attestation', evidenceNote },
    params.auditCtx,
    { status: existing.status }
  );
  return saved;
}

// ---------- Consent import ----------

export interface ConsentImportRowResult {
  row: number;
  phone: string | null;
  status: 'imported' | 'duplicate' | 'rejected' | 'suppressed';
  errors: string[];
}

export interface ConsentImportReport {
  total: number;
  imported: number;
  duplicates: number;
  rejected: number;
  suppressed: number;
  rows: ConsentImportRowResult[];
}

const CONSENT_ROW_LIMIT = 5000;

/** Minimal RFC-4180-style CSV parser (quoted fields, embedded commas/newlines). */
export function parseConsentCsv(csv: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let field = '';
  let record: string[] = [];
  let inQuotes = false;
  const text = String(csv || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      record.push(field);
      field = '';
    } else if (ch === '\n') {
      record.push(field);
      field = '';
      rows.push(record);
      record = [];
    } else {
      field += ch;
    }
  }
  record.push(field);
  rows.push(record);
  const nonEmpty = rows.filter((r) => r.some((c) => c.trim() !== ''));
  if (nonEmpty.length === 0) return [];
  const headers = nonEmpty[0].map((h) => h.trim().toLowerCase());
  return nonEmpty.slice(1).map((cells) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = (cells[idx] ?? '').trim();
    });
    return obj;
  });
}

function rowField(row: Record<string, unknown>, names: string[]): string | null {
  for (const name of names) {
    const value = row[name];
    if (value != null && String(value).trim() !== '') return String(value).trim();
  }
  return null;
}

export async function importConsentRows(params: {
  organizationId: number;
  actor: SetupActor;
  rows: unknown;
  auditCtx?: AuditCtx;
  now?: Date;
}): Promise<ConsentImportReport> {
  const now = params.now ?? new Date();
  if (!Array.isArray(params.rows)) {
    throw new SenderSetupError('CONSENT_IMPORT_BAD_ROWS', 400, 'rows must be an array (or provide csv text)');
  }
  if (params.rows.length === 0) {
    throw new SenderSetupError('CONSENT_IMPORT_EMPTY', 400, 'No consent rows provided');
  }
  if (params.rows.length > CONSENT_ROW_LIMIT) {
    throw new SenderSetupError(
      'CONSENT_IMPORT_TOO_LARGE',
      400,
      `Consent import is limited to ${CONSENT_ROW_LIMIT} rows per request`
    );
  }

  const results: ConsentImportRowResult[] = [];
  for (let i = 0; i < params.rows.length; i++) {
    const raw = params.rows[i];
    const rowNumber = i + 1;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      results.push({ row: rowNumber, phone: null, status: 'rejected', errors: ['row is not an object'] });
      continue;
    }
    const row = raw as Record<string, unknown>;
    const errors: string[] = [];
    const phoneRaw = rowField(row, ['phone', 'phone_e164', 'phoneE164', 'number']);
    const phone = phoneRaw ? normalizeE164(phoneRaw) : null;
    if (!phoneRaw) errors.push('phone is required');
    else if (!phone) errors.push(`phone is not a valid number: ${phoneRaw}`);

    const source = rowField(row, ['source', 'consent_source', 'consentSource']);
    if (!source) errors.push('source is required (where consent was captured)');

    const dateRaw = rowField(row, ['consent_date', 'consentDate', 'captured_at', 'capturedAt', 'date']);
    let consentDate: Date | null = null;
    if (!dateRaw) {
      errors.push('consent_date is required');
    } else {
      const parsed = new Date(dateRaw);
      if (Number.isNaN(parsed.getTime())) errors.push(`consent_date is not a valid date: ${dateRaw}`);
      else if (parsed.getTime() > now.getTime()) errors.push('consent_date is in the future');
      else consentDate = parsed;
    }

    const proof = rowField(row, ['proof', 'proof_reference', 'proofReference', 'evidence']);
    if (!proof) errors.push('proof is required (reference to the consent evidence you hold)');

    const channel = (rowField(row, ['channel']) || 'sms').toLowerCase();
    if (!['sms', 'voice', 'email'].includes(channel)) {
      errors.push(`channel must be sms, voice or email: ${channel}`);
    }
    const statusRaw = rowField(row, ['status', 'consent_status']);
    if (statusRaw && !['granted', 'opted_in', 'opt-in'].includes(statusRaw.toLowerCase())) {
      errors.push(`only granted consent can be imported; row status is ${statusRaw}`);
    }

    if (errors.length > 0 || !phone || !source || !consentDate || !proof) {
      results.push({ row: rowNumber, phone: phone ?? phoneRaw, status: 'rejected', errors });
      continue;
    }

    // Suppression always wins: an opt-out/revocation is never
    // overwritten by an import row, however complete its evidence.
    const optOut = await isPhoneInSmsOptOuts(phone, params.organizationId);
    const existing = await getContactConsentStatus(phone, params.organizationId, channel);
    if (optOut.optedOut || existing.status === 'revoked') {
      results.push({
        row: rowNumber,
        phone,
        status: 'suppressed',
        errors: [
          optOut.optedOut
            ? 'number is opted out (suppression wins; consent not imported)'
            : 'consent was revoked for this number (suppression wins; consent not imported)',
        ],
      });
      continue;
    }
    if (
      existing.status === 'granted' &&
      existing.capturedAt &&
      new Date(existing.capturedAt).getTime() >= consentDate.getTime()
    ) {
      // Same or newer evidence already on file: idempotent no-op, and
      // an older row never overwrites newer consent evidence.
      results.push({ row: rowNumber, phone, status: 'duplicate', errors: [] });
      continue;
    }

    const ok = await recordContactConsent({
      phone,
      organizationId: params.organizationId,
      channel,
      status: 'granted',
      source,
      method: rowField(row, ['method']),
      scope: rowField(row, ['scope']),
      proof,
      capturedAt: consentDate,
    });
    if (!ok) {
      results.push({ row: rowNumber, phone, status: 'rejected', errors: ['phone could not be recorded'] });
      continue;
    }
    results.push({ row: rowNumber, phone, status: 'imported', errors: [] });
  }

  const report: ConsentImportReport = {
    total: results.length,
    imported: results.filter((r) => r.status === 'imported').length,
    duplicates: results.filter((r) => r.status === 'duplicate').length,
    rejected: results.filter((r) => r.status === 'rejected').length,
    suppressed: results.filter((r) => r.status === 'suppressed').length,
    rows: results,
  };
  await audit(
    params.organizationId,
    params.actor,
    'consent.import',
    'contact_consents',
    String(params.organizationId),
    {
      total: report.total,
      imported: report.imported,
      duplicates: report.duplicates,
      rejected: report.rejected,
      suppressed: report.suppressed,
    },
    params.auditCtx
  );
  return report;
}
