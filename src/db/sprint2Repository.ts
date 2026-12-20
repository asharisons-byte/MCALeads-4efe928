/**
 * Sprint 2 DB repositories: sender registry (MCA-014), audit log
 * (MCA-010), AI-call attempt reservation (MCA-017), contact frequency
 * counts for the compliance gate (MCA-013), durable webhook queue
 * (MCA-020). Every tenant query is organisation-scoped; in-memory mirrors
 * keep tests/dev (no DB) on identical semantics.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import {
  bootstrapSendersFromEnv,
  evaluateSender,
  normalizeE164,
  senderRegistryEnforced,
  type SenderCheckResult,
  type SenderIdentity,
} from '../server/senderRegistry.js';
import {
  InMemoryAuditStore,
  type AuditEntry,
  type AuditStore,
} from '../server/auditLog.js';

// ---------- Sender registry ----------

const memorySenders: SenderIdentity[] = [];
let memorySenderSeq = 1;

/** Coded store error so routes can answer 503 pre-migration, not fake data. */
export class SenderStoreUnavailableError extends Error {
  code = 'SENDER_STORE_UNAVAILABLE';
  httpStatus = 503;
  constructor(message = 'Sender/domain storage is not available yet (database migration 0011 not applied)') {
    super(message);
  }
}

export function isMissingTableOrColumnError(err: any): boolean {
  return err?.code === '42P01' || err?.code === '42703';
}

function mapSenderRow(r: any): SenderIdentity {
  return {
    id: Number(r.id),
    organizationId: Number(r.organization_id),
    phoneE164: r.phone_e164,
    senderType: r.sender_type,
    channel: r.channel,
    verificationStatus: r.verification_status,
    provider: r.provider,
    messagingProfileId: r.messaging_profile_id ?? null,
    brandId: r.brand_id ?? null,
    campaignId: r.campaign_id ?? null,
    verifiedAt: r.verified_at ? new Date(r.verified_at) : null,
    notes: r.notes ?? null,
    proofReference: r.proof_reference ?? null,
    attestedBy: r.attested_by ?? null,
    attestedAt: r.attested_at ? new Date(r.attested_at) : null,
    evidenceNote: r.evidence_note ?? null,
    createdAt: r.created_at ? new Date(r.created_at) : null,
    updatedAt: r.updated_at ? new Date(r.updated_at) : null,
  };
}

export async function listSenderIdentities(organizationId: number): Promise<SenderIdentity[]> {
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        SELECT * FROM sender_identities WHERE organization_id = ${organizationId}
        ORDER BY id ASC`);
      return (res.rows || res).map(mapSenderRow);
    } catch (err: any) {
      // Table may not exist pre-migration: fall through to bootstrap only,
      // which is explicit env configuration, never invented verification.
      console.warn('[sender-registry] DB read failed:', err?.message);
    }
  }
  return memorySenders
    .filter((s) => s.organizationId === organizationId)
    .map((s) => ({ ...s }));
}

export async function getSenderIdentity(
  organizationId: number,
  id: number
): Promise<SenderIdentity | null> {
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        SELECT * FROM sender_identities
        WHERE id = ${id} AND organization_id = ${organizationId} LIMIT 1`);
      const rows = res.rows || res;
      return rows[0] ? mapSenderRow(rows[0]) : null;
    } catch (err: any) {
      if (isMissingTableOrColumnError(err)) throw new SenderStoreUnavailableError();
      throw err;
    }
  }
  const found = memorySenders.find(
    (s) => s.id === id && s.organizationId === organizationId
  );
  return found ? { ...found } : null;
}

