/**
 * Real email sending (Sprint 4 batch C, MCA-046).
 *
 * Provider abstraction, env-configured and fail-closed: sending exists
 * only when EMAIL_PROVIDER_URL + EMAIL_PROVIDER_API_KEY are set
 * (optional EMAIL_PROVIDER_NAME, EMAIL_PROVIDER_TIMEOUT_MS). The
 * contract is a generic HTTPS provider API — no vendor endpoint or
 * credential is invented or bundled:
 *   POST {EMAIL_PROVIDER_URL}
 *   Authorization: Bearer {EMAIL_PROVIDER_API_KEY}
 *   { from: {email, name}, to: [{email}], subject, text, html?,
 *     headers: {…}, idempotencyKey }
 *   -> 2xx { id | messageId, status? }
 * A 4xx is a terminal failure; a timeout/network error/5xx is an
 * UNKNOWN outcome — the durable job parks for operator resolution and
 * is never blindly resent (Sprint 2 MCA-019 semantics).
 *
 * Gates, checked at enqueue AND again at send time in the job handler:
 * - Domain gate: the From domain must be a verified domain_identities
 *   row for the org with SPF + DKIM + DMARC present/attested
 *   (Sprint 3 MCA-030). Unverified domain = blocked, never sent.
 * - Marketing consent/suppression: a granted, unexpired email_consents
 *   record is required; email_suppressions (unsubscribe/bounce/
 *   complaint/manual) and lead doNotContact always block marketing.
 *   Transactional email skips consent + suppression but never the
 *   domain/provider/plan gates or lead doNotContact.
 * - Unsubscribe: marketing email requires EMAIL_UNSUBSCRIBE_SECRET +
 *   a public base URL (EMAIL_UNSUBSCRIBE_BASE_URL or APP_BASE_URL) so
 *   every marketing message carries a working signed unsubscribe link
 *   (footer + List-Unsubscribe headers). Unconfigured = blocked.
 * - Plan/usage: EMAIL_SENT cap checked before dispatch, metered after
 *   a confirmed send (meterEmailSent, idempotent per provider id).
 * Sends run on the Sprint 2 durable queue (job type 'email'); every
 * outcome is audited (email.send / email.enqueue / email.unsubscribe…).
 */
import crypto from 'node:crypto';
import { getDbLeadById, addDbLeadEmail } from '../db/repository.js';
import { canUserAccessLead } from '../db/repositoryShared.js';
import { listDomainIdentities, type DomainIdentity } from '../db/domainRepository.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import {
  getCampaign,
  listCampaignRecipients,
  updateCampaign,
  getEmailSendAttempt,
  insertEmailSendAttempt,
  listEmailConsents,
  listEmailSendAttempts,
  listEmailSuppressions,
  updateCampaignRecipient,
  updateEmailSendAttempt,
  updateEmailSuppression,
  upsertEmailConsent,
  upsertEmailSuppression,
  type EmailConsent,
  type EmailSendAttempt,
  type EmailSuppression,
} from '../db/leadManagementRepository.js';
import { recordAudit } from './auditLog.js';
import { UnknownOutcomeError, type OutboundJob } from './jobQueue.js';
import {
  LeadManagementError,
  type LeadManagementActor,
  type LeadManagementCtx,
} from './leadManagementService.js';
import { checkUsageCap, meterEmailSent, USAGE_METRICS } from './usageMetering.js';

export class EmailError extends LeadManagementError {}

const bad = (msg: string, code = 'EMAIL_BAD_REQUEST') => new EmailError(code, 400, msg);

// Test seam: mocked provider fetch (no real sends in tests).
let fetchOverride: typeof fetch | null = null;
export function __setEmailFetchForTest(fn: typeof fetch | null) {
  fetchOverride = fn;
}
const doFetch = (input: any, init?: any) => (fetchOverride || fetch)(input, init);

export function normalizeEmailAddress(raw: unknown): string | null {
  const email = String(raw || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) return null;
  return email;
}
export const emailDomainOf = (email: string) => email.split('@')[1] || '';

export interface EmailProviderConfig {
  configured: boolean;
  url: string | null;
  name: string;
  timeoutMs: number;
}

