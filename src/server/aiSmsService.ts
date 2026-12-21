/**
 * AI SMS governance modes (Sprint 5 batch C, MCA-045).
 *
 * Per-org mode: off (default) / suggest / approve / auto-with-gates.
 * Drafts come ONLY from the env-configured provider
 * (AI_SMS_PROVIDER_URL + AI_SMS_PROVIDER_API_KEY); unconfigured or a
 * provider failure records the draft `unavailable`/`failed` with no
 * draft text — a fabricated draft is never presented as AI output.
 *
 * - suggest: draft is shown to a human; there is no send path from a
 *   suggested draft (copy it into an inbox reply instead).
 * - approve: draft parks `pending_approval`; only an
 *   automation.manage approve queues it, after re-checking gates.
 * - auto: queues immediately ONLY when provider confidence meets the
 *   configured threshold AND consent/compliance (quiet hours, caps)
 *   AND AI-disclosure gates pass. Any miss parks the draft for human
 *   approval with the reason recorded — auto never bypasses gates.
 *
 * Every draft row is a full trace: mode, prompt, provider/model,
 * settings config version, threshold, intent classification,
 * knowledge-grounding refs used (refs the provider invents outside
 * the configured knowledge list are recorded as ungrounded, never
 * silently trusted). Queued drafts are QA-sampled at the configured
 * rate into a review queue.
 */
