/**
 * Number pools + reputation (Sprint 5 batch A, MCA-037).
 *
 * A pool groups VERIFIED sender-registry numbers for rotation:
 * local-presence match (same area code as the destination first),
 * round-robin / least-used ordering, and per-number daily caps.
 * Selection is used by the power dialer (MCA-038) and is fail-closed:
 * when every member is paused/quarantined/capped, selection returns a
 * coded block — it never falls back to an unverified or flagged
 * number.
 *
 * Reputation is recorded HONESTLY: the default is 'unknown' with
 * source 'unknown'. A spam flag exists only when a provider signal or
 * a named manual attestation records it (number_reputation_events is
 * the append-only evidence). The app never fabricates a reputation
 * score. Flagged/blocked numbers are auto-quarantined; an operator
 * can also pause/quarantine/release manually (audited).
 */
import {
  deleteNumberPool,
  deleteNumberPoolMember,
  getNumberPool,
  getNumberPoolMember,
  insertNumberPool,
  insertNumberPoolMember,
  insertNumberReputationEvent,
  listNumberPoolMembers,
  listNumberPools,
  listNumberReputationEvents,
  updateNumberPool,
  updateNumberPoolMember,
  type NumberPool,
  type NumberPoolMember,
  type ReputationSource,
  type ReputationStatus,
} from '../db/callingRepository.js';
import { getSenderIdentity, listSenderIdentities } from '../db/sprint2Repository.js';
import { evaluateSender, normalizeE164 } from './senderRegistry.js';
import {
  auditCalling,
  callingBad,
  callingConflict,
  callingNotFound,
  readDegradingCalling,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';

const PURPOSES = ['voice', 'sms', 'both'] as const;
const STRATEGIES = ['round_robin', 'least_used', 'local_presence_first'] as const;
export const REPUTATION_STATUSES: ReputationStatus[] = [
  'unknown', 'good', 'watch', 'flagged_spam', 'blocked',
];

function publicPool(pool: NumberPool, members: NumberPoolMember[]) {
  const counts = { active: 0, paused: 0, quarantined: 0, flagged: 0 };
  for (const m of members) {
    counts[m.status] += 1;
    if (m.reputationStatus === 'flagged_spam' || m.reputationStatus === 'blocked') {
      counts.flagged += 1;
    }
  }
  return {
    id: pool.id,
    name: pool.name,
    purpose: pool.purpose,
    rotationStrategy: pool.rotationStrategy,
    localPresence: pool.localPresence,
    dailyCapPerNumber: pool.dailyCapPerNumber,
    isActive: pool.isActive,
    archived: Boolean(pool.archivedAt),
    memberCounts: counts,
    members: members.map(publicMember),
    createdAt: pool.createdAt?.toISOString() ?? null,
    updatedAt: pool.updatedAt?.toISOString() ?? null,
  };
}

function publicMember(m: NumberPoolMember) {
  return {
    id: m.id,
    poolId: m.poolId,
    senderIdentityId: m.senderIdentityId,
    phoneE164: m.phoneE164,
    status: m.status,
    // Honest reputation: 'unknown' until a provider signal or a named
    // manual attestation says otherwise.
    reputationStatus: m.reputationStatus,
    reputationSource: m.reputationSource,
    reputationNote: m.reputationNote,
    attestedBy: m.attestedBy,
    attestedAt: m.attestedAt?.toISOString() ?? null,
    dailyCap: m.dailyCap,
    selectionsToday: m.selectionsToday,
    selectionsDate: m.selectionsDate,
    totalSelections: m.totalSelections,
    lastSelectedAt: m.lastSelectedAt?.toISOString() ?? null,
    quarantinedAt: m.quarantinedAt?.toISOString() ?? null,
    quarantineReason: m.quarantineReason,
    pausedAt: m.pausedAt?.toISOString() ?? null,
  };
}

function parsePoolInput(input: any, existing?: NumberPool) {
  const name = String(input?.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 120) throw callingBad('Pool name is required (max 120 characters)');
  const purpose = String(input?.purpose ?? existing?.purpose ?? 'voice');
  if (!(PURPOSES as readonly string[]).includes(purpose)) {
    throw callingBad(`purpose must be one of: ${PURPOSES.join(', ')}`);
  }
  const rotationStrategy = String(
    input?.rotationStrategy ?? existing?.rotationStrategy ?? 'round_robin'
  );
  if (!(STRATEGIES as readonly string[]).includes(rotationStrategy)) {
    throw callingBad(`rotationStrategy must be one of: ${STRATEGIES.join(', ')}`);
  }
  let dailyCapPerNumber: number | null =
    existing?.dailyCapPerNumber ?? null;
  if (input?.dailyCapPerNumber !== undefined) {
    if (input.dailyCapPerNumber === null || input.dailyCapPerNumber === '') {
      dailyCapPerNumber = null;
    } else {
      const n = Number(input.dailyCapPerNumber);
      if (!Number.isFinite(n) || n < 1 || n > 100_000) {
        throw callingBad('dailyCapPerNumber must be between 1 and 100000, or null for no cap');
      }
      dailyCapPerNumber = Math.floor(n);
    }
  }
  return {
    name,
    purpose: purpose as NumberPool['purpose'],
    rotationStrategy: rotationStrategy as NumberPool['rotationStrategy'],
    localPresence:
      input?.localPresence !== undefined
        ? Boolean(input.localPresence)
        : existing?.localPresence ?? true,
    dailyCapPerNumber,
    isActive:
      input?.isActive !== undefined ? Boolean(input.isActive) : existing?.isActive ?? true,
  };
}

export async function listPoolsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [pools, members] = await Promise.all([
      listNumberPools(organizationId),
      listNumberPoolMembers(organizationId),
    ]);
    return pools
      .filter((p) => !p.archivedAt)
      .map((p) => publicPool(p, members.filter((m) => m.poolId === p.id)));
  }, [] as ReturnType<typeof publicPool>[]);
  return { pools: data, storeAvailable };
}

