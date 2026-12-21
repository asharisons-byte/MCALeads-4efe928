/**
 * Per-team-user compliance controls (director-granted exemptions).
 *
 * Director selects a staff user and Give/Remove each compliance
 * function. ON (default) = enforced; OFF = exempt for sends/calls
 * initiated by that staff user where the code path carries the actor
 * (manual/batch SMS, queued SMS/AI-call dispatch with _actor,
 * AI-call start, power dialer, campaign evaluation, sequence/
 * workflow/inbox gates with actor). System cron/autonomous paths
 * with no actor never exempt.
 *
 * NEVER bypassed by any toggle: opt-out/STOP, revoked/expired
 * consent, do-not-contact/suppression/DNC, sender registry,
 * provider errors, anti-duplicate/UNKNOWN guards, plan usage caps,
 * concurrency/abandonment + number-pool quarantine (operational).
 * Every change and every bypass use is audit-logged by callers via
 * auditComplianceBypass / put audit hook.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from '../db/index.js';
import { canonicalizeRole } from '../utils/permissions.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { recordAudit, type AuditEntry } from './auditLog.js';

export const COMPLIANCE_FLAGS = [
  'smsConsent', 'smsTiming', 'smsDailyCap', 'smsLimits', 'smsAiDisclosure',
  'callConsent', 'callTiming', 'callDailyCap', 'callLimits',
  'callAiDisclosure', 'callRecordingDisclosure',
] as const;
export type ComplianceFlag = (typeof COMPLIANCE_FLAGS)[number];
export type EnforcedFlags = Record<ComplianceFlag, boolean>;

export const DEFAULT_ENFORCED: EnforcedFlags = Object.fromEntries(
  COMPLIANCE_FLAGS.map((f) => [f, true])
) as EnforcedFlags;

export const COMPLIANCE_FLAG_LABELS: Record<ComplianceFlag, string> = {
  smsConsent: 'SMS — Consent check',
  smsTiming: 'SMS — Timing / quiet hours (21:00–08:00 lead-local + timezone known)',
  smsDailyCap: 'SMS — 1 SMS/day cap',
  smsLimits: 'SMS — Limits (3/week + 10 lifetime)',
  smsAiDisclosure: 'SMS — AI disclosure',
  callConsent: 'Call — Consent check',
  callTiming: 'Call — Timing / quiet hours (21:00–08:00 lead-local + timezone known)',
  callDailyCap: 'Call — 1 call/day cap',
  callLimits: 'Call — Limits (3/week + 10 lifetime)',
  callAiDisclosure: 'Call — AI disclosure',
  callRecordingDisclosure: 'Call — Recording disclosure',
};

export interface ComplianceActor { userId: number; email?: string | null; role: string }
export interface UserComplianceState {
  organizationId: number; userId: number; enforced: EnforcedFlags;
  reason: string | null; expiresAt: string | null; expired: boolean;
  updatedBy: number | null; updatedAt: string | null;
}

export class ComplianceControlError extends Error {
  code: string; httpStatus: number;
  constructor(code: string, httpStatus: number, message: string) {
    super(message); this.code = code; this.httpStatus = httpStatus;
  }
}

const memory = new Map<string, UserComplianceState>();
export function resetUserComplianceMemoryForTests() { memory.clear(); }
const key = (org: number, user: number) => `${org}:${user}`;

function normalizeEnforced(input: any, base: EnforcedFlags = DEFAULT_ENFORCED): EnforcedFlags {
  const out = { ...base };
  for (const f of COMPLIANCE_FLAGS) {
    if (input && typeof input[f] === 'boolean') out[f] = input[f];
  }
  return out;
}

function state(org: number, user: number, row: any): UserComplianceState {
  const expiresAt = row?.expiresAt ?? row?.expires_at ?? null;
  const expired = Boolean(expiresAt && new Date(expiresAt).getTime() <= Date.now());
  return {
    organizationId: org, userId: user,
    enforced: expired ? { ...DEFAULT_ENFORCED } : normalizeEnforced(row?.enforced ?? row?.flags),
    reason: row?.reason ?? null,
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    expired,
    updatedBy: row?.updatedBy ?? row?.updated_by ?? null,
    updatedAt: row?.updatedAt ?? row?.updated_at
      ? new Date(row.updatedAt ?? row.updated_at).toISOString() : null,
  };
}

export async function getUserCompliance(org: number, userId: number): Promise<UserComplianceState> {
  if (!Number.isInteger(userId) || userId <= 0) return state(org, userId, null);
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        SELECT flags, reason, expires_at, updated_by, updated_at
        FROM user_compliance_overrides
        WHERE organization_id = ${org} AND user_id = ${userId} LIMIT 1`);
      if (res?.rows?.[0]) return state(org, userId, res.rows[0]);
      return state(org, userId, null);
    } catch (err: any) {
      // Pre-0018: fail closed (all enforced), never exempt on error.
      console.warn('[compliance-controls] read warning:', err?.message);
      return state(org, userId, null);
    }
  }
  return memory.get(key(org, userId)) ?? state(org, userId, null);
}

export async function putUserCompliance(params: {
  organizationId: number; actor: ComplianceActor; targetUserId: number;
  enforced: Partial<EnforcedFlags>; reason?: string | null;
  expiresAt?: string | null;
  audit?: (e: AuditEntry) => Promise<void>;
  targetExists?: (org: number, userId: number) => Promise<boolean>;
  ctx?: { ip?: string | null; userAgent?: string | null };
}): Promise<UserComplianceState> {
  if (canonicalizeRole(params.actor.role) !== 'AGENCY_DIRECTOR') {
    throw new ComplianceControlError('DIRECTOR_ONLY', 403,
      'Forbidden: Only an Agency Director can change compliance controls');
  }
  const org = params.organizationId; const target = Number(params.targetUserId);
  if (!Number.isInteger(target) || target <= 0) {
    throw new ComplianceControlError('BAD_USER', 400, 'Valid staff user is required');
  }
  if (params.targetExists && !(await params.targetExists(org, target))) {
    throw new ComplianceControlError('USER_NOT_FOUND', 404, 'Staff user not found in your organization');
  }
  let expiresAt: string | null = null;
  if (params.expiresAt) {
    const d = new Date(params.expiresAt);
    if (Number.isNaN(d.getTime())) throw new ComplianceControlError('BAD_EXPIRY', 400, 'Invalid expiry date');
    expiresAt = d.toISOString();
  }
  const before = await getUserCompliance(org, target);
  const enforced = normalizeEnforced(params.enforced, before.expired ? DEFAULT_ENFORCED : before.enforced);
  const reason = params.reason ? String(params.reason).slice(0, 500) : null;
  const now = new Date();
  if (isDbConfigured && db) {
    await db.execute(sql`
      INSERT INTO user_compliance_overrides
        (organization_id, user_id, flags, reason, expires_at, updated_by, updated_at, created_at)
      VALUES (${org}, ${target}, ${JSON.stringify(enforced)}::jsonb, ${reason},
              ${expiresAt}, ${params.actor.userId}, ${now}, ${now})
      ON CONFLICT (organization_id, user_id) DO UPDATE SET
        flags = EXCLUDED.flags, reason = EXCLUDED.reason,
        expires_at = EXCLUDED.expires_at, updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at`);
  } else {
    memory.set(key(org, target), state(org, target,
      { enforced, reason, expiresAt, updatedBy: params.actor.userId, updatedAt: now }));
  }
  const after = await getUserCompliance(org, target);
  const auditFn = params.audit ?? ((e: AuditEntry) => recordAudit(getAuditStore(), e));
  await auditFn({
    organizationId: org, userId: params.actor.userId,
    actorEmail: params.actor.email ?? null, actorRole: params.actor.role,
    action: 'compliance.user_override.update', resourceType: 'user',
    resourceId: String(target), outcome: 'success',
    reason: reason || 'compliance controls updated',
    ip: params.ctx?.ip ?? null, userAgent: params.ctx?.userAgent ?? null,
    previousData: before.enforced, newData: { enforced: after.enforced, expiresAt },
  });
  return after;
}

/** Gate-code exemptions for a channel from enforced flags. */
export function exemptionsFor(enforced: EnforcedFlags, channel: 'sms' | 'voice'): Set<string> {
  const p = channel === 'sms' ? 'sms' : 'call';
  const out = new Set<string>();
  if (!enforced[`${p}Timing` as ComplianceFlag]) { out.add('QUIET_HOURS'); out.add('TIMEZONE_UNKNOWN'); }
  if (!enforced[`${p}DailyCap` as ComplianceFlag]) out.add('FREQUENCY_CAP_DAILY');
  if (!enforced[`${p}Limits` as ComplianceFlag]) { out.add('FREQUENCY_CAP_WEEKLY'); out.add('ATTEMPT_CAP'); }
  if (!enforced[`${p}AiDisclosure` as ComplianceFlag]) out.add('AI_DISCLOSURE_REQUIRED');
  if (channel === 'voice' && !enforced.callRecordingDisclosure) out.add('RECORDING_DISCLOSURE_REQUIRED');
  return out;
}

