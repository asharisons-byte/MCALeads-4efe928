/**
 * Shared automation core (Sprint 5 batch C, MCA-045/047/048).
 *
 * One gate path for every external action batch C can queue (AI SMS,
 * sequence steps, workflow actions, inbox replies): consent registry
 * first, then the compliance gate (quiet hours in the lead timezone,
 * frequency/attempt caps, AI disclosure). Batch C enforces BOTH
 * unconditionally — including AI SMS auto mode — regardless of the
 * deployment COMPLIANCE_GATE_ENFORCE flag that older paths consult;
 * the durable SMS/email dispatchers then re-check their own gates at
 * send time. Nothing here sends directly: SMS and AI calls enqueue on
 * the durable queue, email goes through enqueueEmail.
 */
import {
  checkOutboundConsentGate,
  getDbLeadById,
  normalizePhoneToE164,
} from '../db/repository.js';
import { getContactFrequencyCounts } from '../db/sprint2Repository.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import {
  checkComplianceGate,
  complianceConfigFromEnv,
  timezoneForLead,
} from './complianceGate.js';
import { callingNotFound, type CallingActor, type CallingCtx } from './callingCore.js';
import { enqueueEmail } from './emailSendingService.js';
import { activeSophiaConfig } from './sophiaConfigService.js';
import {
  auditComplianceBypass, consentExemptionApplies, exemptionsFor, resolveActorCompliance,
} from './userComplianceOverrides.js';

export interface AutomationLead {
  id: number;
  organizationId: number;
  businessName: string | null;
  contactName: string | null;
  city: string | null;
  state: string | null;
  niche: string | null;
  pipelineStage: string | null;
  assignedUserId: number | null;
  leadScore: number | null;
  email: string | null;
  phone: string | null;
  phoneE164: string | null;
  doNotContact: boolean;
  raw: any;
}

export function toAutomationLead(row: any): AutomationLead {
  return {
    id: Number(row.id),
    organizationId: Number(row.organizationId ?? 1),
    businessName: row.businessName ?? null,
    contactName: row.contactName ?? null,
    city: row.city ?? null,
    state: row.stateRegion ?? row.state ?? null,
    niche: row.niche ?? null,
    pipelineStage: row.leadStatus ?? row.pipeline_stage ?? row.pipelineStage ?? null,
    assignedUserId: row.assignedUserId != null ? Number(row.assignedUserId) : null,
    leadScore: row.leadScore != null ? Number(row.leadScore) : null,
    email: row.email ?? null,
    phone: row.phone ?? null,
    phoneE164: normalizePhoneToE164(row.phoneE164 || row.phone),
    doNotContact: Boolean(
      row.doNotContact ||
        row.rawPayload?.do_not_contact === true ||
        row.rawPayload?.sms_opt_out === true
    ),
    raw: row,
  };
}

/** Load a lead that must belong to the org; cross-org answers 404. */
export async function requireOrgLead(
  organizationId: number,
  leadId: number
): Promise<AutomationLead> {
  const row: any = await getDbLeadById(leadId).catch(() => null);
  if (!row || row.deletedAt || Number(row.organizationId ?? 1) !== organizationId) {
    throw callingNotFound('Lead');
  }
  return toAutomationLead(row);
}

export async function findOrgLead(
  organizationId: number,
  leadId: number | null | undefined
): Promise<AutomationLead | null> {
  if (leadId == null) return null;
  try {
    return await requireOrgLead(organizationId, leadId);
  } catch {
    return null;
  }
}

export interface GateResult {
  allowed: boolean;
  code: string;
  reason: string;
}

/**
 * Consent + compliance for an SMS/voice contact. Always enforced in
 * batch C (auto mode included). `transactional` (a direct reply in an
 * existing conversation) may bypass quiet hours/caps inside the
 * compliance gate, never consent/suppression.
 */
export async function checkSmsVoiceGates(params: {
  organizationId: number;
  lead: AutomationLead;
  channel: 'sms' | 'voice';
  now?: Date;
  env?: NodeJS.ProcessEnv;
  isAiGenerated?: boolean;
  aiDisclosureIncluded?: boolean;
  transactional?: boolean;
  actorUserId?: number | null;
}): Promise<GateResult> {
  const now = params.now ?? new Date();
  const env = params.env ?? process.env;
  const { lead } = params;
  if (lead.doNotContact) {
    return { allowed: false, code: 'DO_NOT_CONTACT', reason: 'Lead is marked do-not-contact' };
  }
  if (!lead.phoneE164) {
    return { allowed: false, code: 'NO_PHONE', reason: 'Lead has no dialable phone number' };
  }
  const userCompliance = await resolveActorCompliance(params.organizationId, params.actorUserId);
  const consent = await checkOutboundConsentGate({
    phone: lead.phoneE164,
    organizationId: params.organizationId,
    channel: params.channel,
    lead: lead.raw,
  });
  const consentExempt = !consent.allowed && userCompliance &&
    consentExemptionApplies(userCompliance.enforced, params.channel, consent.code);
  if (!consent.allowed && !consentExempt) {
    return {
      allowed: false,
      code: consent.code || 'CONSENT_REQUIRED',
      reason: consent.reason || 'No consent record for this recipient',
    };
  }
  const counts = await getContactFrequencyCounts({
    organizationId: params.organizationId,
    phoneE164: lead.phoneE164,
    channel: params.channel,
    now,
  });
  const compliance = checkComplianceGate(
    {
      channel: params.channel,
      now,
      leadTimezone: timezoneForLead(lead.raw || {}),
      ...counts,
      isAiGenerated: params.isAiGenerated === true,
      aiDisclosureIncluded: params.aiDisclosureIncluded === true,
      transactional: params.transactional === true,
      exemptions: userCompliance ? exemptionsFor(userCompliance.enforced, params.channel) : undefined,
    },
    complianceConfigFromEnv(env)
  );
  if (!compliance.allowed) {
    return { allowed: false, code: compliance.code, reason: compliance.reason };
  }
  if (userCompliance && params.actorUserId) {
    await auditComplianceBypass({
      organizationId: params.organizationId, actorUserId: params.actorUserId,
      channel: params.channel, resourceId: String(lead.id),
      flagsUsed: userCompliance.exemptFlags.filter((f) =>
        params.channel === 'sms' ? f.startsWith('sms') : f.startsWith('call')),
    });
  }
  return { allowed: true, code: 'OK', reason: 'Consent and compliance gates passed' };
}