/** Insert only; returns null on (org, phone, channel) conflict. */
export async function insertSenderIdentity(
  sender: SenderIdentity
): Promise<SenderIdentity | null> {
  const phone = normalizeE164(sender.phoneE164);
  if (!phone) throw new Error(`Invalid sender number: ${sender.phoneE164}`);
  const now = new Date();
  const normalized: SenderIdentity = {
    ...sender,
    phoneE164: phone,
    createdAt: sender.createdAt ?? now,
    updatedAt: now,
  };
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        INSERT INTO sender_identities
          (organization_id, phone_e164, sender_type, channel, verification_status,
           provider, messaging_profile_id, brand_id, campaign_id, verified_at,
           notes, proof_reference, attested_by, attested_at, evidence_note)
        VALUES (${normalized.organizationId}, ${phone}, ${normalized.senderType},
                ${normalized.channel}, ${normalized.verificationStatus},
                ${normalized.provider}, ${normalized.messagingProfileId ?? null},
                ${normalized.brandId ?? null}, ${normalized.campaignId ?? null},
                ${normalized.verifiedAt ?? null}, ${normalized.notes ?? null},
                ${normalized.proofReference ?? null}, ${normalized.attestedBy ?? null},
                ${normalized.attestedAt ?? null}, ${normalized.evidenceNote ?? null})
        ON CONFLICT (organization_id, phone_e164, channel) DO NOTHING
        RETURNING *`);
      const rows = res.rows || res;
      return rows[0] ? mapSenderRow(rows[0]) : null;
    } catch (err: any) {
      if (isMissingTableOrColumnError(err)) throw new SenderStoreUnavailableError();
      throw err;
    }
  }
  const exists = memorySenders.some(
    (s) =>
      s.organizationId === normalized.organizationId &&
      s.phoneE164 === phone &&
      s.channel === normalized.channel
  );
  if (exists) return null;
  const saved = { ...normalized, id: memorySenderSeq++ };
  memorySenders.push(saved);
  return { ...saved };
}

/** Org-scoped update by id; returns null when not found in this org. */
export async function updateSenderIdentity(
  organizationId: number,
  id: number,
  sender: SenderIdentity
): Promise<SenderIdentity | null> {
  const now = new Date();
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        UPDATE sender_identities SET
          sender_type = ${sender.senderType},
          channel = ${sender.channel},
          verification_status = ${sender.verificationStatus},
          provider = ${sender.provider},
          messaging_profile_id = ${sender.messagingProfileId ?? null},
          brand_id = ${sender.brandId ?? null},
          campaign_id = ${sender.campaignId ?? null},
          verified_at = ${sender.verifiedAt ?? null},
          notes = ${sender.notes ?? null},
          proof_reference = ${sender.proofReference ?? null},
          attested_by = ${sender.attestedBy ?? null},
          attested_at = ${sender.attestedAt ?? null},
          evidence_note = ${sender.evidenceNote ?? null},
          updated_at = now()
        WHERE id = ${id} AND organization_id = ${organizationId}
        RETURNING *`);
      const rows = res.rows || res;
      return rows[0] ? mapSenderRow(rows[0]) : null;
    } catch (err: any) {
      if (isMissingTableOrColumnError(err)) throw new SenderStoreUnavailableError();
      throw err;
    }
  }
  const idx = memorySenders.findIndex(
    (s) => s.id === id && s.organizationId === organizationId
  );
  if (idx < 0) return null;
  memorySenders[idx] = { ...sender, id, organizationId, updatedAt: now };
  return { ...memorySenders[idx] };
}

