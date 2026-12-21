/**
 * Per-tenant numbers + campaign builder (Sprint 4 batch C, MCA-039).
 *
 * Numbers: org_sender_assignments binds a VERIFIED sender-registry
 * identity (Sprint 2 MCA-014 / Sprint 3 MCA-030) to an org/channel/
 * purpose. Assignment requires evaluateSender() to pass for that
 * channel — an unverified, suspended, type-mismatched or 10DLC-
 * incomplete number can never become an org's campaign number. The SMS
 * dispatch path additionally accepts the org's verified registry
 * number as an authorised From (see server.ts); the env allowlist
 * behaviour for everyone else is unchanged.
 *
 * Campaigns: segment/smart-list audience (batch A) or explicit lead
 * ids, a message template with a whitelisted placeholder set, and an
 * optional schedule. Launch evaluates EVERY recipient against the
 * gates before queueing — consent/suppression, do-not-contact,
 * compliance (quiet hours delay the job instead of blocking; caps
 * block), sender/domain/provider configuration, and the plan usage
 * cap cumulatively — then enqueues eligible recipients on the Sprint 2
 * durable queue. Ineligible recipients are recorded blocked with a
 * machine-readable reason; launch returns reason counts. There is no
 * bypass flag. Dispatch re-checks the same gates (SMS dispatch path /
 * email job handler), so a consent revoked after launch still blocks.
 *
 * Pause/resume/cancel act on the durable queue jobs for the campaign
 * and mirror onto campaign + recipient rows. Progress is derived from
 * recipient rows + queue counts, never browser state.
 */
import {
  checkOutboundConsentGate,
  normalizePhoneToE164,
} from '../db/repository.js';
import {
  getSenderIdentity,
  listSenderIdentities,
  getAuditStore,
  getContactFrequencyCounts,
} from '../db/sprint2Repository.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import {
  getCampaign,
  getOrgSenderAssignment,
  insertCampaign,
  insertCampaignRecipient,
  insertOrgSenderAssignment,
  listCampaignRecipients,
  listCampaigns,
  listOrgSenderAssignments,
  updateCampaign,
  updateCampaignRecipient,
  updateOrgSenderAssignment,
  type Campaign,
  type CampaignRecipient,
  type OrgSenderAssignment,
} from '../db/leadManagementRepository.js';
import { recordAudit } from './auditLog.js';
import {
  checkComplianceGate,
  complianceConfigFromEnv,
  complianceGateEnforced,
  nextAllowedSendTime,
  timezoneForLead,
} from './complianceGate.js';
import {
  LeadManagementError,
  resolveLeadAudience,
  resolveSegmentAudience,
  type LeadManagementActor,
  type LeadManagementCtx,
  type NormalizedLead,
} from './leadManagementService.js';
import { evaluateSender, normalizeE164 } from './senderRegistry.js';
import {
  consentExemptionApplies, exemptionsFor, resolveActorCompliance,
} from './userComplianceOverrides.js';
import {
  checkUsageCap,
  countSmsSegments,
  USAGE_METRICS,
} from './usageMetering.js';
import {
  checkEmailDomainGate,
  checkEmailRecipientGate,
  emailProviderConfig,
  enqueueEmail,
  normalizeEmailAddress,
} from './emailSendingService.js';

export class CampaignError extends LeadManagementError {}

const bad = (msg: string, code = 'CAMPAIGN_BAD_REQUEST') =>
  new CampaignError(code, 400, msg);
const notFound = (what: string) =>
  new CampaignError('NOT_FOUND', 404, `${what} not found in this organisation`);

export const MAX_CAMPAIGN_RECIPIENTS = 5_000;