import { createHash } from 'node:crypto';
import {
  getAiSmsDraft,
  getAiSmsQaSample,
  insertAiSmsDraft,
  insertAiSmsQaSample,
  insertAiSmsSettings,
  listAiSmsDrafts,
  listAiSmsQaSamples,
  listAiSmsSettings,
  updateAiSmsDraft,
  updateAiSmsQaSample,
  updateAiSmsSettings,
  type AiSmsDraft,
  type AiSmsMode,
  type AiSmsQaSample,
  type AiSmsSettings,
  type KnowledgeRef,
} from '../db/callingRepository.js';
import {
  auditCalling,
  callingBad,
  callingConflict,
  callingForbidden,
  callingNotFound,
  readDegradingCalling,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';
import {
  checkSmsVoiceGates,
  queueGatedSms,
  requireOrgLead,
  type AutomationLead,
} from './automationCore.js';
import { checkAiBudget, resolveModelForTask } from './aiCostService.js';
import { effectivePiiPolicy, redactRecord, redactText } from './piiRedaction.js';

export const AI_SMS_MODES: AiSmsMode[] = ['off', 'suggest', 'approve', 'auto'];

export const AI_SMS_INTENTS = [
  'question', 'interest', 'objection', 'pricing', 'scheduling',
  'complaint', 'opt_out', 'wrong_number', 'other', 'unknown',
] as const;

export interface AiSmsProviderConfig {
  configured: boolean;
  url: string | null;
  apiKey: string | null;
  name: string | null;
  timeoutMs: number;
}

export function aiSmsProviderConfig(
  env: NodeJS.ProcessEnv = process.env
): AiSmsProviderConfig {
  const url = String(env.AI_SMS_PROVIDER_URL || '').trim() || null;
  const apiKey = String(env.AI_SMS_PROVIDER_API_KEY || '').trim() || null;
  const timeout = Number(env.AI_SMS_PROVIDER_TIMEOUT_MS);
  return {
    configured: Boolean(url && apiKey),
    url,
    apiKey,
    name: String(env.AI_SMS_PROVIDER_NAME || '').trim() || (url ? 'configured-provider' : null),
    timeoutMs: Number.isFinite(timeout) && timeout >= 1000 ? Math.min(timeout, 120000) : 30000,
  };
}

// Test seam: mocked provider fetch (no real provider calls in tests).
let fetchOverride: typeof fetch | null = null;
export function __setAiSmsFetchForTest(fn: typeof fetch | null) {
  fetchOverride = fn;
}

export function publicAiSmsSettings(s: AiSmsSettings, provider: AiSmsProviderConfig) {
  return {
    id: s.id,
    mode: s.mode,
    autoConfidenceThresholdPercent: s.autoConfidenceThresholdPercent,
    qaSampleRatePercent: s.qaSampleRatePercent,
    systemPrompt: s.systemPrompt,
    knowledgeRefs: s.knowledgeRefs ?? [],
    aiDisclosureText: s.aiDisclosureText,
    configVersion: s.configVersion,
    updatedByUserId: s.updatedByUserId,
    updatedAt: s.updatedAt?.toISOString() ?? null,
    providerConfigured: provider.configured,
    providerName: provider.configured ? provider.name : null,
    note: provider.configured
      ? 'AI SMS provider is configured. Drafts still pass mode, confidence, consent, compliance and disclosure gates before anything queues.'
      : 'No AI SMS provider is configured (AI_SMS_PROVIDER_URL + AI_SMS_PROVIDER_API_KEY); draft generation records unavailable and never fabricates a draft.',
  };
}

export function publicAiSmsDraft(d: AiSmsDraft) {
  return {
    id: d.id, leadId: d.leadId, mode: d.mode, status: d.status,
    inboundText: d.inboundText, draftText: d.draftText,
    intent: d.intent, confidencePercent: d.confidencePercent,
    knowledgeRefsUsed: d.knowledgeRefsUsed ?? [],
    ungroundedRefs: d.ungroundedRefs ?? [],
    promptTrace: d.promptTrace, providerName: d.providerName,
    model: d.model, configVersion: d.configVersion,
    autoThresholdPercent: d.autoThresholdPercent,
    gateCode: d.gateCode, gateReason: d.gateReason,
    parkReason: d.parkReason, externalJobId: d.externalJobId,
    decidedByUserId: d.decidedByUserId,
    decidedAt: d.decidedAt?.toISOString() ?? null,
    decisionNote: d.decisionNote,
    createdByUserId: d.createdByUserId,
    createdAt: d.createdAt?.toISOString() ?? null,
    updatedAt: d.updatedAt?.toISOString() ?? null,
  };
}

export function publicAiSmsQaSample(q: AiSmsQaSample) {
  return {
    id: q.id, draftId: q.draftId, leadId: q.leadId,
    sampleReason: q.sampleReason, status: q.status, score: q.score,
    notes: q.notes, reviewerUserId: q.reviewerUserId,
    reviewedAt: q.reviewedAt?.toISOString() ?? null,
    createdAt: q.createdAt?.toISOString() ?? null,
  };
}

const DEFAULT_DISCLOSURE = 'Sent by our AI assistant.';

function defaultSettings(organizationId: number): AiSmsSettings {
  return {
    id: null, organizationId, mode: 'off',
    autoConfidenceThresholdPercent: 85, qaSampleRatePercent: 10,
    systemPrompt: null, knowledgeRefs: [],
    aiDisclosureText: DEFAULT_DISCLOSURE, configVersion: 1,
    updatedByUserId: null, createdAt: null, updatedAt: null,
  };
}

export async function getOrCreateAiSmsSettings(
  organizationId: number
): Promise<AiSmsSettings> {
  const existing = (await listAiSmsSettings(organizationId))[0];
  if (existing) return existing;
  const created = await insertAiSmsSettings(defaultSettings(organizationId));
  if (created) return created;
  // Lost a create race: the unique org row now exists.
  const again = (await listAiSmsSettings(organizationId))[0];
  if (!again) throw callingConflict('AI SMS settings could not be created', 'AI_SMS_SETTINGS_RACE');
  return again;
}

export async function aiSmsSettingsView(organizationId: number) {
  const provider = aiSmsProviderConfig();
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const settings = await getOrCreateAiSmsSettings(organizationId);
    const drafts = await listAiSmsDrafts(organizationId);
    const qa = await listAiSmsQaSamples(organizationId);
    return {
      settings: publicAiSmsSettings(settings, provider),
      drafts: [...drafts].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 100).map(publicAiSmsDraft),
      qaSamples: [...qa].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 100).map(publicAiSmsQaSample),
      summary: {
        drafts: drafts.length,
        pendingApproval: drafts.filter((d) => d.status === 'pending_approval').length,
        queued: drafts.filter((d) => d.status.startsWith('queued')).length,
        qaPending: qa.filter((q) => q.status === 'pending').length,
      },
    };
  }, {
    settings: publicAiSmsSettings(defaultSettings(organizationId), provider),
    drafts: [] as any[], qaSamples: [] as any[],
    summary: { drafts: 0, pendingApproval: 0, queued: 0, qaPending: 0 },
  });
  return { storeAvailable, modes: AI_SMS_MODES, intents: AI_SMS_INTENTS, ...data };
}