export async function createPool(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const parsed = parsePoolInput(input);
  const created = await insertNumberPool({
    id: null, organizationId, ...parsed,
    lastSelectedMemberId: null, createdByUserId: actor.userId,
    archivedAt: null, createdAt: null, updatedAt: null,
  });
  if (!created) throw callingConflict('Pool could not be created', 'POOL_CREATE_FAILED');
  await auditCalling(organizationId, actor, ctx, 'number_pool.create', 'number_pool',
    String(created.id), 'success', null, { name: parsed.name, purpose: parsed.purpose });
  return { pool: publicPool(created, []) };
}

export async function updatePool(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number, input: any
) {
  const existing = await getNumberPool(organizationId, id);
  if (!existing || existing.archivedAt) throw callingNotFound('Number pool');
  const parsed = parsePoolInput(input, existing);
  const updated = await updateNumberPool(organizationId, id, parsed);
  if (!updated) throw callingNotFound('Number pool');
  await auditCalling(organizationId, actor, ctx, 'number_pool.update', 'number_pool',
    String(id), 'success', null, parsed);
  const members = await listNumberPoolMembers(organizationId, id);
  return { pool: publicPool(updated, members) };
}

export async function archivePool(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const existing = await getNumberPool(organizationId, id);
  if (!existing || existing.archivedAt) throw callingNotFound('Number pool');
  await updateNumberPool(organizationId, id, { archivedAt: new Date(), isActive: false });
  await auditCalling(organizationId, actor, ctx, 'number_pool.archive', 'number_pool', String(id));
  return { archived: true, poolId: id };
}

export async function deletePool(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const existing = await getNumberPool(organizationId, id);
  if (!existing) throw callingNotFound('Number pool');
  await deleteNumberPool(organizationId, id);
  await auditCalling(organizationId, actor, ctx, 'number_pool.delete', 'number_pool', String(id));
  return { deleted: true, poolId: id };
}

/**
 * Add a number to a pool. The number must be a VERIFIED sender
 * identity for this org/channel (evaluateSender) — pools never make
 * an unverified number dialable.
 */