async function auditCampaign(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  action: string,
  resourceType: string,
  resourceId: string,
  outcome: 'success' | 'denied' | 'failed' = 'success',
  reason: string | null = null,
  newData?: unknown
) {
  await recordAudit(getAuditStore(), {
    organizationId,
    userId: actor.userId,
    actorEmail: actor.email,
    actorRole: actor.role,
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

// ---------------------------------------------------------------------------
// Per-tenant number assignment (verified sender required)
// ---------------------------------------------------------------------------

function publicAssignment(
  a: OrgSenderAssignment,
  senderPhone: string | null,
  senderStatus: string | null
) {
  return {
    id: a.id,
    senderIdentityId: a.senderIdentityId,
    senderPhone,
    senderVerificationStatus: senderStatus,
    channel: a.channel,
    purpose: a.purpose,
    isDefault: a.isDefault,
    notes: a.notes,
    archived: Boolean(a.archivedAt),
    createdAt: a.createdAt?.toISOString() ?? null,
    updatedAt: a.updatedAt?.toISOString() ?? null,
  };
}

export async function listNumberAssignments(organizationId: number) {
  const [assignments, senders] = await Promise.all([
    listOrgSenderAssignments(organizationId),
    listSenderIdentities(organizationId),
  ]);
  const byId = new Map(senders.map((s) => [s.id, s]));
  return {
    assignments: assignments
      .filter((a) => !a.archivedAt)
      .map((a) =>
        publicAssignment(
          a,
          byId.get(a.senderIdentityId)?.phoneE164 ?? null,
          byId.get(a.senderIdentityId)?.verificationStatus ?? null
        )
      ),
    senders: senders.map((s) => ({
      id: s.id,
      phoneE164: s.phoneE164,
      senderType: s.senderType,
      channel: s.channel,
      verificationStatus: s.verificationStatus,
      assignableSms: evaluateSender([s], {
        organizationId, fromNumber: s.phoneE164, channel: 'sms',
      }).allowed,
      assignableVoice: evaluateSender([s], {
        organizationId, fromNumber: s.phoneE164, channel: 'voice',
      }).allowed,
    })),
  };
}

export async function assignNumber(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  input: any
) {
  const senderIdentityId = Number(input?.senderIdentityId);
  if (!Number.isInteger(senderIdentityId) || senderIdentityId <= 0) {
    throw bad('senderIdentityId is required', 'SENDER_ID_REQUIRED');
  }
  const channel = input?.channel === 'voice' ? 'voice' : 'sms';
  const purpose = String(input?.purpose || 'default').trim().toLowerCase().slice(0, 64) || 'default';
  const sender = await getSenderIdentity(organizationId, senderIdentityId);
  if (!sender) throw notFound('Sender identity');
  const verdict = evaluateSender([sender], {
    organizationId,
    fromNumber: sender.phoneE164,
    channel,
  });
  if (!verdict.allowed) {
    await auditCampaign(
      organizationId, actor, ctx, 'number.assign', 'sender_identity',
      String(senderIdentityId), 'denied', verdict.code,
      { channel, purpose, phoneE164: sender.phoneE164 }
    );
    throw new CampaignError(
      verdict.code, 403,
      `Number cannot be assigned: ${verdict.reason}. Only a verified sender may be assigned to an organisation.`
    );
  }
  // One live assignment per org/channel/purpose: archive the previous.
  const existing = await listOrgSenderAssignments(organizationId);
  for (const row of existing) {
    if (!row.archivedAt && row.channel === channel && row.purpose === purpose && row.id) {
      await updateOrgSenderAssignment(organizationId, row.id, {
        archivedAt: new Date(),
      });
    }
  }
  const saved = await insertOrgSenderAssignment({
    id: null,
    organizationId,
    senderIdentityId,
    channel,
    purpose,
    isDefault: input?.isDefault !== false,
    assignedByUserId: actor.userId,
    notes: input?.notes ? String(input.notes).slice(0, 500) : null,
    archivedAt: null,
    createdAt: null,
    updatedAt: null,
  });
  await auditCampaign(
    organizationId, actor, ctx, 'number.assign', 'org_sender_assignment',
    String(saved!.id), 'success', null,
    { senderIdentityId, phoneE164: sender.phoneE164, channel, purpose }
  );
  return {
    assignment: publicAssignment(saved!, sender.phoneE164, sender.verificationStatus),
  };
}

export async function removeNumberAssignment(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  id: number
) {
  const existing = await getOrgSenderAssignment(organizationId, id);
  if (!existing || existing.archivedAt) throw notFound('Number assignment');
  const updated = await updateOrgSenderAssignment(organizationId, id, {
    archivedAt: new Date(),
  });
  await auditCampaign(
    organizationId, actor, ctx, 'number.unassign', 'org_sender_assignment',
    String(id), 'success', null, { channel: existing.channel, purpose: existing.purpose }
  );
  return { assignment: publicAssignment(updated!, null, null), archived: true };
}

/** Resolve the org's assigned verified sender for a channel, if any. */
export async function resolveAssignedSender(
  organizationId: number,
  channel: 'sms' | 'voice',
  purpose = 'default'
) {
  const assignments = await listOrgSenderAssignments(organizationId);
  const live = assignments.filter(
    (a) => !a.archivedAt && a.channel === channel
  );
  const chosen =
    live.find((a) => a.purpose === purpose) ??
    live.find((a) => a.isDefault) ??
    live[0];
  if (!chosen) return null;
  const sender = await getSenderIdentity(organizationId, chosen.senderIdentityId);
  if (!sender) return null;
  const verdict = evaluateSender([sender], {
    organizationId, fromNumber: sender.phoneE164, channel,
  });
  return verdict.allowed ? { assignment: chosen, sender } : null;
}

// ---------------------------------------------------------------------------
// Campaign builder
// ---------------------------------------------------------------------------

export const TEMPLATE_PLACEHOLDERS = [
  'business_name', 'contact_name', 'city', 'state', 'phone', 'email',
] as const;

export function validateTemplate(template: string): string[] {
  const used = [...template.matchAll(/\{\{\s*([a-z_]+)\s*\}\}/gi)].map((m) =>
    m[1].toLowerCase()
  );
  const unknown = used.filter(
    (p) => !(TEMPLATE_PLACEHOLDERS as readonly string[]).includes(p)
  );
  if (unknown.length) {
    throw bad(
      `Unknown template placeholder(s): ${[...new Set(unknown)].join(', ')}. Allowed: ${TEMPLATE_PLACEHOLDERS.map((p) => `{{${p}}}`).join(', ')}`,
      'CAMPAIGN_TEMPLATE_PLACEHOLDER'
    );
  }
  return [...new Set(used)];
}

export function renderTemplate(template: string, lead: NormalizedLead): string {
  const raw = lead.raw || {};
  const values: Record<string, string> = {
    business_name: lead.businessName || 'there',
    contact_name: lead.contactName || lead.businessName || 'there',
    city: lead.city || '',
    state: lead.state || '',
    phone: String(raw.phone || ''),
    email: String(raw.email || ''),
  };
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_m, key) =>
    values[String(key).toLowerCase()] ?? ''
  );
}

function publicCampaign(c: Campaign) {
  return {
    id: c.id,
    name: c.name,
    channel: c.channel,
    status: c.status,
    segmentId: c.segmentId,
    audienceType: c.audienceType,
    leadIds: c.leadIds ?? [],
    senderIdentityId: c.senderIdentityId,
    fromNumber: c.fromNumber,
    fromEmail: c.fromEmail,
    fromName: c.fromName,
    domainIdentityId: c.domainIdentityId,
    subject: c.subject,
    messageTemplate: c.messageTemplate,
    kind: c.kind,
    scheduledAt: c.scheduledAt?.toISOString() ?? null,
    startedAt: c.startedAt?.toISOString() ?? null,
    completedAt: c.completedAt?.toISOString() ?? null,
    audienceCount: c.audienceCount,
    eligibleCount: c.eligibleCount,
    blockedCount: c.blockedCount,
    blockedReasons: c.blockedReasons ?? {},
    createdByUserId: c.createdByUserId,
    createdAt: c.createdAt?.toISOString() ?? null,
    updatedAt: c.updatedAt?.toISOString() ?? null,
  };
}

export async function createCampaign(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  input: any
) {
  const name = String(input?.name || '').trim();
  if (!name || name.length > 160) throw bad('Campaign name is required (max 160 characters)');
  const channel = input?.channel === 'email' ? 'email' : input?.channel === 'sms' ? 'sms' : null;
  if (!channel) throw bad('channel must be sms or email', 'CAMPAIGN_CHANNEL');
  const messageTemplate = String(input?.messageTemplate || '').trim();
  if (!messageTemplate || messageTemplate.length > 10_000) {
    throw bad('messageTemplate is required (max 10,000 characters)');
  }
  validateTemplate(messageTemplate);
  const segmentId = input?.segmentId != null ? Number(input.segmentId) : null;
  const leadIdsRaw = Array.isArray(input?.leadIds) ? input.leadIds : [];
  const leadIds: number[] = [...new Set<number>(leadIdsRaw.map((v: any) => Number(v)).filter((n: number) => Number.isInteger(n) && n > 0))];
  if (segmentId == null && leadIds.length === 0) {
    throw bad('Choose an audience: segmentId (smart list) or leadIds', 'CAMPAIGN_AUDIENCE_REQUIRED');
  }
  if (segmentId != null && leadIds.length > 0) {
    throw bad('Choose one audience: segmentId or leadIds, not both', 'CAMPAIGN_AUDIENCE_AMBIGUOUS');
  }
  if (leadIds.length > MAX_CAMPAIGN_RECIPIENTS) {
    throw bad(`Audience exceeds the ${MAX_CAMPAIGN_RECIPIENTS}-recipient campaign ceiling`, 'CAMPAIGN_AUDIENCE_TOO_LARGE');
  }
  let subject: string | null = null;
  let fromEmail: string | null = null;
  if (channel === 'email') {
    subject = String(input?.subject || '').trim();
    if (!subject || subject.length > 300) throw bad('Email campaigns require a subject (max 300 characters)');
    validateTemplate(subject);
    fromEmail = normalizeEmailAddress(input?.fromEmail);
    if (!fromEmail) throw bad('Email campaigns require a valid fromEmail on a verified domain', 'EMAIL_INVALID_FROM');
  }
  const scheduledAt = input?.scheduledAt ? new Date(input.scheduledAt) : null;
  if (scheduledAt && Number.isNaN(scheduledAt.getTime())) {
    throw bad('scheduledAt must be a valid date/time', 'CAMPAIGN_SCHEDULE_INVALID');
  }
  const idempotencyKey = input?.idempotencyKey
    ? String(input.idempotencyKey).trim().slice(0, 200)
    : null;
  const saved = await insertCampaign({
    id: null,
    organizationId,
    name,
    channel,
    status: 'draft',
    segmentId,
    audienceType: segmentId != null ? 'segment' : 'lead_ids',
    leadIds,
    senderIdentityId: input?.senderIdentityId != null ? Number(input.senderIdentityId) : null,
    fromNumber: input?.fromNumber ? normalizeE164(String(input.fromNumber)) : null,
    fromEmail,
    fromName: input?.fromName ? String(input.fromName).slice(0, 120) : null,
    domainIdentityId: input?.domainIdentityId != null ? Number(input.domainIdentityId) : null,
    subject,
    messageTemplate,
    kind: input?.kind === 'transactional' ? 'transactional' : 'marketing',
    scheduledAt,
    startedAt: null,
    completedAt: null,
    audienceCount: 0,
    eligibleCount: 0,
    blockedCount: 0,
    blockedReasons: {},
    idempotencyKey,
    createdByUserId: actor.userId,
    createdAt: null,
    updatedAt: null,
  });
  if (!saved) {
    const existing = (await listCampaigns(organizationId)).find(
      (c) => c.idempotencyKey === idempotencyKey
    );
    return { campaign: existing ? publicCampaign(existing) : null, duplicate: true };
  }
  await auditCampaign(
    organizationId, actor, ctx, 'campaign.create', 'campaign', String(saved.id),
    'success', null, { channel, audienceType: saved.audienceType, segmentId }
  );
  return { campaign: publicCampaign(saved), duplicate: false };
}

export async function listCampaignsView(organizationId: number) {
  const rows = await listCampaigns(organizationId);
  const sorted = [...rows].sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
  return { campaigns: sorted.map(publicCampaign) };
}

async function requireCampaign(organizationId: number, id: number): Promise<Campaign> {
  if (!Number.isInteger(id) || id <= 0) throw bad('A numeric campaign id is required');
  const campaign = await getCampaign(organizationId, id);
  if (!campaign) throw notFound('Campaign');
  return campaign;
}

function recipientCounts(recipients: CampaignRecipient[]) {
  const byStatus: Record<string, number> = {};
  const blockedReasons: Record<string, number> = {};
  for (const r of recipients) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    if (r.status === 'blocked' && r.blockCode) {
      blockedReasons[r.blockCode] = (blockedReasons[r.blockCode] ?? 0) + 1;
    }
  }
  return { byStatus, blockedReasons, total: recipients.length };
}