function validatePercent(value: unknown, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    throw callingBad(`${field} must be an integer percent 0..100`);
  }
  return n;
}

function validateKnowledgeRefs(value: unknown): KnowledgeRef[] {
  if (!Array.isArray(value)) throw callingBad('knowledgeRefs must be an array of {id, title, url?}');
  if (value.length > 50) throw callingBad('knowledgeRefs is limited to 50 entries');
  const seen = new Set<string>();
  return value.map((raw: any, i: number) => {
    const id = String(raw?.id || '').trim().slice(0, 120);
    const title = String(raw?.title || '').trim().slice(0, 300);
    if (!id || !title) throw callingBad(`knowledgeRefs[${i}] requires id and title`);
    if (seen.has(id)) throw callingBad(`knowledgeRefs id "${id}" is duplicated`);
    seen.add(id);
    const url = raw?.url ? String(raw.url).trim().slice(0, 2000) : null;
    if (url && !/^https?:\/\//i.test(url)) {
      throw callingBad(`knowledgeRefs[${i}].url must be http(s)`);
    }
    return { id, title, url };
  });
}

export async function updateAiSmsSettingsRecord(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const settings = await getOrCreateAiSmsSettings(organizationId);
  const patch: Partial<AiSmsSettings> = {};
  if (input?.mode !== undefined) {
    const mode = String(input.mode || '');
    if (!(AI_SMS_MODES as string[]).includes(mode)) {
      throw callingBad(`mode must be one of: ${AI_SMS_MODES.join(', ')}`, 'AI_SMS_MODE_INVALID');
    }
    patch.mode = mode as AiSmsMode;
  }
  if (input?.autoConfidenceThresholdPercent !== undefined) {
    patch.autoConfidenceThresholdPercent = validatePercent(
      input.autoConfidenceThresholdPercent, 'autoConfidenceThresholdPercent');
  }
  if (input?.qaSampleRatePercent !== undefined) {
    patch.qaSampleRatePercent = validatePercent(
      input.qaSampleRatePercent, 'qaSampleRatePercent');
  }
  if (input?.systemPrompt !== undefined) {
    patch.systemPrompt = String(input.systemPrompt || '').trim().slice(0, 8000) || null;
  }
  if (input?.knowledgeRefs !== undefined) {
    patch.knowledgeRefs = validateKnowledgeRefs(input.knowledgeRefs);
  }
  if (input?.aiDisclosureText !== undefined) {
    const text = String(input.aiDisclosureText || '').trim().slice(0, 300);
    if (!text) {
      throw callingBad(
        'aiDisclosureText cannot be empty: AI SMS must disclose AI involvement',
        'AI_DISCLOSURE_REQUIRED');
    }
    patch.aiDisclosureText = text;
  }
  if (Object.keys(patch).length === 0) throw callingBad('No settings fields supplied');
  patch.configVersion = settings.configVersion + 1;
  patch.updatedByUserId = actor.userId;
  const updated = await updateAiSmsSettings(organizationId, settings.id!, patch);
  await auditCalling(organizationId, actor, ctx, 'ai_sms.settings.update',
    'ai_sms_settings', String(settings.id), 'success', null,
    { ...patch, knowledgeRefs: patch.knowledgeRefs?.map((r) => r.id) });
  return { settings: publicAiSmsSettings(updated!, aiSmsProviderConfig()) };
}

