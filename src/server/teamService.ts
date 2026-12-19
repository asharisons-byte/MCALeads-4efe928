/**
 * Team members / roles / invites service (Sprint 3, MCA-053).
 *
 * All entry points are org-scoped and called only behind
 * requirePermission('team.manage') (director + sales manager). Extra
 * guards on top of the permission:
 * - Only an Agency Director may invite, promote to, demote or remove
 *   an Agency Director (a sales manager cannot mint or oust a director).
 * - The last active Agency Director can never be removed, demoted or
 *   suspended — including by themselves (LAST_ADMIN).
 * - Nobody changes their own role or suspends themselves through the
 *   role/status endpoints (pre-existing behaviour); self-removal via
 *   DELETE is allowed only when another director remains.
 * - Seat cap: active members + unexpired pending invites consume plan
 *   seats. Inviting (or resending an expired invite, or reactivating
 *   a removed member by re-invite) checks planGate's seat helper;
 *   over-cap invites are blocked (402 PLAN_SEAT_LIMIT) and audited.
 *   Grandfathered legacy orgs are unlimited and never blocked.
 * - Cross-org targets answer 404, never revealing another org's rows.
 *
 * Invites reuse the existing claim flow: users row status='invited',
 * SHA-256 invite token hash at rest, 72h expiry, verified-email claim.
 * Revoking deletes the never-claimed invite row (audited), so the
 * email can be invited again; removing a claimed member
 * soft-deactivates (status='suspended' + deactivated_at).
 */
import crypto from 'node:crypto';
import {
  createDbInviteUser,
  deleteDbInvitedUser,
  findDbUserByEmail,
  getDbTeamUser,
  listDbTeamUsers,
  updateDbTeamUser,
  type TeamUserRecord,
} from '../db/repository.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { canonicalizeRole, permissionMatrixView, permissionsForRole } from '../utils/permissions.js';
import { hashInviteToken } from '../utils/inviteToken.js';
import { recordAudit, type AuditEntry } from './auditLog.js';
import { checkSeatAvailability, getEffectivePlan } from './planGate.js';

export const INVITE_TTL_MS = 72 * 60 * 60 * 1000;