export async function getCampaignView(organizationId: number, id: number) {
  const campaign = await requireCampaign(organizationId, id);
  const recipients = await listCampaignRecipients(organizationId, id);
  const progress = await getJobStore()
    .campaignProgress(organizationId, `campaign:${id}`)
    .catch(() => null);
  return {
    campaign: publicCampaign(campaign),
    recipients: recipientCounts(recipients),
    queueProgress: progress,
  };
}

export async function listCampaignRecipientsView(
  organizationId: number,
  id: number,
  opts: { status?: string; limit?: number; offset?: number } = {}
) {
  await requireCampaign(organizationId, id);
  let rows = await listCampaignRecipients(organizationId, id);
  if (opts.status) rows = rows.filter((r) => r.status === opts.status);
  const limit = Math.min(Math.max(Number(opts.limit ?? 100) || 100, 1), 500);
  const offset = Math.max(Number(opts.offset ?? 0) || 0, 0);
  return {
    recipients: rows.slice(offset, offset + limit).map((r) => ({
      id: r.id, leadId: r.leadId, channel: r.channel,
      destination: r.destination, status: r.status,
      blockCode: r.blockCode, blockReason: r.blockReason,
      jobId: r.jobId, providerRef: r.providerRef,
      outcomeAt: r.outcomeAt?.toISOString() ?? null,
    })),
    total: rows.length,
    limit,
    offset,
  };
}