export function emailProviderConfig(
  env: NodeJS.ProcessEnv = process.env
): EmailProviderConfig {
  const url = String(env.EMAIL_PROVIDER_URL || '').trim();
  const apiKey = String(env.EMAIL_PROVIDER_API_KEY || '').trim();
  let validUrl = false;
  if (url) {
    try {
      const parsed = new URL(url);
      const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
      validUrl = parsed.protocol === 'https:' || (local && parsed.protocol === 'http:');
    } catch {
      validUrl = false;
    }
  }
  return {
    configured: Boolean(url && apiKey && validUrl),
    url: validUrl ? url : null,
    name: String(env.EMAIL_PROVIDER_NAME || 'env-configured').trim() || 'env-configured',
    timeoutMs: Math.min(
      Math.max(Number(env.EMAIL_PROVIDER_TIMEOUT_MS) || 15_000, 1_000),
      60_000
    ),
  };
}

export function unsubscribeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    String(env.EMAIL_UNSUBSCRIBE_SECRET || '').trim() &&
      String(env.EMAIL_UNSUBSCRIBE_BASE_URL || env.APP_BASE_URL || '').trim()
  );
}

export function unsubscribeToken(
  organizationId: number,
  normalizedEmail: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const secret = String(env.EMAIL_UNSUBSCRIBE_SECRET || '');
  return crypto
    .createHmac('sha256', secret)
    .update(`${organizationId}.${normalizedEmail}`)
    .digest('hex');
}

export function unsubscribeUrl(
  organizationId: number,
  normalizedEmail: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!unsubscribeConfigured(env)) return null;
  const base = String(env.EMAIL_UNSUBSCRIBE_BASE_URL || env.APP_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const params = new URLSearchParams({
    org: String(organizationId),
    email: normalizedEmail,
    token: unsubscribeToken(organizationId, normalizedEmail, env),
  });
  return `${base}/api/email/unsubscribe?${params.toString()}`;
}

function verifyUnsubscribeToken(
  organizationId: number,
  normalizedEmail: string,
  token: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!String(env.EMAIL_UNSUBSCRIBE_SECRET || '').trim()) return false;
  const expected = unsubscribeToken(organizationId, normalizedEmail, env);
  const provided = String(token || '');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

export interface EmailGateResult {
  allowed: boolean;
  code: string;
  reason: string;
  domain?: DomainIdentity;
}
const gateOk = (domain?: DomainIdentity): EmailGateResult => ({
  allowed: true, code: 'OK', reason: 'Email gates passed', domain,
});
const gateBlock = (code: string, reason: string): EmailGateResult => ({
  allowed: false, code, reason,
});

/** SPF/DKIM/DMARC domain gate over Sprint 3 domain_identities. */
export async function checkEmailDomainGate(
  organizationId: number,
  fromEmail: string
): Promise<EmailGateResult> {
  const domainName = emailDomainOf(fromEmail);
  let domains: DomainIdentity[];
  try {
    domains = await listDomainIdentities(organizationId);
  } catch (err: any) {
    return gateBlock(
      'EMAIL_DOMAIN_STORE_UNAVAILABLE',
      'Email domain storage is unavailable (migration 0011 not applied); sending is blocked'
    );
  }
  const domain = domains.find(
    (d) => d.domain.trim().toLowerCase() === domainName
  );
  if (!domain) {
    return gateBlock(
      'EMAIL_DOMAIN_NOT_REGISTERED',
      `Sending domain ${domainName} is not registered for this organisation; add and verify it in the sender/domain setup first`
    );
  }
  const recordOk = (s: string) => s === 'present' || s === 'attested';
  if (
    domain.status !== 'verified' ||
    !recordOk(domain.spfStatus) ||
    !recordOk(domain.dkimStatus) ||
    !recordOk(domain.dmarcStatus)
  ) {
    return gateBlock(
      'EMAIL_DOMAIN_NOT_VERIFIED',
      `Sending domain ${domainName} is not verified (status ${domain.status}, SPF ${domain.spfStatus}, DKIM ${domain.dkimStatus}, DMARC ${domain.dmarcStatus}); SPF, DKIM and DMARC must all pass before sending`
    );
  }
  return gateOk(domain);
}

export async function emailConsentStatus(
  organizationId: number,
  normalizedEmail: string
): Promise<{ status: 'granted' | 'revoked' | 'expired' | 'unknown'; consent: EmailConsent | null }> {
  const rows = await listEmailConsents(organizationId);
  const consent =
    rows.find((r) => r.normalizedEmail === normalizedEmail) ?? null;
  if (!consent) return { status: 'unknown', consent: null };
  if (consent.status === 'revoked' || consent.revokedAt) {
    return { status: 'revoked', consent };
  }
  if (consent.expiresAt && new Date(consent.expiresAt).getTime() <= Date.now()) {
    return { status: 'expired', consent };
  }
  return { status: 'granted', consent };
}