export class TeamError extends Error {
  code: string;
  httpStatus: number;
  details?: Record<string, unknown>;
  constructor(code: string, httpStatus: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface TeamActor {
  userId: number;
  email: string;
  /** Canonical role of the caller. */
  role: string;
}

export interface TeamAuditCtx {
  ip?: string | null;
  userAgent?: string | null;
}

function audit(
  organizationId: number,
  actor: TeamActor,
  ctx: TeamAuditCtx,
  entry: Omit<AuditEntry, 'organizationId' | 'userId' | 'actorEmail' | 'actorRole' | 'ip' | 'userAgent'>
) {
  return recordAudit(getAuditStore(), {
    organizationId,
    userId: actor.userId,
    actorEmail: actor.email,
    actorRole: actor.role,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    ...entry,
  });
}

const isDirector = (role: string) => canonicalizeRole(role) === 'AGENCY_DIRECTOR';
const isActive = (u: TeamUserRecord) => u.status.trim().toLowerCase() === 'active';
const isInvited = (u: TeamUserRecord) => u.status.trim().toLowerCase() === 'invited';
const inviteExpired = (u: TeamUserRecord, now = new Date()) =>
  isInvited(u) && u.inviteExpiresAt != null && u.inviteExpiresAt.getTime() < now.getTime();

/** Seats in use: active members + pending (unexpired) invites. */
export function countSeatsUsed(users: TeamUserRecord[], now = new Date()): number {
  return users.filter((u) => isActive(u) || (isInvited(u) && !inviteExpired(u, now))).length;
}

function activeDirectors(users: TeamUserRecord[]): TeamUserRecord[] {
  return users.filter((u) => isActive(u) && isDirector(u.role));
}

export function publicTeamUser(u: TeamUserRecord, now = new Date()) {
  return {
    id: u.id,
    displayName: u.displayName,
    firstName: u.firstName,
    lastName: u.lastName,
    email: u.email,
    role: canonicalizeRole(u.role) || u.role,
    status: u.status,
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    createdAt: u.createdAt?.toISOString() ?? null,
    inviteExpiresAt: u.inviteExpiresAt?.toISOString() ?? null,
    inviteExpired: inviteExpired(u, now),
    deactivatedAt: u.deactivatedAt?.toISOString() ?? null,
    permissions: permissionsForRole(u.role),
  };
}

export async function getTeam(organizationId: number, actor: TeamActor) {
  const [users, effective] = await Promise.all([
    listDbTeamUsers(organizationId),
    getEffectivePlan(organizationId),
  ]);
  const now = new Date();
  const members = users.filter((u) => !isInvited(u));
  const invites = users.filter((u) => isInvited(u));
  const used = countSeatsUsed(users, now);
  const limit = effective.source === 'grandfathered_legacy' ? null : effective.plan?.seats ?? null;
  return {
    members: members.map((u) => publicTeamUser(u, now)),
    invites: invites.map((u) => publicTeamUser(u, now)),
    seats: {
      used,
      limit,
      unlimited: limit == null,
      remaining: limit == null ? null : Math.max(0, limit - used),
      planId: effective.planId,
      planName: effective.plan?.name ?? null,
      subscriptionStatus: effective.status,
      grandfathered: effective.source === 'grandfathered_legacy',
    },
    currentUser: {
      id: actor.userId,
      email: actor.email,
      role: canonicalizeRole(actor.role) || actor.role,
      permissions: permissionsForRole(actor.role),
    },
    permissionMatrix: permissionMatrixView(),
  };
}

/**
 * Seat gate for consuming one more seat. Throws TeamError(402) and
 * audits the denial when the plan does not allow it. Legacy orgs
 * always pass (planGate grandfathering).
 */
async function assertSeatAvailable(params: {
  organizationId: number;
  actor: TeamActor;
  ctx: TeamAuditCtx;
  users: TeamUserRecord[];
  action: string;
  resourceId: string;
}) {
  const used = countSeatsUsed(params.users);
  const { effective, decision } = await checkSeatAvailability(params.organizationId, used, 1);
  if (decision.allowed) return;
  await audit(params.organizationId, params.actor, params.ctx, {
    action: params.action,
    resourceType: 'user',
    resourceId: params.resourceId,
    outcome: 'denied',
    reason: decision.code,
    newData: {
      seatsUsed: used,
      seatLimit: effective.plan?.seats ?? null,
      planId: effective.planId,
      subscriptionStatus: effective.status,
    },
  });
  throw new TeamError(decision.code, 402, decision.reason, {
    seats: {
      used,
      limit: effective.plan?.seats ?? null,
      planId: effective.planId,
      subscriptionStatus: effective.status,
    },
    upgradeRequired: true,
  });
}

function assertCanManageDirectorTarget(params: {
  organizationId: number;
  actor: TeamActor;
  ctx: TeamAuditCtx;
  targetRole: string;
  action: string;
  resourceId: string;
}): Promise<void> | void {
  if (isDirector(params.targetRole) && !isDirector(params.actor.role)) {
    return audit(params.organizationId, params.actor, params.ctx, {
      action: params.action,
      resourceType: 'user',
      resourceId: params.resourceId,
      outcome: 'denied',
      reason: 'DIRECTOR_PROTECTED',
    }).then(() => {
      throw new TeamError(
        'DIRECTOR_PROTECTED',
        403,
        'Forbidden: Only an Agency Director can invite, change or remove an Agency Director'
      );
    });
  }
}

async function assertNotLastAdmin(params: {
  organizationId: number;
  actor: TeamActor;
  ctx: TeamAuditCtx;
  users: TeamUserRecord[];
  target: TeamUserRecord;
  action: string;
}) {
  if (!isActive(params.target) || !isDirector(params.target.role)) return;
  if (activeDirectors(params.users).length > 1) return;
  await audit(params.organizationId, params.actor, params.ctx, {
    action: params.action,
    resourceType: 'user',
    resourceId: String(params.target.id),
    outcome: 'denied',
    reason: 'LAST_ADMIN',
  });
  throw new TeamError(
    'LAST_ADMIN',
    409,
    'Cannot remove, demote or suspend the last Agency Director of this organisation'
  );
}

async function requireTeamUser(organizationId: number, userId: number): Promise<TeamUserRecord> {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new TeamError('BAD_ID', 400, 'A numeric user id is required');
  }
  const user = await getDbTeamUser(organizationId, userId);
  // Cross-org ids are indistinguishable from missing ids.
  if (!user) throw new TeamError('USER_NOT_FOUND', 404, 'User not found');
  return user;
}

export async function inviteMember(params: {
  organizationId: number;
  actor: TeamActor;
  ctx: TeamAuditCtx;
  input: { email?: unknown; firstName?: unknown; lastName?: unknown; role?: unknown };
}) {
  const { organizationId, actor, ctx } = params;
  const email = String(params.input.email || '').trim().toLowerCase();
  const firstName = String(params.input.firstName || '').trim();
  const lastName = String(params.input.lastName || '').trim();
  const role = canonicalizeRole(String(params.input.role || ''));
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new TeamError('INVITE_BAD_EMAIL', 400, 'A valid email address is required');
  }
  if (!role) {
    throw new TeamError('INVITE_BAD_ROLE', 400, 'Invalid role provided');
  }
  await assertCanManageDirectorTarget({
    organizationId, actor, ctx, targetRole: role, action: 'team.invite', resourceId: email,
  });