// ---------------------------------------------------------------------------
// Audience + per-recipient gate evaluation
// ---------------------------------------------------------------------------

interface EvaluatedRecipient {
  lead: NormalizedLead;
  destination: string;
  rendered: string;
  renderedSubject: string | null;
  eligible: boolean;
  blockCode: string | null;
  blockReason: string | null;
  runAfter: Date | null;
  segments: number;
}

async function resolveAudience(
  organizationId: number,
  actor: LeadManagementActor,
  campaign: Campaign
): Promise<{ leads: NormalizedLead[]; truncated: boolean; missingIds: string[] }> {
  if (campaign.audienceType === 'segment' && campaign.segmentId != null) {
    const resolved = await resolveSegmentAudience(
      organizationId, actor, campaign.segmentId
    );
    return { leads: resolved.leads, truncated: resolved.truncated, missingIds: [] };
  }
  const resolved = await resolveLeadAudience(
    organizationId, actor, campaign.leadIds ?? []
  );
  return { leads: resolved.leads, truncated: false, missingIds: resolved.missingIds };
}

async function resolveCampaignSender(
  organizationId: number,
  campaign: Campaign
): Promise<{ fromNumber: string; senderIdentityId: number | null }> {
  if (campaign.senderIdentityId != null) {
    const sender = await getSenderIdentity(organizationId, campaign.senderIdentityId);
    if (!sender) throw notFound('Sender identity');
    const verdict = evaluateSender([sender], {
      organizationId, fromNumber: sender.phoneE164, channel: 'sms',
    });
    if (!verdict.allowed) {
      throw new CampaignError(verdict.code, 403, `Campaign sender cannot send: ${verdict.reason}`);
    }
    return { fromNumber: sender.phoneE164, senderIdentityId: sender.id ?? null };
  }
  if (campaign.fromNumber) {
    const senders = await listSenderIdentities(organizationId);
    const verdict = evaluateSender(senders, {
      organizationId, fromNumber: campaign.fromNumber, channel: 'sms',
    });
    if (!verdict.allowed) {
      throw new CampaignError(verdict.code, 403, `Campaign sender cannot send: ${verdict.reason}`);
    }
    return {
      fromNumber: normalizeE164(campaign.fromNumber)!,
      senderIdentityId: verdict.sender?.id ?? null,
    };
  }
  const assigned = await resolveAssignedSender(organizationId, 'sms');
  if (assigned) {
    return {
      fromNumber: assigned.sender.phoneE164,
      senderIdentityId: assigned.sender.id ?? null,
    };
  }
  throw new CampaignError(
    'CAMPAIGN_SENDER_REQUIRED', 403,
    'No verified sender number is assigned to this organisation; assign a verified number or choose a verified sender for the campaign'
  );
}