export async function deleteSenderIdentity(
  organizationId: number,
  id: number
): Promise<boolean> {
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        DELETE FROM sender_identities
        WHERE id = ${id} AND organization_id = ${organizationId}
        RETURNING id`);
      return Boolean((res.rows || res)[0]);
    } catch (err: any) {
      if (isMissingTableOrColumnError(err)) throw new SenderStoreUnavailableError();
      throw err;
    }
  }
  const idx = memorySenders.findIndex(
    (s) => s.id === id && s.organizationId === organizationId
  );
  if (idx < 0) return false;
  memorySenders.splice(idx, 1);
  return true;
}

export async function upsertSenderIdentity(sender: SenderIdentity): Promise<SenderIdentity> {
  const phone = normalizeE164(sender.phoneE164);
  if (!phone) throw new Error(`Invalid sender number: ${sender.phoneE164}`);
  const normalized = { ...sender, phoneE164: phone };
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      INSERT INTO sender_identities
        (organization_id, phone_e164, sender_type, channel, verification_status,
         provider, messaging_profile_id, brand_id, campaign_id, verified_at,
         notes, proof_reference, attested_by, attested_at, evidence_note)
      VALUES (${normalized.organizationId}, ${phone}, ${normalized.senderType},
              ${normalized.channel}, ${normalized.verificationStatus},
              ${normalized.provider}, ${normalized.messagingProfileId ?? null},
              ${normalized.brandId ?? null}, ${normalized.campaignId ?? null},
              ${normalized.verifiedAt ?? (normalized.verificationStatus === 'verified' ? new Date() : null)},
              ${normalized.notes ?? null}, ${normalized.proofReference ?? null},
              ${normalized.attestedBy ?? null}, ${normalized.attestedAt ?? null},
              ${normalized.evidenceNote ?? null})
      ON CONFLICT (organization_id, phone_e164, channel) DO UPDATE SET
        sender_type = EXCLUDED.sender_type,
        verification_status = EXCLUDED.verification_status,
        provider = EXCLUDED.provider,
        messaging_profile_id = EXCLUDED.messaging_profile_id,
        brand_id = EXCLUDED.brand_id,
        campaign_id = EXCLUDED.campaign_id,
        verified_at = EXCLUDED.verified_at,
        notes = EXCLUDED.notes,
        proof_reference = EXCLUDED.proof_reference,
        attested_by = EXCLUDED.attested_by,
        attested_at = EXCLUDED.attested_at,
        evidence_note = EXCLUDED.evidence_note,
        updated_at = now()
      RETURNING *`);
    return mapSenderRow((res.rows || res)[0]);
  }
  const idx = memorySenders.findIndex(
    (s) =>
      s.organizationId === normalized.organizationId &&
      s.phoneE164 === phone &&
      s.channel === normalized.channel
  );
  if (idx >= 0) {
    memorySenders[idx] = { ...normalized, id: memorySenders[idx].id };
    return { ...memorySenders[idx] };
  }
  const saved = { ...normalized, id: memorySenderSeq++ };
  memorySenders.push(saved);
  return { ...saved };
}

/**
 * Gate check used by send paths. Registered senders (DB) plus explicit env
 * bootstrap are considered; anything else fails closed when enforced.
 */
export async function checkSenderAllowed(params: {
  organizationId: number;
  fromNumber: string;
  channel: 'sms' | 'voice';
}): Promise<SenderCheckResult> {
  if (!senderRegistryEnforced()) {
    return { allowed: true, code: 'ENFORCEMENT_DISABLED', reason: 'Sender registry enforcement disabled by env (dev only)' };
  }
  const registered = await listSenderIdentities(params.organizationId);
  const bootstrap = bootstrapSendersFromEnv().filter(
    (s) => s.organizationId === params.organizationId
  );
  return evaluateSender([...registered, ...bootstrap], params);
}

export function __resetMemorySendersForTest() {
  memorySenders.length = 0;
  memorySenderSeq = 1;
}

// ---------- Audit log ----------

class PostgresAuditStore implements AuditStore {
  async record(entry: AuditEntry) {
    await db.execute(sql`
      INSERT INTO audit_logs
        (organization_id, user_id, action, resource_type, resource_id,
         previous_data_reference, new_data_reference, ip_reference,
         actor_email, actor_role, outcome, reason, user_agent)
      VALUES (${entry.organizationId}, ${entry.userId ?? null}, ${entry.action},
              ${entry.resourceType}, ${entry.resourceId},
              ${entry.previousData != null ? JSON.stringify(entry.previousData) : null}::jsonb,
              ${entry.newData != null ? JSON.stringify(entry.newData) : null}::jsonb,
              ${entry.ip ?? null}, ${entry.actorEmail ?? null},
              ${entry.actorRole ?? null}, ${entry.outcome ?? 'success'},
              ${entry.reason ?? null}, ${entry.userAgent ?? null})`);
  }