export function renderTemplate(template: string, lead: AutomationLead): string {
  const values: Record<string, string> = {
    contactName: lead.contactName || '',
    businessName: lead.businessName || '',
    city: lead.city || '',
    state: lead.state || '',
    niche: lead.niche || '',
    pipelineStage: lead.pipelineStage || '',
  };
  return String(template || '').replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (match, key) =>
    key in values ? values[key] : match
  );
}

function actorPayload(organizationId: number, actor: CallingActor) {
  return { id: actor.userId, email: actor.email, role: actor.role, organizationId };
}

/** Queue an SMS on the gated durable queue (dispatch re-checks gates). */
export async function queueGatedSms(params: {
  organizationId: number;
  actor: CallingActor;
  lead: AutomationLead;
  content: string;
  idempotencyKey: string;
  aiGenerated?: boolean;
  aiDisclosureIncluded?: boolean;
  transactional?: boolean;
  source: string;
}) {
  const { job, duplicate } = await getJobStore().enqueue({
    organizationId: params.organizationId,
    jobType: 'sms',
    idempotencyKey: params.idempotencyKey,
    payload: {
      to: params.lead.phoneE164,
      leadId: params.lead.id,
      content: params.content,
      aiGenerated: params.aiGenerated === true,
      aiDisclosureIncluded: params.aiDisclosureIncluded === true,
      transactional: params.transactional === true,
      automationSource: params.source,
      _actor: actorPayload(params.organizationId, params.actor),
    },
    leadId: params.lead.id,
    createdByUserId: params.actor.userId,
  });
  return {
    jobId: job.id,
    duplicate,
    note: 'SMS queued on the durable queue; consent/compliance/sender gates are re-checked at dispatch. Not yet sent.',
  };
}

/** Queue an AI call job with the active Sophia config version stamped. */
export async function queueGatedAiCall(params: {
  organizationId: number;
  actor: CallingActor;
  lead: AutomationLead;
  idempotencyKey: string;
  source: string;
}) {
  const config = await activeSophiaConfig(params.organizationId).catch(() => null);
  const { job, duplicate } = await getJobStore().enqueue({
    organizationId: params.organizationId,
    jobType: 'ai_call',
    idempotencyKey: params.idempotencyKey,
    payload: {
      leadId: params.lead.id,
      phone: params.lead.phoneE164,
      sophiaConfigVersion: config?.version ?? null,
      disclosureRequired: config?.disclosureRequired ?? true,
      automationSource: params.source,
      _actor: actorPayload(params.organizationId, params.actor),
    },
    leadId: params.lead.id,
    createdByUserId: params.actor.userId,
  });
  return {
    jobId: job.id,
    duplicate,
    sophiaConfigVersion: config?.version ?? null,
    note: 'AI call queued on the durable ai_call queue. No call has been placed yet; dispatch depends on the configured AI-call handler/backend and its consent/compliance gates.',
  };
}

/** Queue an email through the gated email service (fail-closed unset). */
export async function queueGatedEmail(params: {
  organizationId: number;
  actor: CallingActor;
  ctx: CallingCtx;
  lead: AutomationLead | null;
  toEmail: string;
  fromEmail: string;
  fromName?: string | null;
  subject: string;
  bodyText: string;
  kind?: 'marketing' | 'transactional';
  idempotencyKey: string;
}) {
  const { attempt, jobId, duplicate } = await enqueueEmail(
    params.organizationId, params.actor, params.ctx,
    {
      leadId: params.lead?.id ?? null,
      toEmail: params.toEmail,
      fromEmail: params.fromEmail,
      fromName: params.fromName ?? null,
      subject: params.subject,
      bodyText: params.bodyText,
      kind: params.kind ?? 'marketing',
      idempotencyKey: params.idempotencyKey,
    }
  );
  return {
    jobId: jobId ?? null,
    attemptId: attempt?.id ?? null,
    duplicate: Boolean(duplicate),
    note: 'Email queued through the gated email service; domain/consent/suppression re-checked at send. Not yet sent.',
  };
}