/**
 * Evaluate every audience member. Campaign-level configuration gates
 * (sender/domain/provider) throw; per-recipient gates block individuals
 * with reasons. Quiet hours delay (runAfter) rather than block.
 */
async function evaluateAudience(
  organizationId: number,
  actor: LeadManagementActor,
  campaign: Campaign,
  leads: NormalizedLead[]
): Promise<EvaluatedRecipient[]> {
  const now = new Date();
  const sendAt =
    campaign.scheduledAt && campaign.scheduledAt > now
      ? campaign.scheduledAt
      : now;

  // Campaign-level gates first (configuration, not recipient eligibility).
  let fromNumber: string | null = null;
  if (campaign.channel === 'sms') {
    fromNumber = (await resolveCampaignSender(organizationId, campaign)).fromNumber;
  } else {
    if (!emailProviderConfig().configured) {
      throw new CampaignError(
        'EMAIL_PROVIDER_NOT_CONFIGURED', 503,
        'Email provider is not configured (EMAIL_PROVIDER_URL + EMAIL_PROVIDER_API_KEY); campaign cannot launch'
      );
    }
    const domainGate = await checkEmailDomainGate(
      organizationId, campaign.fromEmail!
    );
    if (!domainGate.allowed) {
      throw new CampaignError(domainGate.code, 403, domainGate.reason);
    }
  }

  // Plan-cap headroom for the cumulative per-recipient check.
  const metric =
    campaign.channel === 'sms'
      ? USAGE_METRICS.SMS_SEGMENT
      : USAGE_METRICS.EMAIL_SENT;
  const capDecision = await checkUsageCap({
    organizationId,
    metric,
    units: 0,
    actor: {
      userId: actor.userId, actorEmail: actor.email, actorRole: actor.role,
    },
    auditDenial: false,
  });
  if (!capDecision.allowed) {
    throw new CampaignError(capDecision.code, 402, capDecision.reason);
  }
  let remainingCap = capDecision.remaining; // null = unlimited
  const userCompliance = campaign.channel === 'sms'
    ? await resolveActorCompliance(organizationId, actor.userId) : null;

  const evaluated: EvaluatedRecipient[] = [];
  for (const lead of leads) {
    const raw = lead.raw || {};
    const rendered = renderTemplate(campaign.messageTemplate, lead);
    const renderedSubject = campaign.subject
      ? renderTemplate(campaign.subject, lead)
      : null;
    const base: EvaluatedRecipient = {
      lead,
      destination: '',
      rendered,
      renderedSubject,
      eligible: false,
      blockCode: null,
      blockReason: null,
      runAfter: campaign.scheduledAt && campaign.scheduledAt > now
        ? campaign.scheduledAt
        : null,
      segments: campaign.channel === 'sms' ? countSmsSegments(rendered) : 1,
    };
    const block = (code: string, reason: string) => {
      base.blockCode = code;
      base.blockReason = reason;
      evaluated.push(base);
    };

    if (lead.doNotContact) {
      base.destination =
        campaign.channel === 'sms'
          ? String(raw.phone || '')
          : String(raw.email || '');
      block('DO_NOT_CONTACT', 'Lead is marked do-not-contact');
      continue;
    }

    if (campaign.channel === 'sms') {
      const phone = normalizePhoneToE164(raw.phone || raw.phoneE164);
      base.destination = phone || String(raw.phone || '');
      if (!phone) {
        block('INVALID_PHONE', 'Lead has no valid phone number');
        continue;
      }
      const consent = await checkOutboundConsentGate({
        phone,
        organizationId,
        channel: 'sms',
        lead: raw,
      });
      if (!consent.allowed && !(userCompliance &&
          consentExemptionApplies(userCompliance.enforced, 'sms', consent.code))) {
        block(consent.code || 'CONSENT_REQUIRED', consent.reason || 'No SMS consent');
        continue;
      }
      if (complianceGateEnforced()) {
        const counts = await getContactFrequencyCounts({
          organizationId, phoneE164: phone, channel: 'sms',
        });
        const compliance = checkComplianceGate({
          channel: 'sms',
          now: sendAt,
          leadTimezone: timezoneForLead(raw),
          ...counts,
          exemptions: userCompliance ? exemptionsFor(userCompliance.enforced, 'sms') : undefined,
        });
        if (!compliance.allowed) {
          if (compliance.code === 'QUIET_HOURS') {
            // Delay until quiet hours end in the lead timezone.
            const tz = timezoneForLead(raw)!;
            base.runAfter = nextAllowedSendTime(
              sendAt, tz, complianceConfigFromEnv()
            );
          } else {
            block(compliance.code, compliance.reason);
            continue;
          }
        }
      }
    } else {
      const email = normalizeEmailAddress(raw.email);
      base.destination = email || String(raw.email || '');
      if (!email) {
        block('INVALID_EMAIL', 'Lead has no valid email address');
        continue;
      }
      const gate = await checkEmailRecipientGate({
        organizationId,
        toEmail: email,
        kind: campaign.kind,
        leadDoNotContact: lead.doNotContact,
      });
      if (!gate.allowed) {
        block(gate.code, gate.reason);
        continue;
      }
    }

    if (remainingCap != null) {
      if (base.segments > remainingCap) {
        block(
          'USAGE_CAP_EXCEEDED',
          `Plan usage cap would be exceeded (${remainingCap} ${campaign.channel === 'sms' ? 'SMS segment(s)' : 'email(s)'} remaining this period)`
        );
        continue;
      }
      remainingCap -= base.segments;
    }
    base.eligible = true;
    evaluated.push(base);
  }
  void fromNumber;
  return evaluated;
}

