/**
 * Per-org PII redaction policy (Sprint 6 batch A, MCA-044).
 *
 * Non-destructive by default: redaction is applied to copies used for
 * logs, exports and AI prompts. Stored lead data is NEVER changed by
 * the policy — the only destructive path is the explicit, permission-
 * gated, confirm-required redact-lead action in aiCostService, which
 * is audited. Pure masking primitives live in piiRedactionCore.ts.
 *
 * Default policy (no stored row): phone + email redacted in logs,
 * exports and prompts, full mask. Contact/business name and address
 * are redacted only when the org policy lists them (names are needed
 * for useful AI drafts and legitimate exports).
 */
import {
  listPiiRedactionPolicies,
  upsertPiiRedactionPolicy,
  CostAttributionStoreUnavailableError,
  type PiiField,
  type PiiMaskStyle,
  type PiiRedactionPolicy,
} from '../db/costAttributionRepository.js';
import { auditCalling, callingBad, type CallingActor, type CallingCtx } from './callingCore.js';
import {
  DEFAULT_PII_POLICY,
  PII_FIELDS,
  redactForLog,
  redactText,
  type EffectivePiiPolicy,
} from './piiRedactionCore.js';

export {
  DEFAULT_PII_POLICY,
  PII_FIELDS,
  maskValue,
  redactForLog,
  redactRecord,
  redactText,
  type EffectivePiiPolicy,
  type KnownPiiValues,
} from './piiRedactionCore.js';

// Short-TTL cache: audit/log paths consult the policy on every write.
const policyCache = new Map<number, { policy: EffectivePiiPolicy; expiresAt: number }>();
export function __clearPiiPolicyCacheForTest() {
  policyCache.clear();
}

export async function effectivePiiPolicy(
  organizationId: number
): Promise<EffectivePiiPolicy> {
  const cached = policyCache.get(organizationId);
  if (cached && cached.expiresAt > Date.now()) return cached.policy;
  const policy = await loadPiiPolicy(organizationId);
  policyCache.set(organizationId, { policy, expiresAt: Date.now() + 30_000 });
  return policy;
}

async function loadPiiPolicy(
  organizationId: number
): Promise<EffectivePiiPolicy> {
  try {
    const rows = await listPiiRedactionPolicies(organizationId);
    const row = rows[0];
    if (!row) return { ...DEFAULT_PII_POLICY };
    return {
      fields: (row.fields ?? []).filter((f) => PII_FIELDS.includes(f)),
      applyToLogs: row.applyToLogs,
      applyToExports: row.applyToExports,
      applyToPrompts: row.applyToPrompts,
      maskStyle: row.maskStyle === 'partial' ? 'partial' : 'full',
      isActive: row.isActive,
      source: 'stored',
      storeAvailable: true,
      updatedByUserId: row.updatedByUserId,
      updatedAt: row.updatedAt?.toISOString() ?? null,
    };
  } catch (err: any) {
    if (err instanceof CostAttributionStoreUnavailableError) {
      // Pre-migration: the safe default still redacts phone/email.
      return { ...DEFAULT_PII_POLICY, storeAvailable: false };
    }
    throw err;
  }
}

export function publicPiiPolicy(policy: EffectivePiiPolicy) {
  return {
    ...policy,
    availableFields: PII_FIELDS,
    note: policy.source === 'default'
      ? 'Default policy: phone and email are redacted in logs and AI prompts; export redaction is opt-in. Stored lead data is never changed by redaction.'
      : 'Organisation policy. Stored lead data is never changed by redaction; only copies used for logs, exports and AI prompts are masked.',
  };
}

export async function piiPolicyView(organizationId: number) {
  const policy = await effectivePiiPolicy(organizationId);
  return { storeAvailable: policy.storeAvailable, policy: publicPiiPolicy(policy) };
}

export async function updatePiiPolicy(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const fieldsRaw = input?.fields;
  if (!Array.isArray(fieldsRaw)) {
    throw callingBad('fields must be an array of PII field names', 'PII_FIELDS_INVALID');
  }
  const fields = [...new Set(fieldsRaw.map((f: any) => String(f).trim()))] as PiiField[];
  const unknown = fields.filter((f) => !PII_FIELDS.includes(f));
  if (unknown.length) {
    throw callingBad(
      `Unknown PII fields: ${unknown.join(', ')}. Allowed: ${PII_FIELDS.join(', ')}`,
      'PII_FIELDS_INVALID');
  }
  const bool = (value: unknown, name: string): boolean => {
    if (typeof value !== 'boolean') throw callingBad(`${name} must be a boolean`);
    return value;
  };
  const maskStyle = String(input?.maskStyle || 'full');
  if (maskStyle !== 'full' && maskStyle !== 'partial') {
    throw callingBad('maskStyle must be full or partial', 'PII_MASK_STYLE_INVALID');
  }
  const previous = await effectivePiiPolicy(organizationId);
  const row: PiiRedactionPolicy = {
    id: null,
    organizationId,
    fields,
    applyToLogs: bool(input?.applyToLogs, 'applyToLogs'),
    applyToExports: bool(input?.applyToExports, 'applyToExports'),
    applyToPrompts: bool(input?.applyToPrompts, 'applyToPrompts'),
    maskStyle: maskStyle as PiiMaskStyle,
    isActive: input?.isActive === undefined ? true : bool(input.isActive, 'isActive'),
    updatedByUserId: actor.userId,
    createdAt: null,
    updatedAt: null,
  };
  // Mutation fails closed pre-migration (coded 503 from the repository).
  const saved = await upsertPiiRedactionPolicy(row);
  policyCache.delete(organizationId);
  await auditCalling(organizationId, actor, ctx, 'pii.policy.update',
    'pii_redaction_policy', String(saved?.id ?? organizationId), 'success', null,
    {
      previous: {
        fields: previous.fields, applyToLogs: previous.applyToLogs,
        applyToExports: previous.applyToExports, applyToPrompts: previous.applyToPrompts,
        maskStyle: previous.maskStyle, isActive: previous.isActive, source: previous.source,
      },
      next: {
        fields, applyToLogs: row.applyToLogs, applyToExports: row.applyToExports,
        applyToPrompts: row.applyToPrompts, maskStyle: row.maskStyle, isActive: row.isActive,
      },
    });
  return piiPolicyView(organizationId);
}

/**
 * Console log helper that never prints unredacted PII for the org.
 * Falls back to the default policy if the store is unavailable.
 */
export async function logRedacted(
  organizationId: number,
  level: 'log' | 'warn' | 'error',
  message: string,
  detail?: unknown
): Promise<void> {
  const policy = await effectivePiiPolicy(organizationId).catch(() => ({ ...DEFAULT_PII_POLICY }));
  const safeMessage = policy.applyToLogs ? redactText(message, policy) : message;
  if (detail === undefined) {
    console[level](safeMessage);
  } else {
    console[level](safeMessage, redactForLog(detail, policy));
  }
}