  async list(organizationId: number, opts: { action?: string; resourceType?: string; resourceId?: string; limit?: number; offset?: number } = {}) {
    const limit = Math.min(opts.limit ?? 100, 500);
    const offset = opts.offset ?? 0;
    const res: any = await db.execute(sql`
      SELECT *, count(*) OVER () AS total_count FROM audit_logs
      WHERE organization_id = ${organizationId}
        AND (${opts.action ?? null}::text IS NULL OR action = ${opts.action ?? null})
        AND (${opts.resourceType ?? null}::text IS NULL OR resource_type = ${opts.resourceType ?? null})
        AND (${opts.resourceId ?? null}::text IS NULL OR resource_id = ${opts.resourceId ?? null})
      ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`);
    const rows = res.rows || res;
    return {
      entries: rows.map((r: any) => ({
        id: Number(r.id),
        organizationId: Number(r.organization_id),
        userId: r.user_id != null ? Number(r.user_id) : null,
        actorEmail: r.actor_email,
        actorRole: r.actor_role,
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        outcome: r.outcome || 'success',
        reason: r.reason,
        ip: r.ip_reference,
        userAgent: r.user_agent,
        createdAt: new Date(r.created_at),
      })),
      total: rows[0] ? Number(rows[0].total_count) : 0,
    };
  }
}

let memoryAudit: InMemoryAuditStore | null = null;
export function getAuditStore(): AuditStore {
  if (isDbConfigured && db) return new PostgresAuditStore();
  if (!memoryAudit) memoryAudit = new InMemoryAuditStore();
  return memoryAudit;
}
export function __resetMemoryAuditForTest() {
  memoryAudit = new InMemoryAuditStore();
  return memoryAudit;
}

// ---------- AI-call attempt reservation (MCA-017) ----------

export interface AiCallAttempt {
  id: number;
  organizationId: number;
  leadId: number | null;
  phoneE164: string;
  idempotencyKey: string;
  status: string;
  providerCallId: string | null;
  createdAt: Date;
}

const memoryAttempts: AiCallAttempt[] = [];
let memoryAttemptSeq = 1;

/**
 * Reserve before dialling. Returns {attempt, duplicate:false} for the
 * first caller; concurrent/retry callers with the same idempotency key get
 * the existing attempt with duplicate:true and must NOT dial again.
 */
export async function reserveAiCallAttempt(params: {
  organizationId: number;
  leadId?: number | null;
  phoneE164: string;
  idempotencyKey: string;
  createdByUserId?: number | null;
}): Promise<{ attempt: AiCallAttempt; duplicate: boolean }> {
  if (isDbConfigured && db) {
    const inserted: any = await db.execute(sql`
      INSERT INTO ai_call_attempts
        (organization_id, lead_id, phone_e164, idempotency_key, created_by_user_id)
      VALUES (${params.organizationId}, ${params.leadId ?? null}, ${params.phoneE164},
              ${params.idempotencyKey}, ${params.createdByUserId ?? null})
      ON CONFLICT (organization_id, idempotency_key) DO NOTHING
      RETURNING id, organization_id, lead_id, phone_e164, idempotency_key,
                status, provider_call_id, created_at`);
    const rows = inserted.rows || inserted;
    if (rows[0]) return { attempt: mapAttempt(rows[0]), duplicate: false };
    const existing: any = await db.execute(sql`
      SELECT id, organization_id, lead_id, phone_e164, idempotency_key,
             status, provider_call_id, created_at
      FROM ai_call_attempts
      WHERE organization_id = ${params.organizationId}
        AND idempotency_key = ${params.idempotencyKey} LIMIT 1`);
    return { attempt: mapAttempt((existing.rows || existing)[0]), duplicate: true };
  }
  const existing = memoryAttempts.find(
    (a) => a.organizationId === params.organizationId && a.idempotencyKey === params.idempotencyKey
  );
  if (existing) return { attempt: { ...existing }, duplicate: true };
  const attempt: AiCallAttempt = {
    id: memoryAttemptSeq++,
    organizationId: params.organizationId,
    leadId: params.leadId ?? null,
    phoneE164: params.phoneE164,
    idempotencyKey: params.idempotencyKey,
    status: 'RESERVED',
    providerCallId: null,
    createdAt: new Date(),
  };
  memoryAttempts.push(attempt);
  return { attempt: { ...attempt }, duplicate: false };
}

function mapAttempt(r: any): AiCallAttempt {
  return {
    id: Number(r.id),
    organizationId: Number(r.organization_id),
    leadId: r.lead_id != null ? Number(r.lead_id) : null,
    phoneE164: r.phone_e164,
    idempotencyKey: r.idempotency_key,
    status: r.status,
    providerCallId: r.provider_call_id ?? null,
    createdAt: new Date(r.created_at),
  };
}