/** Consent toggle exempts ONLY unknown-consent. Hard codes never. */
export function consentExemptionApplies(
  enforced: EnforcedFlags, channel: 'sms' | 'voice', code?: string | null
): boolean {
  if (code !== 'CONSENT_REQUIRED') return false;
  return channel === 'sms' ? !enforced.smsConsent : !enforced.callConsent;
}

export function exemptFlagNames(enforced: EnforcedFlags): ComplianceFlag[] {
  return COMPLIANCE_FLAGS.filter((f) => !enforced[f]);
}

/**
 * Resolve actor overrides + which exemptions would actually be used.
 * Returns null enforced when no actor / all enforced (cheap path).
 */
export async function resolveActorCompliance(
  organizationId: number, actorUserId: number | null | undefined
): Promise<{ enforced: EnforcedFlags; exemptFlags: ComplianceFlag[] } | null> {
  if (!actorUserId || !Number.isInteger(Number(actorUserId))) return null;
  const s = await getUserCompliance(organizationId, Number(actorUserId));
  const exemptFlags = exemptFlagNames(s.enforced);
  return exemptFlags.length ? { enforced: s.enforced, exemptFlags } : null;
}

export async function auditComplianceBypass(params: {
  organizationId: number; actorUserId: number; actorEmail?: string | null;
  actorRole?: string | null; channel: 'sms' | 'voice'; resourceId: string;
  flagsUsed: string[]; ip?: string | null;
}): Promise<void> {
  if (!params.flagsUsed.length) return;
  await recordAudit(getAuditStore(), {
    organizationId: params.organizationId, userId: params.actorUserId,
    actorEmail: params.actorEmail ?? null, actorRole: params.actorRole ?? null,
    action: 'compliance.user_override.bypass', resourceType: params.channel,
    resourceId: params.resourceId, outcome: 'success',
    reason: `user_compliance_override:${params.flagsUsed.join(',')}`,
    ip: params.ip ?? null, newData: { flagsUsed: params.flagsUsed },
  });
}