export async function previewCampaign(
  organizationId: number,
  actor: LeadManagementActor,
  id: number
) {
  const campaign = await requireCampaign(organizationId, id);
  const audience = await resolveAudience(organizationId, actor, campaign);
  const leads = audience.leads.slice(0, MAX_CAMPAIGN_RECIPIENTS);
  const evaluated = await evaluateAudience(
    organizationId, actor, campaign, leads
  );
  const blockedReasons: Record<string, number> = {};
  for (const r of evaluated) {
    if (!r.eligible && r.blockCode) {
      blockedReasons[r.blockCode] = (blockedReasons[r.blockCode] ?? 0) + 1;
    }
  }
  return {
    campaign: publicCampaign(campaign),
    audienceCount: audience.leads.length,
    evaluatedCount: evaluated.length,
    truncated:
      audience.truncated || audience.leads.length > MAX_CAMPAIGN_RECIPIENTS,
    missingLeadIds: audience.missingIds,
    eligibleCount: evaluated.filter((r) => r.eligible).length,
    blockedCount: evaluated.filter((r) => !r.eligible).length,
    blockedReasons,
    note: 'Preview only — nothing queued. Launch re-evaluates every recipient; dispatch re-checks gates again.',
  };
}

export async function launchCampaign(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  id: number
) {
  const campaign = await requireCampaign(organizationId, id);
  if (campaign.status === 'running' || campaign.status === 'scheduled') {
    const view = await getCampaignView(organizationId, id);
    return { ...view, duplicate: true, note: 'Campaign already launched; no recipients were re-queued.' };
  }
  if (campaign.status !== 'draft' && campaign.status !== 'paused') {
    throw new CampaignError(
      'CAMPAIGN_NOT_LAUNCHABLE', 409,
      `Campaign status is ${campaign.status}; only draft campaigns can launch`
    );
  }
  const audience = await resolveAudience(organizationId, actor, campaign);
  if (audience.leads.length === 0) {
    throw new CampaignError(
      'CAMPAIGN_AUDIENCE_EMPTY', 400,
      'Campaign audience is empty (no leads visible to you match); nothing was queued'
    );
  }
  const leads = audience.leads.slice(0, MAX_CAMPAIGN_RECIPIENTS);
  let evaluated: EvaluatedRecipient[];
  try {
    evaluated = await evaluateAudience(organizationId, actor, campaign, leads);
  } catch (err: any) {
    await auditCampaign(
      organizationId, actor, ctx, 'campaign.launch', 'campaign', String(id),
      'denied', err?.code || 'CAMPAIGN_LAUNCH_DENIED'
    );
    throw err;
  }
  const fromNumber =
    campaign.channel === 'sms'
      ? (await resolveCampaignSender(organizationId, campaign)).fromNumber
      : null;
  const now = new Date();
  const scheduledFuture =
    campaign.scheduledAt && campaign.scheduledAt > now;

  let queued = 0;
  const blockedReasons: Record<string, number> = {};
  for (const item of evaluated) {
    const recipient = await insertCampaignRecipient({
      id: null,
      organizationId,
      campaignId: id,
      leadId: item.lead.id,
      channel: campaign.channel,
      destination: item.destination,
      status: item.eligible ? 'pending' : 'blocked',
      blockCode: item.blockCode,
      blockReason: item.blockReason,
      jobId: null,
      providerRef: null,
      outcomeAt: item.eligible ? null : now,
      createdAt: null,
      updatedAt: null,
    });
    if (!item.eligible) {
      if (item.blockCode) {
        blockedReasons[item.blockCode] =
          (blockedReasons[item.blockCode] ?? 0) + 1;
      }
      continue;
    }
    if (!recipient?.id) continue; // already queued by an earlier launch
    if (campaign.channel === 'sms') {
      const { job } = await getJobStore().enqueue({
        organizationId,
        jobType: 'sms',
        idempotencyKey: `campaign:${id}:lead:${item.lead.id}`,
        payload: {
          to: item.destination,
          leadId: item.lead.id,
          content: item.rendered,
          from: fromNumber,
          idempotencyKey: `campaign:${id}:lead:${item.lead.id}`,
          campaignRecipientId: recipient.id,
          campaignDbId: id,
          _actor: {
            id: actor.userId, email: actor.email, role: actor.role,
            organizationId,
          },
        },
        campaignId: `campaign:${id}`,
        leadId: item.lead.id,
        runAfter: item.runAfter ?? undefined,
        createdByUserId: actor.userId,
      });
      await updateCampaignRecipient(organizationId, recipient.id, {
        status: 'queued',
        jobId: job.id,
      });
      queued += 1;
    } else {
      const { attempt, jobId } = await enqueueEmail(
        organizationId, actor, ctx,
        {
          leadId: item.lead.id,
          campaignId: id,
          campaignRecipientId: recipient.id,
          toEmail: item.destination,
          fromEmail: campaign.fromEmail!,
          fromName: campaign.fromName,
          subject: item.renderedSubject || campaign.subject!,
          bodyText: item.rendered,
          kind: campaign.kind,
          idempotencyKey: `campaign:${id}:lead:${item.lead.id}`,
          runAfter: item.runAfter ?? undefined,
          skipEnqueueRecipientGate: true,
        }
      );
      await updateCampaignRecipient(organizationId, recipient.id, {
        status: 'queued',
        jobId: jobId ?? attempt?.jobId ?? null,
      });
      queued += 1;
    }
  }

  const blockedCount = evaluated.filter((r) => !r.eligible).length;
  const updated = await updateCampaign(organizationId, id, {
    status: queued === 0 ? 'completed' : scheduledFuture ? 'scheduled' : 'running',
    fromNumber: fromNumber ?? campaign.fromNumber,
    startedAt: now,
    completedAt: queued === 0 ? now : null,
    audienceCount: audience.leads.length,
    eligibleCount: queued,
    blockedCount,
    blockedReasons,
  });
  await auditCampaign(
    organizationId, actor, ctx, 'campaign.launch', 'campaign', String(id),
    'success', null,
    {
      channel: campaign.channel,
      audienceCount: audience.leads.length,
      queued,
      blockedCount,
      blockedReasons,
      truncated: audience.truncated || audience.leads.length > MAX_CAMPAIGN_RECIPIENTS,
    }
  );
  return {
    campaign: publicCampaign(updated ?? campaign),
    audienceCount: audience.leads.length,
    queued,
    blockedCount,
    blockedReasons,
    truncated: audience.truncated || audience.leads.length > MAX_CAMPAIGN_RECIPIENTS,
    missingLeadIds: audience.missingIds,
    duplicate: false,
  };
}