export async function addPoolMember(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, poolId: number, input: any
) {
  const pool = await getNumberPool(organizationId, poolId);
  if (!pool || pool.archivedAt) throw callingNotFound('Number pool');
  const channel = pool.purpose === 'sms' ? 'sms' : 'voice';

  let sender = null as Awaited<ReturnType<typeof getSenderIdentity>>;
  if (input?.senderIdentityId != null) {
    sender = await getSenderIdentity(organizationId, Number(input.senderIdentityId));
    if (!sender) throw callingNotFound('Sender identity');
  } else if (input?.phoneE164 || input?.phone) {
    const phone = normalizeE164(String(input.phoneE164 || input.phone));
    if (!phone) throw callingBad('phoneE164 is not a valid E.164 number');
    const senders = await listSenderIdentities(organizationId);
    sender = senders.find((s) => normalizeE164(s.phoneE164) === phone) ?? null;
    if (!sender) {
      throw callingConflict(
        `Number ${phone} is not in the sender registry for this organisation; register and verify it before pooling`,
        'SENDER_NOT_REGISTERED'
      );
    }
  } else {
    throw callingBad('senderIdentityId or phoneE164 is required');
  }

  const verdict = evaluateSender([sender], {
    organizationId, fromNumber: sender.phoneE164, channel,
  });
  if (!verdict.allowed) {
    await auditCalling(organizationId, actor, ctx, 'number_pool.member_add', 'number_pool',
      String(poolId), 'denied', `${verdict.code}: ${verdict.reason}`);
    throw callingConflict(
      `Number cannot join the pool: ${verdict.reason}`, verdict.code
    );
  }

  let dailyCap: number | null = null;
  if (input?.dailyCap != null && input.dailyCap !== '') {
    const n = Number(input.dailyCap);
    if (!Number.isFinite(n) || n < 1) throw callingBad('dailyCap must be a positive number or null');
    dailyCap = Math.floor(n);
  }

  const created = await insertNumberPoolMember({
    id: null, organizationId, poolId,
    senderIdentityId: sender.id ?? null,
    phoneE164: normalizeE164(sender.phoneE164)!,
    status: 'active',
    reputationStatus: 'unknown', reputationSource: 'unknown',
    reputationNote: null, attestedBy: null, attestedAt: null,
    dailyCap, selectionsToday: 0, selectionsDate: null, totalSelections: 0,
    lastSelectedAt: null, quarantinedAt: null, quarantineReason: null,
    pausedAt: null, createdAt: null, updatedAt: null,
  });
  if (!created) {
    throw callingConflict('That number is already a member of this pool', 'POOL_MEMBER_EXISTS');
  }
  await auditCalling(organizationId, actor, ctx, 'number_pool.member_add', 'number_pool_member',
    String(created.id), 'success', null, { poolId, phoneE164: created.phoneE164 });
  return { member: publicMember(created) };
}

export async function removePoolMember(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, memberId: number
) {
  const member = await getNumberPoolMember(organizationId, memberId);
  if (!member) throw callingNotFound('Pool member');
  await deleteNumberPoolMember(organizationId, memberId);
  await auditCalling(organizationId, actor, ctx, 'number_pool.member_remove',
    'number_pool_member', String(memberId), 'success', null,
    { poolId: member.poolId, phoneE164: member.phoneE164 });
  return { removed: true, memberId };
}

export async function setPoolMemberStatus(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  memberId: number, input: any
) {
  const member = await getNumberPoolMember(organizationId, memberId);
  if (!member) throw callingNotFound('Pool member');
  const status = String(input?.status || '').trim();
  if (!['active', 'paused', 'quarantined'].includes(status)) {
    throw callingBad('status must be active, paused or quarantined');
  }
  const reason = String(input?.reason || '').trim() || null;
  if (status === 'quarantined' && !reason) {
    throw callingBad('A reason is required to quarantine a number');
  }
  if (
    status === 'active' &&
    (member.reputationStatus === 'flagged_spam' || member.reputationStatus === 'blocked') &&
    input?.acknowledgeFlag !== true
  ) {
    throw callingConflict(
      'This number is flagged (spam/blocked). Releasing it requires acknowledgeFlag=true and is audited.',
      'POOL_MEMBER_FLAGGED'
    );
  }
  const now = new Date();
  const updated = await updateNumberPoolMember(organizationId, memberId, {
    status: status as NumberPoolMember['status'],
    pausedAt: status === 'paused' ? now : null,
    quarantinedAt: status === 'quarantined' ? now : null,
    quarantineReason: status === 'quarantined' ? reason : null,
  });
  await auditCalling(organizationId, actor, ctx, 'number_pool.member_status',
    'number_pool_member', String(memberId), 'success', reason,
    { from: member.status, to: status, phoneE164: member.phoneE164 });
  return { member: publicMember(updated!) };
}