export async function activeEmailSuppression(
  organizationId: number,
  normalizedEmail: string
): Promise<EmailSuppression | null> {
  const rows = await listEmailSuppressions(organizationId);
  return (
    rows.find((r) => r.normalizedEmail === normalizedEmail && !r.liftedAt) ?? null
  );
}

/**
 * Per-recipient marketing gate (consent + suppression + unsubscribe
 * readiness). Provider/domain gates are checked separately because
 * they are campaign-level configuration, not recipient eligibility.
 */
export async function checkEmailRecipientGate(params: {
  organizationId: number;
  toEmail: string;
  kind: 'marketing' | 'transactional';
  leadDoNotContact?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<EmailGateResult> {
  if (params.leadDoNotContact) {
    return gateBlock('DO_NOT_CONTACT', 'Lead is marked do-not-contact');
  }
  if (params.kind === 'transactional') return gateOk();
  const suppression = await activeEmailSuppression(
    params.organizationId,
    params.toEmail
  );
  if (suppression) {
    return gateBlock(
      'EMAIL_SUPPRESSED',
      `Recipient is suppressed (${suppression.reason} via ${suppression.source})`
    );
  }
  const consent = await emailConsentStatus(params.organizationId, params.toEmail);
  if (consent.status !== 'granted') {
    return gateBlock(
      consent.status === 'unknown'
        ? 'EMAIL_CONSENT_REQUIRED'
        : `EMAIL_CONSENT_${consent.status.toUpperCase()}`,
      consent.status === 'unknown'
        ? 'No email consent record for this recipient; record consent source/date before marketing email'
        : `Email consent is ${consent.status} for this recipient`
    );
  }
  if (!unsubscribeConfigured(params.env ?? process.env)) {
    return gateBlock(
      'EMAIL_UNSUBSCRIBE_NOT_CONFIGURED',
      'Marketing email requires a working unsubscribe link (EMAIL_UNSUBSCRIBE_SECRET + EMAIL_UNSUBSCRIBE_BASE_URL or APP_BASE_URL); sending is blocked until configured'
    );
  }
  return gateOk();
}

// ---------------------------------------------------------------------------
// Consent / suppression management
// ---------------------------------------------------------------------------

async function auditEmail(
  organizationId: number,
  actor: LeadManagementActor | null,
  ctx: LeadManagementCtx,
  action: string,
  resourceType: string,
  resourceId: string,
  outcome: 'success' | 'denied' | 'failed',
  reason: string | null,
  newData?: unknown
) {
  await recordAudit(getAuditStore(), {
    organizationId,
    userId: actor?.userId ?? null,
    actorEmail: actor?.email ?? null,
    actorRole: actor?.role ?? null,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    action,
    resourceType,
    resourceId,
    outcome,
    reason,
    ...(newData !== undefined ? { newData } : {}),
  });
}

export async function recordEmailConsent(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  input: any
) {
  const email = normalizeEmailAddress(input?.email);
  if (!email) throw bad('A valid email address is required', 'EMAIL_INVALID_ADDRESS');
  const source = String(input?.source || '').trim();
  if (!source) throw bad('Consent source is required (where/how consent was captured)', 'EMAIL_CONSENT_SOURCE_REQUIRED');
  const status = input?.status === 'revoked' ? 'revoked' : 'granted';
  const now = new Date();
  const saved = await upsertEmailConsent({
    id: null,
    organizationId,
    leadId: input?.leadId != null ? Number(input.leadId) : null,
    email,
    normalizedEmail: email,
    status,
    source: source.slice(0, 200),
    method: input?.method ? String(input.method).slice(0, 100) : null,
    scope: input?.scope ? String(input.scope).slice(0, 200) : null,
    proof: input?.proof ? String(input.proof).slice(0, 500) : null,
    capturedAt: input?.capturedAt ? new Date(input.capturedAt) : now,
    expiresAt: input?.expiresAt ? new Date(input.expiresAt) : null,
    revokedAt: status === 'revoked' ? now : null,
    recordedByUserId: actor.userId,
    createdAt: null,
    updatedAt: null,
  });
  if (status === 'revoked') {
    // Revocation is also suppression: honoured immediately everywhere.
    await upsertEmailSuppression({
      id: null, organizationId, email, normalizedEmail: email,
      reason: 'unsubscribe', source: 'consent_revoked',
      detail: source.slice(0, 200), suppressedAt: now,
      createdByUserId: actor.userId, liftedAt: null, liftedByUserId: null,
      createdAt: null, updatedAt: null,
    }).catch(() => null);
  }
  await auditEmail(organizationId, actor, ctx, 'email.consent_record', 'email_consent', email, 'success', null, { status, source });
  return { consent: publicConsent(saved!) };
}

function publicConsent(c: EmailConsent) {
  return {
    id: c.id, leadId: c.leadId, email: c.email, status: c.status,
    source: c.source, method: c.method, scope: c.scope,
    capturedAt: c.capturedAt?.toISOString() ?? null,
    expiresAt: c.expiresAt?.toISOString() ?? null,
    revokedAt: c.revokedAt?.toISOString() ?? null,
  };
}

export async function getEmailConsentStatusView(
  organizationId: number,
  emailRaw: string
) {
  const email = normalizeEmailAddress(emailRaw);
  if (!email) throw bad('A valid email address is required', 'EMAIL_INVALID_ADDRESS');
  const [consent, suppression] = await Promise.all([
    emailConsentStatus(organizationId, email),
    activeEmailSuppression(organizationId, email),
  ]);
  return {
    email,
    consentStatus: consent.status,
    consent: consent.consent ? publicConsent(consent.consent) : null,
    suppressed: Boolean(suppression),
    suppression: suppression ? publicSuppression(suppression) : null,
  };
}

function publicSuppression(s: EmailSuppression) {
  return {
    id: s.id, email: s.email, reason: s.reason, source: s.source,
    detail: s.detail,
    suppressedAt: s.suppressedAt?.toISOString() ?? null,
    liftedAt: s.liftedAt?.toISOString() ?? null,
  };
}

export async function listSuppressions(organizationId: number) {
  const rows = await listEmailSuppressions(organizationId);
  return { suppressions: rows.map(publicSuppression) };
}

export async function addSuppression(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  input: any
) {
  const email = normalizeEmailAddress(input?.email);
  if (!email) throw bad('A valid email address is required', 'EMAIL_INVALID_ADDRESS');
  const reason = ['unsubscribe', 'bounce', 'complaint', 'manual', 'invalid'].includes(
    String(input?.reason)
  )
    ? (String(input.reason) as EmailSuppression['reason'])
    : 'manual';
  const saved = await upsertEmailSuppression({
    id: null, organizationId, email, normalizedEmail: email, reason,
    source: String(input?.source || 'manual').slice(0, 100),
    detail: input?.detail ? String(input.detail).slice(0, 500) : null,
    suppressedAt: new Date(), createdByUserId: actor.userId,
    liftedAt: null, liftedByUserId: null, createdAt: null, updatedAt: null,
  });
  await auditEmail(organizationId, actor, ctx, 'email.suppression_add', 'email_suppression', email, 'success', null, { reason });
  return { suppression: publicSuppression(saved!) };
}

export async function liftSuppression(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  id: number
) {
  const rows = await listEmailSuppressions(organizationId);
  const existing = rows.find((r) => r.id === id);
  if (!existing) {
    throw new EmailError('NOT_FOUND', 404, 'Suppression not found in this organisation');
  }
  const updated = await updateEmailSuppression(organizationId, id, {
    liftedAt: new Date(),
    liftedByUserId: actor.userId,
  });
  await auditEmail(organizationId, actor, ctx, 'email.suppression_lift', 'email_suppression', existing.email, 'success', null, {});
  return { suppression: publicSuppression(updated!) };
}

/** Public signed unsubscribe (one-click POST; GET renders a confirm form). */
export async function processUnsubscribe(
  input: { org?: unknown; email?: unknown; token?: unknown },
  ctx: LeadManagementCtx
) {
  const organizationId = Number(input.org);
  const email = normalizeEmailAddress(input.email);
  if (!Number.isInteger(organizationId) || organizationId <= 0 || !email) {
    throw bad('Invalid unsubscribe link', 'EMAIL_UNSUBSCRIBE_INVALID');
  }
  if (!verifyUnsubscribeToken(organizationId, email, String(input.token || ''))) {
    throw new EmailError('EMAIL_UNSUBSCRIBE_INVALID', 403, 'Invalid or expired unsubscribe link');
  }
  const now = new Date();
  await upsertEmailSuppression({
    id: null, organizationId, email, normalizedEmail: email,
    reason: 'unsubscribe', source: 'unsubscribe_link', detail: null,
    suppressedAt: now, createdByUserId: null, liftedAt: null,
    liftedByUserId: null, createdAt: null, updatedAt: null,
  });
  const consent = await emailConsentStatus(organizationId, email);
  if (consent.consent) {
    await upsertEmailConsent({
      ...consent.consent,
      status: 'revoked',
      revokedAt: now,
    }).catch(() => null);
  }
  await auditEmail(organizationId, null, ctx, 'email.unsubscribe', 'email_suppression', email, 'success', null, { via: 'signed_link' });
  return { email, unsubscribed: true };
}

// ---------------------------------------------------------------------------
// Enqueue + durable job handler
// ---------------------------------------------------------------------------

export interface EnqueueEmailInput {
  leadId?: number | null;
  campaignId?: number | null;
  campaignRecipientId?: number | null;
  toEmail: string;
  fromEmail: string;
  fromName?: string | null;
  subject: string;
  bodyText: string;
  bodyHtml?: string | null;
  kind?: 'marketing' | 'transactional';
  idempotencyKey: string;
  runAfter?: Date;
  /** Campaign launch already ran per-recipient gates; handler re-checks. */
  skipEnqueueRecipientGate?: boolean;
}

function publicAttempt(a: EmailSendAttempt) {
  return {
    id: a.id, leadId: a.leadId, campaignId: a.campaignId,
    campaignRecipientId: a.campaignRecipientId, jobId: a.jobId,
    toEmail: a.toEmail, fromEmail: a.fromEmail, subject: a.subject,
    kind: a.kind, status: a.status, provider: a.provider,
    providerMessageId: a.providerMessageId,
    errorCode: a.errorCode, errorMessage: a.errorMessage,
    sentAt: a.sentAt?.toISOString() ?? null,
    createdAt: a.createdAt?.toISOString() ?? null,
    updatedAt: a.updatedAt?.toISOString() ?? null,
  };
}

export async function emailProviderStatus(organizationId: number) {
  const config = emailProviderConfig();
  let domains: DomainIdentity[] = [];
  let domainStoreAvailable = true;
  try {
    domains = await listDomainIdentities(organizationId);
  } catch {
    domainStoreAvailable = false;
  }
  return {
    providerConfigured: config.configured,
    providerName: config.configured ? config.name : null,
    unsubscribeConfigured: unsubscribeConfigured(),
    domainStoreAvailable,
    domains: domains.map((d) => ({
      id: d.id, domain: d.domain, status: d.status,
      spfStatus: d.spfStatus, dkimStatus: d.dkimStatus,
      dmarcStatus: d.dmarcStatus,
      sendable:
        d.status === 'verified' &&
        ['present', 'attested'].includes(d.spfStatus) &&
        ['present', 'attested'].includes(d.dkimStatus) &&
        ['present', 'attested'].includes(d.dmarcStatus),
    })),
    note: config.configured
      ? 'Email provider is configured; sends still pass domain, consent/suppression, unsubscribe and plan gates.'
      : 'No email provider is configured (EMAIL_PROVIDER_URL + EMAIL_PROVIDER_API_KEY); email sending fails closed and nothing is sent.',
  };
}

export async function enqueueEmail(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  input: EnqueueEmailInput
) {
  const toEmail = normalizeEmailAddress(input.toEmail);
  const fromEmail = normalizeEmailAddress(input.fromEmail);
  if (!toEmail) throw bad('A valid recipient email address is required', 'EMAIL_INVALID_ADDRESS');
  if (!fromEmail) throw bad('A valid From email address is required', 'EMAIL_INVALID_FROM');
  const subject = String(input.subject || '').trim();
  const bodyText = String(input.bodyText || '').trim();
  if (!subject || subject.length > 300) throw bad('Subject is required (max 300 characters)');
  if (!bodyText || bodyText.length > 50_000) throw bad('Email body is required (max 50,000 characters)');
  const idempotencyKey = String(input.idempotencyKey || '').trim();
  if (!idempotencyKey) throw bad('idempotencyKey is required', 'MISSING_IDEMPOTENCY_KEY');
  const kind = input.kind === 'transactional' ? 'transactional' : 'marketing';

  let lead: any = null;
  if (input.leadId != null) {
    lead = await getDbLeadById(input.leadId).catch(() => null);
    if (!lead || lead.deletedAt) {
      throw new EmailError('NOT_FOUND', 404, 'Lead not found in this organisation');
    }
    if (
      !canUserAccessLead(
        { id: actor.userId, role: actor.role, organizationId },
        {
          assignedUserId: lead.assignedUserId,
          organizationId: lead.organizationId,
          deletedAt: lead.deletedAt,
        }
      )
    ) {
      throw new EmailError('NOT_FOUND', 404, 'Lead not found in this organisation');
    }
  }

  const config = emailProviderConfig();
  if (!config.configured) {
    await auditEmail(organizationId, actor, ctx, 'email.enqueue', 'email_attempt', toEmail, 'denied', 'EMAIL_PROVIDER_NOT_CONFIGURED');
    throw new EmailError(
      'EMAIL_PROVIDER_NOT_CONFIGURED', 503,
      'Email provider is not configured (EMAIL_PROVIDER_URL + EMAIL_PROVIDER_API_KEY); nothing was queued or sent'
    );
  }
  const domainGate = await checkEmailDomainGate(organizationId, fromEmail);
  if (!domainGate.allowed) {
    await auditEmail(organizationId, actor, ctx, 'email.enqueue', 'email_attempt', toEmail, 'denied', domainGate.code);
    throw new EmailError(domainGate.code, 403, domainGate.reason);
  }
  if (!input.skipEnqueueRecipientGate) {
    const recipientGate = await checkEmailRecipientGate({
      organizationId, toEmail, kind,
      leadDoNotContact: Boolean(lead?.doNotContact),
    });
    if (!recipientGate.allowed) {
      await auditEmail(organizationId, actor, ctx, 'email.enqueue', 'email_attempt', toEmail, 'denied', recipientGate.code);
      throw new EmailError(recipientGate.code, 403, recipientGate.reason);
    }
  }

  const attempt = await insertEmailSendAttempt({
    id: null, organizationId,
    leadId: input.leadId ?? null,
    campaignId: input.campaignId ?? null,
    campaignRecipientId: input.campaignRecipientId ?? null,
    jobId: null, idempotencyKey, toEmail, fromEmail,
    fromName: input.fromName ? String(input.fromName).slice(0, 120) : null,
    subject, bodyText,
    bodyHtml: input.bodyHtml ? String(input.bodyHtml).slice(0, 100_000) : null,
    kind, status: 'queued', provider: config.name,
    providerMessageId: null, errorCode: null, errorMessage: null,
    sentAt: null, createdByUserId: actor.userId,
    createdAt: null, updatedAt: null,
  });
  if (!attempt) {
    // Duplicate idempotency key: return the existing attempt, no new job.
    const existing = (await listEmailSendAttempts(organizationId)).find(
      (a) => a.idempotencyKey === idempotencyKey
    );
    return { attempt: existing ? publicAttempt(existing) : null, duplicate: true };
  }
  const { job, duplicate } = await getJobStore().enqueue({
    organizationId,
    jobType: 'email',
    idempotencyKey: `email:${idempotencyKey}`,
    payload: {
      attemptId: attempt.id,
      campaignRecipientId: input.campaignRecipientId ?? null,
      _actor: {
        id: actor.userId, email: actor.email, role: actor.role,
        organizationId,
      },
    },
    campaignId: input.campaignId != null ? `campaign:${input.campaignId}` : null,
    leadId: input.leadId ?? null,
    runAfter: input.runAfter,
    createdByUserId: actor.userId,
  });
  const linked =
    (await updateEmailSendAttempt(organizationId, attempt.id!, { jobId: job.id })) ??
    attempt;
  await auditEmail(organizationId, actor, ctx, 'email.enqueue', 'email_attempt', String(attempt.id), 'success', null, {
    toEmail, fromEmail, kind, jobId: job.id, duplicate,
  });
  return { attempt: publicAttempt(linked), jobId: job.id, duplicate };
}

export async function listAttempts(
  organizationId: number,
  opts: { leadId?: number | null; limit?: number } = {}
) {
  const limit = Math.min(Math.max(Number(opts.limit ?? 50) || 50, 1), 200);
  let rows = await listEmailSendAttempts(organizationId);
  if (opts.leadId != null) rows = rows.filter((r) => r.leadId === opts.leadId);
  const sorted = [...rows].sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
  return { attempts: sorted.slice(0, limit).map(publicAttempt), total: sorted.length };
}

async function markRecipientOutcome(
  organizationId: number,
  recipientId: number | null,
  status: 'sent' | 'blocked' | 'failed' | 'unknown',
  code: string | null,
  reason: string | null,
  providerRef: string | null
) {
  if (recipientId == null) return;
  await updateCampaignRecipient(organizationId, recipientId, {
    status,
    blockCode: status === 'blocked' ? code : null,
    blockReason: status === 'blocked' ? reason : null,
    providerRef,
    outcomeAt: new Date(),
  }).catch(() => null);
}

/**
 * Durable-queue email handler. Re-checks every gate at send time
 * (consent may have been revoked after enqueue), cap-checks, sends via
 * the env-configured provider, meters, and records the outcome on the
 * attempt + campaign recipient. Gate blocks are terminal; provider
 * timeout/5xx parks the job UNKNOWN (never blind-resent).
 */
export async function emailJobHandler(job: OutboundJob) {
  const organizationId = job.organizationId;
  const attemptId = Number((job.payload as any)?.attemptId);
  const actorRaw: any = (job.payload as any)?._actor || {};
  const actor: LeadManagementActor = {
    userId: Number(actorRaw.id ?? job.createdByUserId ?? 0),
    email: String(actorRaw.email || ''),
    role: String(actorRaw.role || ''),
  };
  const ctx: LeadManagementCtx = { ip: 'job-queue', userAgent: null };
  if (!Number.isInteger(attemptId) || attemptId <= 0) {
    const err: any = new Error('email job payload is missing attemptId');
    err.terminal = true;
    throw err;
  }
  const attempt = await getEmailSendAttempt(organizationId, attemptId);
  if (!attempt) {
    const err: any = new Error(`Email attempt ${attemptId} not found`);
    err.terminal = true;
    throw err;
  }
  if (attempt.status === 'sent') {
    return {
      result: { attemptId, status: 'sent', duplicate: true },
      providerRef: attempt.providerMessageId,
    };
  }

  const blockTerminal = async (code: string, reason: string) => {
    await updateEmailSendAttempt(organizationId, attemptId, {
      status: 'blocked', errorCode: code, errorMessage: reason,
    }).catch(() => null);
    await markRecipientOutcome(
      organizationId, attempt.campaignRecipientId, 'blocked', code, reason, null
    );
    await auditEmail(organizationId, actor, ctx, 'email.send', 'email_attempt', String(attemptId), 'denied', code, { toEmail: attempt.toEmail });
    const err: any = new Error(reason);
    err.terminal = true;
    err.code = code;
    throw err;
  };

  const config = emailProviderConfig();
  if (!config.configured || !config.url) {
    await blockTerminal(
      'EMAIL_PROVIDER_NOT_CONFIGURED',
      'Email provider is not configured; nothing was sent'
    );
  }
  const domainGate = await checkEmailDomainGate(organizationId, attempt.fromEmail);
  if (!domainGate.allowed) await blockTerminal(domainGate.code, domainGate.reason);

  let lead: any = null;
  if (attempt.leadId != null) {
    lead = await getDbLeadById(attempt.leadId).catch(() => null);
  }
  const recipientGate = await checkEmailRecipientGate({
    organizationId,
    toEmail: attempt.toEmail,
    kind: attempt.kind,
    leadDoNotContact: Boolean(lead?.doNotContact),
  });
  if (!recipientGate.allowed) {
    await blockTerminal(recipientGate.code, recipientGate.reason);
  }

  const cap = await checkUsageCap({
    organizationId,
    metric: USAGE_METRICS.EMAIL_SENT,
    units: 1,
    actor: {
      userId: actor.userId || null,
      actorEmail: actor.email || null,
      actorRole: actor.role || null,
    },
  });
  if (!cap.allowed) await blockTerminal(cap.code, cap.reason);

  await updateEmailSendAttempt(organizationId, attemptId, { status: 'sending' })
    .catch(() => null);

  const unsub = attempt.kind === 'marketing'
    ? unsubscribeUrl(organizationId, attempt.toEmail)
    : null;
  const footer = unsub
    ? `\n\n---\nYou are receiving this because you consented to email from us. Unsubscribe: ${unsub}`
    : '';
  const headers: Record<string, string> = {};
  if (unsub) {
    headers['List-Unsubscribe'] = `<${unsub}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let res: Response;
  try {
    res = await doFetch(config.url!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${String(process.env.EMAIL_PROVIDER_API_KEY || '')}`,
      },
      body: JSON.stringify({
        from: { email: attempt.fromEmail, name: attempt.fromName || undefined },
        to: [{ email: attempt.toEmail }],
        subject: attempt.subject,
        text: attempt.bodyText + footer,
        ...(attempt.bodyHtml ? { html: attempt.bodyHtml } : {}),
        headers,
        idempotencyKey: attempt.idempotencyKey,
      }),
      signal: controller.signal,
    });
  } catch (err: any) {
    await updateEmailSendAttempt(organizationId, attemptId, {
      status: 'unknown',
      errorCode: 'EMAIL_PROVIDER_UNKNOWN',
      errorMessage: 'Provider outcome unknown (timeout/network); parked for operator resolution, not resent',
    }).catch(() => null);
    await markRecipientOutcome(
      organizationId, attempt.campaignRecipientId, 'unknown',
      'EMAIL_PROVIDER_UNKNOWN', 'Provider outcome unknown', null
    );
    await auditEmail(organizationId, actor, ctx, 'email.send', 'email_attempt', String(attemptId), 'failed', 'EMAIL_PROVIDER_UNKNOWN');
    throw new UnknownOutcomeError(
      'Email provider outcome unknown (timeout/network); job parked, not resent',
      null
    );
  } finally {
    clearTimeout(timer);
  }

  const json: any = await res.json().catch(() => ({}));
  if (res.status >= 500) {
    await updateEmailSendAttempt(organizationId, attemptId, {
      status: 'unknown',
      errorCode: 'EMAIL_PROVIDER_UNKNOWN',
      errorMessage: `Provider HTTP ${res.status}; outcome unknown, parked for operator resolution`,
    }).catch(() => null);
    await markRecipientOutcome(
      organizationId, attempt.campaignRecipientId, 'unknown',
      'EMAIL_PROVIDER_UNKNOWN', `Provider HTTP ${res.status}`, null
    );
    await auditEmail(organizationId, actor, ctx, 'email.send', 'email_attempt', String(attemptId), 'failed', 'EMAIL_PROVIDER_UNKNOWN');
    throw new UnknownOutcomeError(
      `Email provider HTTP ${res.status}; outcome unknown, job parked`,
      null
    );
  }
  if (!res.ok) {
    const detail = String(json?.error || json?.message || `Provider HTTP ${res.status}`).slice(0, 500);
    await updateEmailSendAttempt(organizationId, attemptId, {
      status: 'failed', errorCode: 'EMAIL_PROVIDER_REJECTED', errorMessage: detail,
    }).catch(() => null);
    await markRecipientOutcome(
      organizationId, attempt.campaignRecipientId, 'failed',
      'EMAIL_PROVIDER_REJECTED', detail, null
    );
    await auditEmail(organizationId, actor, ctx, 'email.send', 'email_attempt', String(attemptId), 'failed', 'EMAIL_PROVIDER_REJECTED', { detail });
    const err: any = new Error(detail);
    err.terminal = true;
    err.code = 'EMAIL_PROVIDER_REJECTED';
    throw err;
  }

  const providerMessageId = String(json?.id || json?.messageId || '').trim() || null;
  await updateEmailSendAttempt(organizationId, attemptId, {
    status: 'sent',
    provider: config.name,
    providerMessageId,
    errorCode: null,
    errorMessage: null,
    sentAt: new Date(),
  }).catch(() => null);
  await markRecipientOutcome(
    organizationId, attempt.campaignRecipientId, 'sent', null, null, providerMessageId
  );
  await meterEmailSent({
    organizationId,
    providerMessageId,
    jobId: job.id,
    actor: {
      userId: actor.userId || null,
      actorEmail: actor.email || null,
      actorRole: actor.role || null,
    },
  }).catch((err: any) =>
    console.error('[email] metering failed:', err?.message || err)
  );
  if (attempt.leadId != null) {
    await addDbLeadEmail(attempt.leadId, {
      organizationId,
      subject: attempt.subject,
      body: attempt.bodyText,
      status: 'Sent',
      provider: config.name,
      external_message_id: providerMessageId || `job:${job.id}`,
    }).catch(() => null);
  }
  await auditEmail(organizationId, actor, ctx, 'email.send', 'email_attempt', String(attemptId), 'success', null, {
    toEmail: attempt.toEmail, provider: config.name, providerMessageId,
  });
  if (attempt.campaignId != null) {
    const campaign = await getCampaign(organizationId, attempt.campaignId).catch(() => null);
    if (campaign && ['running', 'scheduled'].includes(campaign.status)) {
      const recipients = await listCampaignRecipients(organizationId, attempt.campaignId);
      if (
        recipients.length > 0 &&
        !recipients.some((r) => r.status === 'queued' || r.status === 'pending')
      ) {
        await updateCampaign(organizationId, attempt.campaignId, {
          status: 'completed',
          completedAt: new Date(),
        }).catch(() => null);
      }
    }
  }
  return {
    result: { attemptId, status: 'sent', providerMessageId },
    providerRef: providerMessageId,
  };
}