async function setCampaignQueueState(
  organizationId: number,
  actor: LeadManagementActor,
  ctx: LeadManagementCtx,
  id: number,
  action: 'pause' | 'resume' | 'cancel'
) {
  const campaign = await requireCampaign(organizationId, id);
  const queueStatus =
    action === 'pause' ? 'PAUSED' : action === 'resume' ? 'PENDING' : 'CANCELLED';
  const changed = await getJobStore().setCampaignStatus(
    organizationId, `campaign:${id}`, queueStatus
  );
  const nextStatus: Campaign['status'] =
    action === 'pause'
      ? 'paused'
      : action === 'cancel'
        ? 'cancelled'
        : campaign.scheduledAt && campaign.scheduledAt > new Date()
          ? 'scheduled'
          : 'running';
  const updated = await updateCampaign(organizationId, id, {
    status: nextStatus,
    completedAt: action === 'cancel' ? new Date() : campaign.completedAt,
  });
  if (action === 'cancel') {
    const recipients = await listCampaignRecipients(organizationId, id);
    for (const r of recipients) {
      if ((r.status === 'queued' || r.status === 'pending') && r.id) {
        await updateCampaignRecipient(organizationId, r.id, {
          status: 'cancelled',
          outcomeAt: new Date(),
        }).catch(() => null);
      }
    }
  }
  await auditCampaign(
    organizationId, actor, ctx, `campaign.${action}`, 'campaign', String(id),
    'success', null, { jobsChanged: changed }
  );
  return { campaign: publicCampaign(updated ?? campaign), jobsChanged: changed };
}