/**
 * Record a reputation signal. Source must be 'provider' (a signal the
 * provider actually sent, with detail) or 'manual' (a named operator
 * attestation). There is deliberately no way to record a reputation
 * the app invented. flagged_spam/blocked auto-quarantines the number.
 */
export async function recordReputationSignal(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  memberId: number, input: any
) {
  const member = await getNumberPoolMember(organizationId, memberId);
  if (!member) throw callingNotFound('Pool member');
  const signal = String(input?.signal || input?.reputationStatus || '').trim();
  if (!REPUTATION_STATUSES.includes(signal as ReputationStatus) || signal === 'unknown') {
    throw callingBad(
      `signal must be one of: ${REPUTATION_STATUSES.filter((s) => s !== 'unknown').join(', ')}`
    );
  }
  const source = String(input?.source || '').trim() as ReputationSource;
  if (source !== 'provider' && source !== 'manual') {
    throw callingBad(
      'source must be "provider" (an actual provider signal) or "manual" (a named attestation); reputation is never fabricated',
      'REPUTATION_SOURCE_REQUIRED'
    );
  }
  const detail = String(input?.detail || input?.note || '').trim();
  if (!detail) {
    throw callingBad('detail is required: what signal was observed, and where');
  }
  const attestedBy =
    source === 'manual'
      ? String(input?.attestedBy || actor.email || '').trim()
      : String(input?.attestedBy || 'provider').trim();
  if (source === 'manual' && !attestedBy) {
    throw callingBad('attestedBy is required for a manual reputation attestation');
  }

  const now = new Date();
  const flagged = signal === 'flagged_spam' || signal === 'blocked';
  await insertNumberReputationEvent({
    id: null, organizationId, poolMemberId: memberId,
    phoneE164: member.phoneE164, signal, source, detail,
    recordedByUserId: actor.userId, recordedByLabel: attestedBy,
    createdAt: null, updatedAt: null,
  });
  const updated = await updateNumberPoolMember(organizationId, memberId, {
    reputationStatus: signal as ReputationStatus,
    reputationSource: source,
    reputationNote: detail,
    attestedBy,
    attestedAt: now,
    ...(flagged
      ? {
          status: 'quarantined' as const,
          quarantinedAt: now,
          quarantineReason: `Auto-quarantined: ${signal} (${source}) — ${detail}`,
        }
      : {}),
  });
  await auditCalling(organizationId, actor, ctx, 'number_pool.reputation',
    'number_pool_member', String(memberId), 'success',
    `${signal} via ${source}: ${detail}`,
    { phoneE164: member.phoneE164, autoQuarantined: flagged });
  return { member: publicMember(updated!), autoQuarantined: flagged };
}