function buildPrompt(
  settings: AiSmsSettings, lead: AutomationLead, inboundText: string | null
): string {
  const refs = (settings.knowledgeRefs ?? [])
    .map((r) => `- [${r.id}] ${r.title}${r.url ? ` (${r.url})` : ''}`)
    .join('\n');
  return [
    settings.systemPrompt ||
      'You draft short, helpful SMS replies for a local-services sales team. Never invent prices, availability or promises.',
    '',
    `Lead: ${lead.contactName || 'unknown contact'} at ${lead.businessName || 'unknown business'}` +
      `${lead.city ? ` in ${lead.city}${lead.state ? `, ${lead.state}` : ''}` : ''}` +
      `${lead.niche ? ` (${lead.niche})` : ''}. Pipeline stage: ${lead.pipelineStage || 'unknown'}.`,
    inboundText ? `Latest inbound message: "${inboundText}"` : 'No inbound message; draft a first follow-up.',
    refs
      ? `Ground factual claims only in these knowledge refs and cite the ids you used:\n${refs}`
      : 'No knowledge refs are configured; do not make factual claims that need a source.',
    `The draft MUST include this exact AI disclosure: "${settings.aiDisclosureText}"`,
    'Reply with JSON: {"draftText": string, "confidence": number 0..1, "intent": one of ' +
      `${AI_SMS_INTENTS.join('|')}, "knowledgeRefsUsed": string[], "model": string?}`,
  ].join('\n');
}

interface ProviderDraft {
  draftText: string;
  confidencePercent: number;
  intent: string;
  knowledgeRefsUsed: string[];
  model: string | null;
}