  const users = await listDbTeamUsers(organizationId);
  const existing = await findDbUserByEmail(email);
  const existingInOrg = existing
    ? users.find((u) => u.id === Number(existing.id)) || null
    : null;

  if (existing && !existingInOrg) {
    // Email belongs to another organisation (or a legacy row outside
    // this org): never reveal which.
    throw new TeamError('EMAIL_EXISTS', 409, 'Email already exists in the system');
  }
  if (existingInOrg && isActive(existingInOrg)) {
    throw new TeamError('EMAIL_EXISTS', 409, 'That email is already an active member of this organisation');
  }
  if (existingInOrg && isInvited(existingInOrg) && !inviteExpired(existingInOrg)) {
    throw new TeamError(
      'INVITE_PENDING',
      409,
      'An invite for that email is already pending; resend it instead',
      { userId: existingInOrg.id }
    );
  }

  // New invite, expired-invite renewal and removed-member re-invite
  // each consume one seat.
  await assertSeatAvailable({
    organizationId, actor, ctx, users, action: 'team.invite', resourceId: email,
  });

  const inviteToken = crypto.randomUUID();
  const inviteExpiresAt = new Date(Date.now() + INVITE_TTL_MS);
  const displayName =
    `${firstName} ${lastName}`.trim() ||
    existingInOrg?.displayName ||
    email.split('@')[0];

  let user: TeamUserRecord;
  let reactivated = false;
  if (existingInOrg) {
    // Expired invite or previously removed/suspended member: reset to
    // a fresh invite. The uid is parked back on an invite placeholder
    // so the old login cannot resolve until the invite is claimed
    // again with a verified matching email.
    reactivated = true;
    const updated = await updateDbTeamUser(organizationId, existingInOrg.id, {
      uid: `invite_${crypto.randomUUID()}`,
      firstName: firstName || existingInOrg.firstName,
      lastName: lastName || existingInOrg.lastName,
      displayName,
      role,
      status: 'invited',
      inviteToken: hashInviteToken(inviteToken),
      inviteExpiresAt,
      deactivatedAt: null,
    });
    if (!updated) throw new TeamError('USER_NOT_FOUND', 404, 'User not found');
    user = updated;
  } else {
    const created = await createDbInviteUser({
      uid: `invite_${crypto.randomUUID()}`,
      email,
      firstName: firstName || displayName,
      lastName: lastName || null,
      displayName,
      role,
      inviteTokenHash: hashInviteToken(inviteToken),
      inviteExpiresAt,
      organizationId,
    });
    user = {
      id: Number(created.id),
      uid: String(created.uid),
      organizationId,
      firstName: created.firstName ?? null,
      lastName: created.lastName ?? null,
      displayName: created.displayName,
      email: created.email,
      role: created.role,
      status: created.status,
      lastLoginAt: null,
      createdAt: created.createdAt ? new Date(created.createdAt) : new Date(),
      inviteExpiresAt,
      deactivatedAt: null,
    };
  }