export async function listReputationEventsView(organizationId: number, memberId: number) {
  const member = await getNumberPoolMember(organizationId, memberId).catch(() => null);
  if (!member) throw callingNotFound('Pool member');
  const { data, storeAvailable } = await readDegradingCalling(
    () => listNumberReputationEvents(organizationId, memberId), [] as any[]
  );
  return {
    storeAvailable,
    events: data.map((e: any) => ({
      id: e.id, signal: e.signal, source: e.source, detail: e.detail,
      recordedByLabel: e.recordedByLabel,
      createdAt: e.createdAt?.toISOString?.() ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Selection (used by the dialer / campaigns; fail-closed)
// ---------------------------------------------------------------------------

export interface PoolSelection {
  allowed: boolean;
  code: string;
  reason: string;
  member?: NumberPoolMember;
  pool?: NumberPool;
}

function areaCode(e164: string | null | undefined): string | null {
  const digits = String(e164 || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1, 4);
  if (digits.length === 10) return digits.slice(0, 3);
  return null;
}

function todayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function effectiveSelectionsToday(member: NumberPoolMember, now: Date): number {
  return member.selectionsDate === todayKey(now) ? member.selectionsToday : 0;
}

/**
 * Pure ordering over eligible members (exported for tests): local
 * presence (same area code) first when enabled, then the pool's
 * rotation strategy. Round-robin rotates after lastSelectedMemberId.
 */
export function orderPoolCandidates(
  pool: Pick<NumberPool, 'rotationStrategy' | 'localPresence' | 'lastSelectedMemberId'>,
  members: NumberPoolMember[],
  destinationE164: string | null,
  now: Date
): NumberPoolMember[] {
  const destArea = areaCode(destinationE164);
  const localRank = (m: NumberPoolMember) =>
    pool.localPresence && destArea && areaCode(m.phoneE164) === destArea ? 0 : 1;
  const sorted = [...members].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  if (pool.rotationStrategy === 'round_robin' && pool.lastSelectedMemberId != null) {
    const idx = sorted.findIndex((m) => m.id === pool.lastSelectedMemberId);
    if (idx >= 0) {
      const rotated = [...sorted.slice(idx + 1), ...sorted.slice(0, idx + 1)];
      return rotated.sort((a, b) => localRank(a) - localRank(b));
    }
  }
  return sorted.sort((a, b) => {
    const byLocal = localRank(a) - localRank(b);
    if (byLocal !== 0) return byLocal;
    if (pool.rotationStrategy === 'least_used') {
      const byToday =
        effectiveSelectionsToday(a, now) - effectiveSelectionsToday(b, now);
      if (byToday !== 0) return byToday;
      const byTotal = a.totalSelections - b.totalSelections;
      if (byTotal !== 0) return byTotal;
    }
    const aLast = a.lastSelectedAt?.getTime() ?? 0;
    const bLast = b.lastSelectedAt?.getTime() ?? 0;
    if (aLast !== bLast) return aLast - bLast;
    return (a.id ?? 0) - (b.id ?? 0);
  });
}

/**
 * Select (and reserve) the next pool number for a destination.
 * Fail-closed: inactive/archived pool, no members, or every member
 * paused/quarantined/flagged/capped returns allowed=false with a
 * machine-readable code. A successful selection increments the
 * member's counters immediately (reservation), so concurrent dials
 * cannot all pick the same "least used" number.
 */
export async function selectPoolNumber(params: {
  organizationId: number;
  poolId: number;
  destinationE164: string | null;
  now?: Date;
}): Promise<PoolSelection> {
  const now = params.now ?? new Date();
  const pool = await getNumberPool(params.organizationId, params.poolId);
  if (!pool || pool.archivedAt) {
    return { allowed: false, code: 'POOL_NOT_FOUND', reason: 'Number pool not found in this organisation' };
  }
  if (!pool.isActive) {
    return { allowed: false, code: 'POOL_INACTIVE', reason: `Number pool "${pool.name}" is inactive`, pool };
  }
  const members = await listNumberPoolMembers(params.organizationId, pool.id!);
  if (members.length === 0) {
    return { allowed: false, code: 'POOL_EMPTY', reason: `Number pool "${pool.name}" has no numbers`, pool };
  }
  const eligible = members.filter((m) => {
    if (m.status !== 'active') return false;
    if (m.reputationStatus === 'flagged_spam' || m.reputationStatus === 'blocked') return false;
    const cap = m.dailyCap ?? pool.dailyCapPerNumber;
    if (cap != null && effectiveSelectionsToday(m, now) >= cap) return false;
    return true;
  });
  if (eligible.length === 0) {
    const quarantined = members.filter((m) => m.status === 'quarantined').length;
    return {
      allowed: false,
      code: 'POOL_ALL_UNAVAILABLE',
      reason:
        `Every number in pool "${pool.name}" is paused, quarantined (${quarantined}), ` +
        'flagged or at its daily cap; not dialling from a flagged number',
      pool,
    };
  }
  const [chosen] = orderPoolCandidates(pool, eligible, params.destinationE164, now);
  const selectionsToday = effectiveSelectionsToday(chosen, now) + 1;
  const updated = await updateNumberPoolMember(params.organizationId, chosen.id!, {
    selectionsToday,
    selectionsDate: todayKey(now),
    totalSelections: chosen.totalSelections + 1,
    lastSelectedAt: now,
  });
  await updateNumberPool(params.organizationId, pool.id!, {
    lastSelectedMemberId: chosen.id,
  });
  return {
    allowed: true,
    code: 'OK',
    reason: `Selected ${chosen.phoneE164} from pool "${pool.name}"`,
    member: updated ?? chosen,
    pool,
  };
}