export const pauseCampaign = (
  org: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number
) => setCampaignQueueState(org, actor, ctx, id, 'pause');
export const resumeCampaign = (
  org: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number
) => setCampaignQueueState(org, actor, ctx, id, 'resume');
export const cancelCampaign = (
  org: number, actor: LeadManagementActor, ctx: LeadManagementCtx, id: number
) => setCampaignQueueState(org, actor, ctx, id, 'cancel');

/**
 * Record an SMS dispatch outcome on the campaign recipient (called by
 * the SMS job dispatch in server.ts). Gate blocks stay 'blocked' with
 * their code; provider failures are 'failed'; UNKNOWN stays 'unknown'.
 */
export async function markCampaignSmsOutcome(
  organizationId: number,
  recipientId: number,
  outcome: {
    httpStatus: number;
    code?: string | null;
    error?: string | null;
    providerRef?: string | null;
  }
) {
  const status =
    outcome.httpStatus === 200
      ? 'sent'
      : outcome.httpStatus === 504
        ? 'unknown'
        : [400, 402, 403, 409].includes(outcome.httpStatus)
          ? 'blocked'
          : 'failed';
  await updateCampaignRecipient(organizationId, recipientId, {
    status,
    blockCode: status === 'blocked' ? outcome.code || 'BLOCKED' : null,
    blockReason: status === 'blocked' ? outcome.error || null : null,
    providerRef: outcome.providerRef ?? null,
    outcomeAt: new Date(),
  }).catch(() => null);
}

export async function markCampaignCompleteIfDone(
  organizationId: number,
  campaignId: number
) {
  const campaign = await getCampaign(organizationId, campaignId).catch(() => null);
  if (!campaign || !['running', 'scheduled'].includes(campaign.status)) return;
  const recipients = await listCampaignRecipients(organizationId, campaignId);
  if (recipients.length === 0) return;
  const open = recipients.some(
    (r) => r.status === 'queued' || r.status === 'pending'
  );
  if (!open) {
    await updateCampaign(organizationId, campaignId, {
      status: 'completed',
      completedAt: new Date(),
    }).catch(() => null);
  }
}