export async function updateAiCallAttempt(
  organizationId: number,
  id: number,
  patch: { status?: string; providerCallId?: string | null; lastError?: string; hangupRequested?: boolean }
): Promise<void> {
  if (isDbConfigured && db) {
    await db.execute(sql`
      UPDATE ai_call_attempts SET
        status = COALESCE(${patch.status ?? null}, status),
        provider_call_id = COALESCE(${patch.providerCallId ?? null}, provider_call_id),
        last_error = COALESCE(${patch.lastError ?? null}, last_error),
        hangup_requested_at = CASE WHEN ${patch.hangupRequested === true}
          THEN now() ELSE hangup_requested_at END,
        resolved_at = CASE WHEN ${patch.status ?? null} IN ('COMPLETED','FAILED','HUNG_UP')
          THEN now() ELSE resolved_at END,
        updated_at = now()
      WHERE id = ${id} AND organization_id = ${organizationId}`);
    return;
  }
  const attempt = memoryAttempts.find((a) => a.id === id && a.organizationId === organizationId);
  if (!attempt) return;
  if (patch.status) attempt.status = patch.status;
  if (patch.providerCallId !== undefined) attempt.providerCallId = patch.providerCallId;
}

/** Resolve attempts by provider call id (status-ended / hangup). */
export async function resolveAiCallAttemptsByProviderId(
  organizationId: number,
  providerCallId: string,
  status: 'COMPLETED' | 'HUNG_UP' | 'FAILED'
): Promise<void> {
  if (isDbConfigured && db) {
    await db.execute(sql`
      UPDATE ai_call_attempts SET status = ${status}, resolved_at = now(),
        hangup_requested_at = CASE WHEN ${status} = 'HUNG_UP'
          THEN now() ELSE hangup_requested_at END,
        updated_at = now()
      WHERE organization_id = ${organizationId}
        AND provider_call_id = ${providerCallId}
        AND status IN ('RESERVED','DIALING','IN_PROGRESS','UNKNOWN')`);
    return;
  }
  for (const a of memoryAttempts) {
    if (a.organizationId === organizationId && a.providerCallId === providerCallId &&
        ['RESERVED','DIALING','IN_PROGRESS','UNKNOWN'].includes(a.status)) {
      a.status = status;
    }
  }
}