  await audit(organizationId, actor, ctx, {
    action: 'team.invite',
    resourceType: 'user',
    resourceId: String(user.id),
    newData: { email: user.email, role, reactivated },
  });
  return {
    user: publicTeamUser(user),
    inviteLink: `/accept-invite?token=${inviteToken}`,
    inviteExpiresAt: inviteExpiresAt.toISOString(),
    reactivated,
  };
}

export async function resendInvite(params: {
  organizationId: number;
  actor: TeamActor;
  ctx: TeamAuditCtx;
  userId: number;
}) {
  const { organizationId, actor, ctx } = params;
  const target = await requireTeamUser(organizationId, params.userId);
  if (!isInvited(target)) {
    throw new TeamError('NOT_AN_INVITE', 409, 'Only a pending invite can be resent');
  }
  await assertCanManageDirectorTarget({
    organizationId, actor, ctx, targetRole: target.role,
    action: 'team.invite_resent', resourceId: String(target.id),
  });
  if (inviteExpired(target)) {
    // An expired invite no longer holds a seat; resending takes one.
    const users = await listDbTeamUsers(organizationId);
    await assertSeatAvailable({
      organizationId, actor, ctx, users,
      action: 'team.invite_resent', resourceId: String(target.id),
    });
  }
  const inviteToken = crypto.randomUUID();
  const inviteExpiresAt = new Date(Date.now() + INVITE_TTL_MS);
  const updated = await updateDbTeamUser(organizationId, target.id, {
    inviteToken: hashInviteToken(inviteToken),
    inviteExpiresAt,
  });
  if (!updated) throw new TeamError('USER_NOT_FOUND', 404, 'User not found');
  await audit(organizationId, actor, ctx, {
    action: 'team.invite_resent',
    resourceType: 'user',
    resourceId: String(target.id),
    newData: { email: target.email, role: canonicalizeRole(target.role) || target.role },
  });
  return {
    user: publicTeamUser(updated),
    inviteLink: `/accept-invite?token=${inviteToken}`,
    inviteExpiresAt: inviteExpiresAt.toISOString(),
  };
}

export async function revokeInvite(params: {
  organizationId: number;
  actor: TeamActor;
  ctx: TeamAuditCtx;
  userId: number;
}) {
  const { organizationId, actor, ctx } = params;
  const target = await requireTeamUser(organizationId, params.userId);
  if (!isInvited(target)) {
    throw new TeamError('NOT_AN_INVITE', 409, 'Only a pending invite can be revoked; remove the member instead');
  }
  await assertCanManageDirectorTarget({
    organizationId, actor, ctx, targetRole: target.role,
    action: 'team.invite_revoked', resourceId: String(target.id),
  });
  const deleted = await deleteDbInvitedUser(organizationId, target.id);
  if (!deleted) throw new TeamError('USER_NOT_FOUND', 404, 'User not found');
  await audit(organizationId, actor, ctx, {
    action: 'team.invite_revoked',
    resourceType: 'user',
    resourceId: String(target.id),
    previousData: { email: target.email, role: canonicalizeRole(target.role) || target.role },
  });
  return { revokedUserId: target.id, email: target.email };
}

export async function changeMemberRole(params: {
  organizationId: number;
  actor: TeamActor;
  ctx: TeamAuditCtx;
  userId: number;
  role: unknown;
}) {
  const { organizationId, actor, ctx } = params;
  const role = canonicalizeRole(String(params.role || ''));
  if (!role) throw new TeamError('ROLE_BAD', 400, 'Invalid role provided');
  if (params.userId === actor.userId) {
    throw new TeamError('ROLE_SELF', 400, 'Cannot update your own role');
  }
  const target = await requireTeamUser(organizationId, params.userId);
  // Granting director, or changing a director's role, is director-only.
  await assertCanManageDirectorTarget({
    organizationId, actor, ctx, targetRole: role,
    action: 'team.role_change', resourceId: String(target.id),
  });
  await assertCanManageDirectorTarget({
    organizationId, actor, ctx, targetRole: target.role,
    action: 'team.role_change', resourceId: String(target.id),
  });
  if (isDirector(target.role) && !isDirector(role)) {
    const users = await listDbTeamUsers(organizationId);
    await assertNotLastAdmin({
      organizationId, actor, ctx, users, target, action: 'team.role_change',
    });
  }
  const previousRole = canonicalizeRole(target.role) || target.role;
  const updated = await updateDbTeamUser(organizationId, target.id, { role });
  if (!updated) throw new TeamError('USER_NOT_FOUND', 404, 'User not found');
  await audit(organizationId, actor, ctx, {
    action: 'team.role_change',
    resourceType: 'user',
    resourceId: String(target.id),
    previousData: { role: previousRole },
    newData: { role, email: target.email },
  });
  return { user: publicTeamUser(updated) };
}