async function callProvider(
  config: AiSmsProviderConfig,
  settings: AiSmsSettings,
  lead: AutomationLead,
  inboundText: string | null,
  prompt: string,
  // MCA-044: redacted lead copy + routing-policy model preference.
  // The provider decides what actually runs; its reported model is
  // what gets recorded. preferredModel is null when unconfigured.
  promptLead?: Record<string, unknown>,
  preferredModel?: string | null
): Promise<ProviderDraft> {
  const doFetch = fetchOverride ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let res: Response;
  try {
    res = await doFetch(config.url!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        prompt,
        mode: settings.mode,
        configVersion: settings.configVersion,
        disclosureText: settings.aiDisclosureText,
        knowledgeRefs: settings.knowledgeRefs ?? [],
        lead: promptLead ?? {
          id: lead.id, businessName: lead.businessName,
          contactName: lead.contactName, city: lead.city, state: lead.state,
          niche: lead.niche, pipelineStage: lead.pipelineStage,
        },
        inboundText,
        preferredModel: preferredModel ?? null,
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Error(`AI SMS provider responded HTTP ${res.status}`);
  }
  const body: any = await res.json().catch(() => null);
  const draftText = String(body?.draftText || '').trim();
  if (!draftText) throw new Error('AI SMS provider returned no draftText');
  if (draftText.length > 1600) throw new Error('AI SMS provider draft exceeds 1600 characters');
  let confidence = Number(body?.confidence);
  if (!Number.isFinite(confidence)) confidence = 0;
  if (confidence > 1 && confidence <= 100) confidence = confidence / 100;
  confidence = Math.min(1, Math.max(0, confidence));
  const intentRaw = String(body?.intent || 'unknown').trim().toLowerCase();
  const intent = (AI_SMS_INTENTS as readonly string[]).includes(intentRaw)
    ? intentRaw : 'unknown';
  const refsUsed = Array.isArray(body?.knowledgeRefsUsed)
    ? body.knowledgeRefsUsed.map((r: any) => String(r).trim()).filter(Boolean).slice(0, 50)
    : [];
  return {
    draftText,
    confidencePercent: Math.round(confidence * 100),
    intent,
    knowledgeRefsUsed: refsUsed,
    model: body?.model ? String(body.model).slice(0, 200) : null,
  };
}

/** Deterministic QA sampling: same draft always samples the same way. */
export function qaSampled(draftId: number, ratePercent: number): boolean {
  if (ratePercent <= 0) return false;
  if (ratePercent >= 100) return true;
  const hash = createHash('sha256').update(`ai-sms-qa:${draftId}`).digest();
  return hash[0] % 100 < ratePercent;
}

async function maybeSampleQa(
  organizationId: number, settings: AiSmsSettings, draft: AiSmsDraft
) {
  if (!qaSampled(draft.id!, settings.qaSampleRatePercent)) return null;
  return insertAiSmsQaSample({
    id: null, organizationId, draftId: draft.id!, leadId: draft.leadId,
    sampleReason: `rate_sample_${settings.qaSampleRatePercent}pct`,
    status: 'pending', score: null, notes: null,
    reviewerUserId: null, reviewedAt: null,
    createdAt: null, updatedAt: null,
  });
}

async function queueDraft(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  settings: AiSmsSettings, draft: AiSmsDraft, lead: AutomationLead,
  status: 'queued_auto' | 'queued_approved'
) {
  const queued = await queueGatedSms({
    organizationId, actor, lead,
    content: draft.draftText!,
    idempotencyKey: `ai-sms-draft:${draft.id}`,
    aiGenerated: true, aiDisclosureIncluded: true,
    source: `ai_sms_${status}`,
  });
  const updated = await updateAiSmsDraft(organizationId, draft.id!, {
    status, externalJobId: queued.jobId,
    gateCode: 'OK', gateReason: 'Consent and compliance gates passed',
    parkReason: null,
  });
  const qa = await maybeSampleQa(organizationId, settings, updated!);
  await auditCalling(organizationId, actor, ctx,
    status === 'queued_auto' ? 'ai_sms.draft.auto_queue' : 'ai_sms.draft.approve_queue',
    'ai_sms_draft', String(draft.id), 'success', null,
    { jobId: queued.jobId, duplicate: queued.duplicate, qaSampled: Boolean(qa) });
  return { draft: publicAiSmsDraft(updated!), jobId: queued.jobId, note: queued.note };
}

export async function generateAiSmsDraft(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {}
) {
  const leadId = Number(input?.leadId);
  if (!Number.isInteger(leadId) || leadId <= 0) throw callingBad('leadId is required');
  const lead = await requireOrgLead(organizationId, leadId);
  const inboundText = String(input?.inboundText || '').trim().slice(0, 2000) || null;
  const settings = await getOrCreateAiSmsSettings(organizationId);
  const provider = aiSmsProviderConfig(opts.env);
  // MCA-044: the prompt sent to the provider (and stored as the
  // trace) is a redacted copy per the org PII policy. Stored lead
  // data is untouched; the lead payload in callProvider is redacted
  // the same way.
  const piiPolicy = await effectivePiiPolicy(organizationId);
  const knownPii = {
    phone: lead.phoneE164 || lead.phone,
    email: lead.email,
    contact_name: lead.contactName,
    business_name: lead.businessName,
  };
  const prompt = piiPolicy.applyToPrompts
    ? redactText(buildPrompt(settings, lead, inboundText), piiPolicy, knownPii)
    : buildPrompt(settings, lead, inboundText);
  const promptLead = piiPolicy.applyToPrompts
    ? redactRecord(
        {
          id: lead.id, businessName: lead.businessName,
          contactName: lead.contactName, city: lead.city, state: lead.state,
          niche: lead.niche, pipelineStage: lead.pipelineStage,
        },
        piiPolicy, 'prompts')
    : {
        id: lead.id, businessName: lead.businessName,
        contactName: lead.contactName, city: lead.city, state: lead.state,
        niche: lead.niche, pipelineStage: lead.pipelineStage,
      };
  const promptInboundText = inboundText && piiPolicy.applyToPrompts
    ? redactText(inboundText, piiPolicy, knownPii)
    : inboundText;

  const base: AiSmsDraft = {
    id: null, organizationId, leadId: lead.id, mode: settings.mode,
    status: 'suggested', inboundText, draftText: null, intent: null,
    confidencePercent: null, knowledgeRefsUsed: [], ungroundedRefs: [],
    promptTrace: prompt, providerName: provider.configured ? provider.name : null,
    model: null, configVersion: settings.configVersion,
    autoThresholdPercent: settings.mode === 'auto'
      ? settings.autoConfidenceThresholdPercent : null,
    gateCode: null, gateReason: null, parkReason: null,
    externalJobId: null, decidedByUserId: null, decidedAt: null,
    decisionNote: null, createdByUserId: actor.userId,
    createdAt: null, updatedAt: null,
  };

  if (settings.mode === 'off') {
    const blocked = await insertAiSmsDraft({
      ...base, status: 'blocked',
      gateCode: 'AI_SMS_MODE_OFF',
      gateReason: 'AI SMS mode is off for this organisation; no draft was generated',
    });
    await auditCalling(organizationId, actor, ctx, 'ai_sms.draft.generate',
      'ai_sms_draft', String(blocked!.id), 'denied', 'AI_SMS_MODE_OFF',
      { leadId: lead.id });
    throw callingForbidden(
      'AI SMS mode is off for this organisation; enable suggest/approve/auto in AI SMS settings first',
      'AI_SMS_MODE_OFF');
  }

  if (!provider.configured) {
    const unavailable = await insertAiSmsDraft({
      ...base, status: 'unavailable',
      gateCode: 'AI_SMS_PROVIDER_NOT_CONFIGURED',
      gateReason: 'No AI SMS provider is configured (AI_SMS_PROVIDER_URL + AI_SMS_PROVIDER_API_KEY); no draft exists',
    });
    await auditCalling(organizationId, actor, ctx, 'ai_sms.draft.generate',
      'ai_sms_draft', String(unavailable!.id), 'denied',
      'AI_SMS_PROVIDER_NOT_CONFIGURED', { leadId: lead.id, mode: settings.mode });
    return {
      draft: publicAiSmsDraft(unavailable!),
      providerConfigured: false,
      note: 'AI SMS provider is not configured; this is recorded as unavailable. No draft was fabricated.',
    };
  }

  // MCA-044 budget gate: AI-spend action, fail closed when an active
  // blocking budget is reached/unverifiable. Core CRM unaffected.
  const budget = await checkAiBudget({
    organizationId, action: 'ai_sms.draft.generate', actor, ctx,
    now: opts.now, env: opts.env,
  });
  if (!budget.allowed) {
    const blocked = await insertAiSmsDraft({
      ...base, status: 'blocked',
      gateCode: budget.code,
      gateReason: budget.reason,
    });
    await auditCalling(organizationId, actor, ctx, 'ai_sms.draft.generate',
      'ai_sms_draft', String(blocked!.id), 'denied', budget.code,
      { leadId: lead.id, budgetId: budget.budgetId, spentUsd: budget.spentUsd, limitUsd: budget.limitUsd });
    throw callingForbidden(budget.reason, budget.code);
  }
  const routing = await resolveModelForTask(organizationId, 'sms_draft', opts.env)
    .catch(() => null);

  let provided: ProviderDraft;
  try {
    provided = await callProvider(
      provider, settings, lead, promptInboundText, prompt,
      promptLead as Record<string, unknown>, routing?.model ?? null);
  } catch (err: any) {
    const failed = await insertAiSmsDraft({
      ...base, status: 'failed',
      gateCode: 'AI_SMS_PROVIDER_FAILED',
      gateReason: String(err?.message || err).slice(0, 500),
    });
    await auditCalling(organizationId, actor, ctx, 'ai_sms.draft.generate',
      'ai_sms_draft', String(failed!.id), 'failed',
      String(err?.message || err), { leadId: lead.id, mode: settings.mode });
    return {
      draft: publicAiSmsDraft(failed!),
      providerConfigured: true,
      note: 'The configured AI SMS provider failed; no draft was fabricated.',
    };
  }

  const configuredRefIds = new Set((settings.knowledgeRefs ?? []).map((r) => r.id));
  const grounded = provided.knowledgeRefsUsed.filter((r) => configuredRefIds.has(r));
  const ungrounded = provided.knowledgeRefsUsed.filter((r) => !configuredRefIds.has(r));
  const disclosureIncluded = provided.draftText.includes(settings.aiDisclosureText);

  const draft = await insertAiSmsDraft({
    ...base,
    draftText: provided.draftText,
    intent: provided.intent,
    confidencePercent: provided.confidencePercent,
    knowledgeRefsUsed: grounded,
    ungroundedRefs: ungrounded,
    model: provided.model,
    status: settings.mode === 'suggest' ? 'suggested' : 'pending_approval',
    parkReason: settings.mode === 'approve' ? 'mode_approve' : null,
  });
  await auditCalling(organizationId, actor, ctx, 'ai_sms.draft.generate',
    'ai_sms_draft', String(draft!.id), 'success', null,
    {
      leadId: lead.id, mode: settings.mode, intent: provided.intent,
      confidencePercent: provided.confidencePercent,
      configVersion: settings.configVersion, model: provided.model,
      knowledgeRefsUsed: grounded, ungroundedRefs: ungrounded,
    });

  if (settings.mode === 'suggest') {
    return {
      draft: publicAiSmsDraft(draft!),
      providerConfigured: true,
      note: 'Suggestion only: nothing was queued or sent. Copy the draft into an inbox reply to use it.',
    };
  }
  if (settings.mode === 'approve') {
    return {
      draft: publicAiSmsDraft(draft!),
      providerConfigured: true,
      note: 'Draft parked for manager approval; nothing was queued or sent.',
    };
  }

  // Auto-with-gates: threshold, disclosure, consent and compliance
  // must ALL pass, otherwise the draft parks for a human.
  const park = async (reason: string, code: string, gateReason: string) => {
    const parked = await updateAiSmsDraft(organizationId, draft!.id!, {
      status: 'pending_approval', parkReason: reason,
      gateCode: code, gateReason,
    });
    await auditCalling(organizationId, actor, ctx, 'ai_sms.draft.auto_park',
      'ai_sms_draft', String(draft!.id), 'denied', code,
      { leadId: lead.id, parkReason: reason });
    return {
      draft: publicAiSmsDraft(parked!),
      providerConfigured: true,
      note: `Auto mode parked this draft for human approval (${reason}); nothing was queued or sent.`,
    };
  };

  if (provided.confidencePercent < settings.autoConfidenceThresholdPercent) {
    return park('below_confidence_threshold', 'AI_SMS_BELOW_THRESHOLD',
      `Confidence ${provided.confidencePercent}% is below the auto threshold ${settings.autoConfidenceThresholdPercent}%`);
  }
  if (!disclosureIncluded) {
    return park('ai_disclosure_missing', 'AI_DISCLOSURE_REQUIRED',
      'Draft does not include the configured AI disclosure text');
  }
  if (ungrounded.length > 0) {
    return park('ungrounded_knowledge_refs', 'AI_SMS_UNGROUNDED_REFS',
      `Provider cited knowledge refs that are not configured: ${ungrounded.join(', ')}`);
  }
  const gate = await checkSmsVoiceGates({
    organizationId, lead, channel: 'sms',
    now: opts.now, env: opts.env,
    isAiGenerated: true, aiDisclosureIncluded: disclosureIncluded,
  });
  if (!gate.allowed) {
    return park('compliance_gate_blocked', gate.code, gate.reason);
  }
  const queued = await queueDraft(
    organizationId, actor, ctx, settings, draft!, lead, 'queued_auto');
  return { ...queued, providerConfigured: true };
}

export async function decideAiSmsDraft(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  draftId: number, input: any,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {}
) {
  const decision = String(input?.decision || '');
  if (!['approve', 'reject'].includes(decision)) {
    throw callingBad('decision must be approve|reject');
  }
  const draft = await getAiSmsDraft(organizationId, draftId);
  if (!draft) throw callingNotFound('AI SMS draft');
  if (draft.status === 'suggested') {
    throw callingConflict(
      'Suggested drafts have no send path; copy the text into an inbox reply instead',
      'AI_SMS_SUGGEST_NO_SEND');
  }
  if (draft.status !== 'pending_approval') {
    throw callingConflict(
      `Draft is ${draft.status}; only pending_approval drafts can be decided`,
      'AI_SMS_DRAFT_STATE');
  }
  const note = String(input?.note || '').trim().slice(0, 1000) || null;
  if (decision === 'reject') {
    const updated = await updateAiSmsDraft(organizationId, draftId, {
      status: 'rejected', decidedByUserId: actor.userId,
      decidedAt: new Date(), decisionNote: note,
    });
    await auditCalling(organizationId, actor, ctx, 'ai_sms.draft.reject',
      'ai_sms_draft', String(draftId), 'denied', 'Approver rejected AI SMS draft',
      { leadId: draft.leadId, note });
    return { draft: publicAiSmsDraft(updated!), queued: false };
  }

  const settings = await getOrCreateAiSmsSettings(organizationId);
  const lead = await requireOrgLead(organizationId, draft.leadId!);
  const disclosureIncluded = Boolean(
    draft.draftText && draft.draftText.includes(settings.aiDisclosureText));
  const gate = await checkSmsVoiceGates({
    organizationId, lead, channel: 'sms',
    now: opts.now, env: opts.env,
    isAiGenerated: true, aiDisclosureIncluded: disclosureIncluded,
  actorUserId: actor.userId,
  });
  if (!gate.allowed) {
    await updateAiSmsDraft(organizationId, draftId, {
      gateCode: gate.code, gateReason: gate.reason,
    });
    await auditCalling(organizationId, actor, ctx, 'ai_sms.draft.approve',
      'ai_sms_draft', String(draftId), 'denied', gate.code,
      { leadId: draft.leadId });
    throw callingForbidden(
      `Approval cannot queue this draft: ${gate.reason}`, gate.code);
  }
  await updateAiSmsDraft(organizationId, draftId, {
    decidedByUserId: actor.userId, decidedAt: new Date(), decisionNote: note,
  });
  const queued = await queueDraft(
    organizationId, actor, ctx, settings,
    { ...draft, decidedByUserId: actor.userId }, lead, 'queued_approved');
  return { ...queued, queued: true };
}

export async function sampleAiSmsQaManually(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, draftId: number
) {
  const draft = await getAiSmsDraft(organizationId, draftId);
  if (!draft) throw callingNotFound('AI SMS draft');
  const sample = await insertAiSmsQaSample({
    id: null, organizationId, draftId, leadId: draft.leadId,
    sampleReason: 'manual', status: 'pending', score: null, notes: null,
    reviewerUserId: null, reviewedAt: null, createdAt: null, updatedAt: null,
  });
  if (!sample) {
    const existing = (await listAiSmsQaSamples(organizationId))
      .find((q) => q.draftId === draftId);
    return { sample: existing ? publicAiSmsQaSample(existing) : null, duplicate: true };
  }
  await auditCalling(organizationId, actor, ctx, 'ai_sms.qa.sample',
    'ai_sms_qa_sample', String(sample.id), 'success', null, { draftId });
  return { sample: publicAiSmsQaSample(sample), duplicate: false };
}

export async function reviewAiSmsQaSample(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  sampleId: number, input: any
) {
  const sample = await getAiSmsQaSample(organizationId, sampleId);
  if (!sample) throw callingNotFound('AI SMS QA sample');
  if (sample.status === 'reviewed') {
    throw callingConflict('QA sample already reviewed', 'AI_SMS_QA_STATE');
  }
  const score = Number(input?.score);
  if (!Number.isInteger(score) || score < 1 || score > 5) {
    throw callingBad('score must be an integer 1..5');
  }
  const notes = String(input?.notes || '').trim().slice(0, 2000) || null;
  const updated = await updateAiSmsQaSample(organizationId, sampleId, {
    status: 'reviewed', score, notes,
    reviewerUserId: actor.userId, reviewedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'ai_sms.qa.review',
    'ai_sms_qa_sample', String(sampleId), 'success', null,
    { draftId: sample.draftId, score });
  return { sample: publicAiSmsQaSample(updated!) };
}