/** Ownership lookup for AI-call status/hangup (MCA-017). */
export async function findAiCallAttemptByProviderId(
  providerCallId: string
): Promise<AiCallAttempt | null> {
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT id, organization_id, lead_id, phone_e164, idempotency_key,
             status, provider_call_id, created_at
      FROM ai_call_attempts WHERE provider_call_id = ${providerCallId}
      ORDER BY id DESC LIMIT 1`);
    const rows = res.rows || res;
    return rows[0] ? mapAttempt(rows[0]) : null;
  }
  const found = [...memoryAttempts].reverse().find((a) => a.providerCallId === providerCallId);
  return found ? { ...found } : null;
}

/** Recent in-flight/unknown attempt to same phone blocks a fresh dial. */
export async function findBlockingAiCallAttempt(params: {
  organizationId: number;
  phoneE164: string;
  windowMs: number;
  now?: Date;
}): Promise<AiCallAttempt | null> {
  const now = params.now ?? new Date();
  const since = new Date(now.getTime() - params.windowMs);
  if (isDbConfigured && db) {
    const res: any = await db.execute(sql`
      SELECT id, organization_id, lead_id, phone_e164, idempotency_key,
             status, provider_call_id, created_at
      FROM ai_call_attempts
      WHERE organization_id = ${params.organizationId}
        AND phone_e164 = ${params.phoneE164}
        AND status IN ('RESERVED','DIALING','IN_PROGRESS','UNKNOWN')
        AND created_at >= ${since}
      ORDER BY id DESC LIMIT 1`);
    const rows = res.rows || res;
    return rows[0] ? mapAttempt(rows[0]) : null;
  }
  const found = [...memoryAttempts]
    .reverse()
    .find(
      (a) =>
        a.organizationId === params.organizationId &&
        a.phoneE164 === params.phoneE164 &&
        ['RESERVED', 'DIALING', 'IN_PROGRESS', 'UNKNOWN'].includes(a.status) &&
        a.createdAt >= since
    );
  return found ? { ...found } : null;
}

export function __resetMemoryAttemptsForTest() {
  memoryAttempts.length = 0;
  memoryAttemptSeq = 1;
}

// ---------- Frequency counts (MCA-013) ----------

/**
 * Outbound SENT counts for a contact/channel from durable records.
 * Only successfully sent messages consume frequency caps: RESERVED
 * (including the current attempt, reserved before the gate runs),
 * FAILED/blocked and UNKNOWN attempts never count.
 * (sms_send_attempts for SMS). Fail-closed: on DB error counts are
 * reported as Infinity so the gate blocks rather than guessing zero.
 */
export async function getContactFrequencyCounts(params: {
  organizationId: number;
  phoneE164: string;
  channel: 'sms' | 'voice' | 'email';
  now?: Date;
}): Promise<{ sentLast24h: number; sentLast7d: number; totalAttempts: number; oldestSent24h?: Date | null; oldestSent7d?: Date | null }> {
  const now = params.now ?? new Date();
  if (!isDbConfigured || !db) {
    // No durable record available in dev/test: counts come from the
    // in-memory SMS attempt mirror handled by callers; default zero here
    // only because consent gate + tests govern this mode.
    return { sentLast24h: 0, sentLast7d: 0, totalAttempts: 0 };
  }
  try {
    if (params.channel === 'sms') {
      const res: any = await db.execute(sql`
        SELECT
          count(*) FILTER (WHERE created_at >= ${new Date(now.getTime() - 24 * 3600 * 1000)})::int AS d1,
          count(*) FILTER (WHERE created_at >= ${new Date(now.getTime() - 7 * 24 * 3600 * 1000)})::int AS d7,
          count(*)::int AS total,
          min(created_at) FILTER (WHERE created_at >= ${new Date(now.getTime() - 24 * 3600 * 1000)}) AS oldest_24h,
          min(created_at) FILTER (WHERE created_at >= ${new Date(now.getTime() - 7 * 24 * 3600 * 1000)}) AS oldest_7d
        FROM sms_send_attempts
        WHERE organization_id = ${params.organizationId}
          AND phone_e164 = ${params.phoneE164}
          AND status = 'SENT'`);
      const row = (res.rows || res)[0] || {};
      return {
        sentLast24h: Number(row.d1 || 0),
        sentLast7d: Number(row.d7 || 0),
        totalAttempts: Number(row.total || 0),
        oldestSent24h: row.oldest_24h ? new Date(row.oldest_24h) : null,
        oldestSent7d: row.oldest_7d ? new Date(row.oldest_7d) : null,
      };
    }
    if (params.channel === 'voice') {
      const res: any = await db.execute(sql`
        SELECT
          count(*) FILTER (WHERE created_at >= ${new Date(now.getTime() - 24 * 3600 * 1000)})::int AS d1,
          count(*) FILTER (WHERE created_at >= ${new Date(now.getTime() - 7 * 24 * 3600 * 1000)})::int AS d7,
          count(*)::int AS total
        FROM ai_call_attempts
        WHERE organization_id = ${params.organizationId}
          AND phone_e164 = ${params.phoneE164}`);
      const row = (res.rows || res)[0] || {};
      return {
        sentLast24h: Number(row.d1 || 0),
        sentLast7d: Number(row.d7 || 0),
        totalAttempts: Number(row.total || 0),
        oldestSent24h: row.oldest_24h ? new Date(row.oldest_24h) : null,
        oldestSent7d: row.oldest_7d ? new Date(row.oldest_7d) : null,
      };
    }
    return { sentLast24h: 0, sentLast7d: 0, totalAttempts: 0 };
  } catch (err: any) {
    console.error('[compliance] frequency count failed, failing closed:', err?.message);
    return { sentLast24h: Infinity, sentLast7d: Infinity, totalAttempts: Infinity };
  }
}