export async function setMemberStatus(params: {
  organizationId: number;
  actor: TeamActor;
  ctx: TeamAuditCtx;
  userId: number;
  status: unknown;
}) {
  const { organizationId, actor, ctx } = params;
  const status = String(params.status || '').trim().toLowerCase();
  if (!['active', 'suspended'].includes(status)) {
    throw new TeamError('STATUS_BAD', 400, 'Status must be "active" or "suspended"');
  }
  if (params.userId === actor.userId) {
    throw new TeamError('STATUS_SELF', 400, 'Cannot suspend yourself');
  }
  const target = await requireTeamUser(organizationId, params.userId);
  if (isInvited(target)) {
    throw new TeamError('NOT_A_MEMBER', 409, 'Pending invites are resent or revoked, not suspended/activated');
  }
  await assertCanManageDirectorTarget({
    organizationId, actor, ctx, targetRole: target.role,
    action: 'team.member_status', resourceId: String(target.id),
  });
  if (status === 'suspended') {
    const users = await listDbTeamUsers(organizationId);
    await assertNotLastAdmin({
      organizationId, actor, ctx, users, target, action: 'team.member_status',
    });
  }
  if (status === 'active' && !isActive(target)) {
    // Reactivation consumes a seat again.
    const users = await listDbTeamUsers(organizationId);
    await assertSeatAvailable({
      organizationId, actor, ctx, users,
      action: 'team.member_status', resourceId: String(target.id),
    });
  }
  const updated = await updateDbTeamUser(organizationId, target.id, {
    status,
    deactivatedAt: status === 'active' ? null : target.deactivatedAt,
  });
  if (!updated) throw new TeamError('USER_NOT_FOUND', 404, 'User not found');
  await audit(organizationId, actor, ctx, {
    action: 'team.member_status',
    resourceType: 'user',
    resourceId: String(target.id),
    previousData: { status: target.status },
    newData: { status, email: target.email },
  });
  return { user: publicTeamUser(updated) };
}

export async function removeMember(params: {
  organizationId: number;
  actor: TeamActor;
  ctx: TeamAuditCtx;
  userId: number;
}) {
  const { organizationId, actor, ctx } = params;
  const target = await requireTeamUser(organizationId, params.userId);
  if (isInvited(target)) {
    // Removing a pending invite is a revoke.
    const revoked = await revokeInvite(params);
    return { ...revoked, removedInvite: true };
  }
  await assertCanManageDirectorTarget({
    organizationId, actor, ctx, targetRole: target.role,
    action: 'team.member_removed', resourceId: String(target.id),
  });
  if (!isActive(target) && target.deactivatedAt) {
    throw new TeamError('MEMBER_ALREADY_REMOVED', 409, 'That member has already been removed');
  }
  const users = await listDbTeamUsers(organizationId);
  // Covers self-removal by the last director too.
  await assertNotLastAdmin({
    organizationId, actor, ctx, users, target, action: 'team.member_removed',
  });
  const updated = await updateDbTeamUser(organizationId, target.id, {
    status: 'suspended',
    inviteToken: null,
    inviteExpiresAt: null,
    deactivatedAt: new Date(),
  });
  if (!updated) throw new TeamError('USER_NOT_FOUND', 404, 'User not found');
  await audit(organizationId, actor, ctx, {
    action: 'team.member_removed',
    resourceType: 'user',
    resourceId: String(target.id),
    previousData: {
      email: target.email,
      role: canonicalizeRole(target.role) || target.role,
      status: target.status,
    },
    newData: { status: 'suspended', selfRemoval: target.id === actor.userId },
  });
  return { user: publicTeamUser(updated), removedInvite: false };
}
