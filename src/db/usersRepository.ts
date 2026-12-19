/**
 * User identity, invites, onboarding identity and team-member records (Sprint 7 batch C, MCA-059): extracted verbatim from
 * repository.ts, which re-exports this module so existing imports
 * are unchanged. Shared in-memory state lives in repositoryState.ts.
 */
import * as schema from './schema.js';
import { db, isDbConfigured } from './index.js';
import { inMemoryContactConsents, inMemoryLeads, inMemoryUsers, repoState } from './repositoryState.js';
import { withOrganizationTransaction } from './rls.js';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';

type AuthUserInput = {
  uid: string;
  email?: string;
  name?: string;
  email_verified?: boolean;
};
type ResolvedDbUser = {
  id: number;
  uid: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  organizationId: number;
};

// RLS bootstrap (staging-verified bug): migration 0008 FORCEs RLS on users,
// so the pre-auth lookup that discovers the caller's organisation must run
// in 'service' context or it returns 0 rows and every login is NO_INVITE.
// Only identity lookup / invite claim use service context; tenant data
// queries keep app-level org filtering (pooled-handle RLS wiring residual).
const USER_AUTH_SELECT =
  'SELECT id, uid, email, display_name AS "displayName", role, status, ' +
  'organization_id AS "organizationId" FROM users';

function shapeResolvedDbUser(row: any): ResolvedDbUser {
  return {
    ...row,
    organizationId: row.organizationId != null ? Number(row.organizationId) : null,
  };
}

/** Raw-client variant so the lookup runs on the transaction that set
 *  app.current_organization_id='service'. Exported for tests. */
export async function resolveDbUserByAuthWithClient(
  client: { query: (text: string, params?: any[]) => Promise<any> },
  authUser: AuthUserInput
): Promise<ResolvedDbUser | null> {
  const byUid = await client.query(`${USER_AUTH_SELECT} WHERE uid = $1 LIMIT 1`, [
    authUser.uid,
  ]);
  let result = byUid.rows;

  if (result.length === 0 && authUser.email && authUser.email_verified !== false) {
    const byEmail = await client.query(`${USER_AUTH_SELECT} WHERE email = $1 LIMIT 1`, [
      authUser.email.toLowerCase(),
    ]);
    if (byEmail.rows.length > 0) {
      const existingUid = String(byEmail.rows[0].uid || '');
      const isUnclaimedInvite =
        !existingUid ||
        existingUid.startsWith('invite_') ||
        existingUid.startsWith('invited_') ||
        existingUid.startsWith('pending_');
      if (isUnclaimedInvite) {
        await client.query(
          'UPDATE users SET uid = $1, updated_at = NOW() WHERE id = $2',
          [authUser.uid, byEmail.rows[0].id]
        );
        result = [{ ...byEmail.rows[0], uid: authUser.uid }];
      }
    }
  }

  if (!result[0]) return null;
  return shapeResolvedDbUser(result[0]);
}

async function resolveDbUserByAuthViaDrizzle(
  authUser: AuthUserInput
): Promise<ResolvedDbUser | null> {
  let result = await db
    .select({
      id: schema.users.id,
      uid: schema.users.uid,
      email: schema.users.email,
      displayName: schema.users.displayName,
      role: schema.users.role,
      status: schema.users.status,
      organizationId: schema.users.organizationId,
    })
    .from(schema.users)
    .where(eq(schema.users.uid, authUser.uid))
    .limit(1);

  if (result.length === 0 && authUser.email && authUser.email_verified !== false) {
    const emailLower = authUser.email.toLowerCase();
    const byEmail = await db
      .select({
        id: schema.users.id,
        uid: schema.users.uid,
        email: schema.users.email,
        displayName: schema.users.displayName,
        role: schema.users.role,
        status: schema.users.status,
        organizationId: schema.users.organizationId,
      })
      .from(schema.users)
      .where(eq(schema.users.email, emailLower))
      .limit(1);

    if (byEmail.length > 0) {
      const existingUid = String(byEmail[0].uid || '');
      const isUnclaimedInvite =
        !existingUid ||
        existingUid.startsWith('invite_') ||
        existingUid.startsWith('invited_') ||
        existingUid.startsWith('pending_');
      if (isUnclaimedInvite) {
        await db
          .update(schema.users)
          .set({ uid: authUser.uid, updatedAt: new Date() })
          .where(eq(schema.users.id, byEmail[0].id));
        result = [{ ...byEmail[0], uid: authUser.uid }];
      }
    }
  }

  if (!result[0]) return null;
  return shapeResolvedDbUser(result[0]);
}

export async function resolveDbUserByAuth(
  authUser: AuthUserInput
): Promise<ResolvedDbUser | null> {
  if (!authUser?.uid) return null;

  if (isDbConfigured && db) {
    return withOrganizationTransaction('service', async (client) =>
      client
        ? resolveDbUserByAuthWithClient(client, authUser)
        : resolveDbUserByAuthViaDrizzle(authUser)
    );
  }

  // In-memory fallback (fail closed: never auto-provision unknown users as privileged roles)
  const memUser = inMemoryUsers.find(
    (u) =>
      u.uid === authUser.uid ||
      (authUser.email &&
        authUser.email_verified !== false &&
        u.email.toLowerCase() === authUser.email.toLowerCase() &&
        (!u.uid || u.uid.startsWith('invite_') || u.uid.startsWith('pending_')))
  );
  if (!memUser) return null;
  return {
    ...memUser,
    organizationId: memUser.organizationId != null ? Number(memUser.organizationId) : null,
  };
}

export function __upsertInMemoryUserForTest(user: {
  id?: number;
  uid: string;
  email: string;
  displayName?: string;
  role: string;
  status?: string;
  organizationId?: number;
}) {
  const existing = inMemoryUsers.find(
    (u) => (Boolean(u.uid && user.uid) && u.uid === user.uid) || u.email.toLowerCase() === user.email.toLowerCase()
  );
  if (existing) {
    existing.role = user.role;
    if (user.displayName) existing.displayName = user.displayName;
    if (user.status) existing.status = user.status;
    if (user.organizationId !== undefined) existing.organizationId = user.organizationId;
    return existing;
  }
  const created = {
    id: user.id ?? inMemoryUsers.length + 1,
    uid: user.uid,
    email: user.email.toLowerCase(),
    displayName: user.displayName || user.email,
    role: user.role,
    status: user.status || 'active',
    organizationId: user.organizationId ?? 1,
  };
  inMemoryUsers.push(created);
  return created;
}

// --- Invite user records (MCA-008) ---
// inviteToken values passed/stored here are SHA-256 hashes, never plaintext
// (legacy plaintext rows are matched by candidate lookup, then rehashed).
export async function findDbUserByEmail(email: string): Promise<any | null> {
  const normalized = email.trim().toLowerCase();
  if (db) {
    const rows = await db.select().from(schema.users).where(eq(schema.users.email, normalized)).limit(1);
    return rows[0] || null;
  }
  return inMemoryUsers.find((u) => u.email.toLowerCase() === normalized) || null;
}

export async function createDbInviteUser(values: {
  uid: string;
  email: string;
  firstName: string;
  lastName: string | null;
  displayName: string;
  role: string;
  inviteTokenHash: string;
  inviteExpiresAt: Date;
  organizationId: number;
}): Promise<any> {
  if (db) {
    const [created] = await db
      .insert(schema.users)
      .values({
        uid: values.uid,
        email: values.email,
        firstName: values.firstName,
        lastName: values.lastName,
        displayName: values.displayName,
        role: values.role,
        status: 'invited',
        inviteToken: values.inviteTokenHash,
        inviteExpiresAt: values.inviteExpiresAt,
        organizationId: values.organizationId,
      })
      .returning();
    return created;
  }
  const created = {
    id: inMemoryUsers.reduce((max, u) => Math.max(max, u.id), 0) + 1,
    uid: values.uid,
    email: values.email,
    firstName: values.firstName,
    lastName: values.lastName,
    displayName: values.displayName,
    role: values.role,
    status: 'invited',
    organizationId: values.organizationId,
    inviteToken: values.inviteTokenHash,
    inviteExpiresAt: values.inviteExpiresAt,
    deactivatedAt: null,
    createdAt: new Date(),
    lastLoginAt: null,
  };
  inMemoryUsers.push(created);
  return created;
}

const USER_FULL_SELECT =
  'SELECT id, uid, organization_id AS "organizationId", first_name AS "firstName", ' +
  'last_name AS "lastName", display_name AS "displayName", email, phone, role, ' +
  'avatar_url AS "avatarUrl", status, last_login_at AS "lastLoginAt", ' +
  'created_at AS "createdAt", updated_at AS "updatedAt", ' +
  'invite_token AS "inviteToken", invite_expires_at AS "inviteExpiresAt" FROM users';

// Invite accept/complete are pre-auth bootstrap routes: the invitee has no
// organisation context yet, so lookup/claim run in 'service' context under
// FORCE RLS (same bootstrap problem as resolveDbUserByAuth). Token hash
// matching + verified-email checks in the route remain the security gate.
export async function findDbInvitedUserByTokenCandidates(candidates: string[]): Promise<any | null> {
  if (db) {
    return withOrganizationTransaction('service', async (client) => {
      if (client) {
        const res = await client.query(
          `${USER_FULL_SELECT} WHERE invite_token = ANY($1) AND status = 'invited' LIMIT 1`,
          [candidates]
        );
        return res.rows[0] || null;
      }
      const rows = await db
        .select()
        .from(schema.users)
        .where(and(inArray(schema.users.inviteToken, candidates), eq(schema.users.status, 'invited')))
        .limit(1);
      return rows[0] || null;
    });
  }
  return (
    inMemoryUsers.find(
      (u) => u.status === 'invited' && u.inviteToken != null && candidates.includes(u.inviteToken)
    ) || null
  );
}

export async function updateDbInviteUser(
  id: number,
  patch: {
    uid?: string;
    status?: string;
    inviteToken?: string | null;
    inviteExpiresAt?: Date | null;
  }
): Promise<any | null> {
  if (db) {
    return withOrganizationTransaction('service', async (client) => {
      if (client) {
        const columnByKey: Record<string, string> = {
          uid: 'uid',
          status: 'status',
          inviteToken: 'invite_token',
          inviteExpiresAt: 'invite_expires_at',
        };
        const sets: string[] = [];
        const params: any[] = [];
        for (const [key, value] of Object.entries(patch)) {
          const column = columnByKey[key];
          if (!column) continue;
          params.push(value);
          sets.push(`${column} = $${params.length}`);
        }
        sets.push('updated_at = NOW()');
        params.push(id);
        const res = await client.query(
          `UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length} ` +
            `RETURNING id, uid, organization_id AS "organizationId", ` +
            `first_name AS "firstName", last_name AS "lastName", ` +
            `display_name AS "displayName", email, phone, role, ` +
            `avatar_url AS "avatarUrl", status, last_login_at AS "lastLoginAt", ` +
            `created_at AS "createdAt", updated_at AS "updatedAt", ` +
            `invite_token AS "inviteToken", invite_expires_at AS "inviteExpiresAt"`,
          params
        );
        return res.rows[0] || null;
      }
      const [updated] = await db
        .update(schema.users)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(schema.users.id, id))
        .returning();
      return updated || null;
    });
  }
  const user = inMemoryUsers.find((u) => u.id === id);
  if (!user) return null;
  Object.assign(user, patch);
  return user;
}

// --- Self-serve onboarding identity + counts (MCA-029) ---
// Signup/status are pre-tenant bootstrap routes (the caller may have no
// organisation yet), so identity lookup runs in 'service' RLS context —
// the same bootstrap exception as resolveDbUserByAuth / invite claim.
// Only the caller's own uid/email rows are read; tenant data queries
// stay organisation-scoped.
export interface OnboardingIdentityUser {
  id: number;
  uid: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  organizationId: number | null;
  inviteExpiresAt: Date | null;
}

function shapeOnboardingIdentityUser(row: any): OnboardingIdentityUser {
  return {
    id: Number(row.id),
    uid: String(row.uid || ''),
    email: String(row.email || ''),
    displayName: String(row.displayName || row.display_name || ''),
    role: String(row.role || ''),
    status: String(row.status || ''),
    organizationId: row.organizationId != null ? Number(row.organizationId) : null,
    inviteExpiresAt: row.inviteExpiresAt ? new Date(row.inviteExpiresAt) : null,
  };
}

const ONBOARDING_USER_SELECT =
  'SELECT id, uid, email, display_name AS "displayName", role, status, ' +
  'organization_id AS "organizationId", invite_expires_at AS "inviteExpiresAt" FROM users';

export async function lookupOnboardingIdentity(params: {
  uid: string;
  email?: string | null;
}): Promise<{ byUid: OnboardingIdentityUser | null; byEmail: OnboardingIdentityUser | null }> {
  const email = params.email?.trim().toLowerCase() || null;
  if (isDbConfigured && db) {
    return withOrganizationTransaction('service', async (client) => {
      if (client) {
        const uidRes = await client.query(`${ONBOARDING_USER_SELECT} WHERE uid = $1 LIMIT 1`, [
          params.uid,
        ]);
        const byUid = uidRes.rows[0] ? shapeOnboardingIdentityUser(uidRes.rows[0]) : null;
        let byEmail: OnboardingIdentityUser | null = null;
        if (email) {
          const emailRes = await client.query(
            `${ONBOARDING_USER_SELECT} WHERE LOWER(email) = $1 LIMIT 1`,
            [email]
          );
          byEmail = emailRes.rows[0] ? shapeOnboardingIdentityUser(emailRes.rows[0]) : null;
        }
        return { byUid, byEmail };
      }
      const uidRows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.uid, params.uid))
        .limit(1);
      const emailRows = email
        ? await db.select().from(schema.users).where(eq(schema.users.email, email)).limit(1)
        : [];
      return {
        byUid: uidRows[0] ? shapeOnboardingIdentityUser(uidRows[0]) : null,
        byEmail: emailRows[0] ? shapeOnboardingIdentityUser(emailRows[0]) : null,
      };
    });
  }
  const byUidRow = inMemoryUsers.find((u) => u.uid === params.uid) || null;
  const byEmailRow = email
    ? inMemoryUsers.find((u) => u.email.toLowerCase() === email) || null
    : null;
  return {
    byUid: byUidRow ? shapeOnboardingIdentityUser(byUidRow) : null,
    byEmail: byEmailRow ? shapeOnboardingIdentityUser(byEmailRow) : null,
  };
}

/** Register a provisioned admin in the in-memory mirror (no-DB mode). */
export function registerInMemoryProvisionedUser(user: {
  uid: string;
  email: string;
  displayName: string;
  firstName?: string | null;
  lastName?: string | null;
  role: string;
  organizationId: number;
}): OnboardingIdentityUser {
  const created = {
    id: inMemoryUsers.reduce((max, u) => Math.max(max, u.id), 0) + 1,
    uid: user.uid,
    email: user.email.toLowerCase(),
    firstName: user.firstName ?? null,
    lastName: user.lastName ?? null,
    displayName: user.displayName,
    role: user.role,
    status: 'active',
    organizationId: user.organizationId,
    inviteToken: null,
    inviteExpiresAt: null,
    deactivatedAt: null,
    createdAt: new Date(),
    lastLoginAt: null,
  };
  inMemoryUsers.push(created);
  return shapeOnboardingIdentityUser(created);
}

/** Org-scoped in-memory user list (team page fallback when no DB). */
export function listInMemoryUsersForOrganization(organizationId: number) {
  return inMemoryUsers
    .filter((u) => Number(u.organizationId ?? 1) === organizationId)
    .map((u) => ({
      id: u.id,
      uid: u.uid,
      displayName: u.displayName,
      email: u.email,
      firstName: u.firstName ?? null,
      lastName: u.lastName ?? null,
      role: u.role,
      status: u.status,
      lastLoginAt: u.lastLoginAt ?? null,
      createdAt: u.createdAt ?? null,
      inviteExpiresAt: u.inviteExpiresAt ?? null,
      deactivatedAt: u.deactivatedAt ?? null,
    }));
}


// --- Team members / invites (MCA-053) ---
// Organisation-scoped team reads/writes. Legacy rows with a NULL
// organization_id belong to org 1 (same COALESCE rule as GET /users).
// users.deactivated_at arrives with the MCA-053 section of migration
// 0011; until it is applied, reads/writes fall back to status-only so
// a legacy org is never locked out of team management.
export interface TeamUserRecord {
  id: number;
  uid: string;
  organizationId: number;
  firstName: string | null;
  lastName: string | null;
  displayName: string;
  email: string;
  role: string;
  status: string;
  lastLoginAt: Date | null;
  createdAt: Date | null;
  inviteExpiresAt: Date | null;
  deactivatedAt: Date | null;
}

function shapeTeamUser(row: any): TeamUserRecord {
  return {
    id: Number(row.id),
    uid: String(row.uid || ''),
    organizationId: Number(row.organizationId ?? 1),
    firstName: row.firstName ?? null,
    lastName: row.lastName ?? null,
    displayName: String(row.displayName || row.email || ''),
    email: String(row.email || ''),
    role: String(row.role || ''),
    status: String(row.status || ''),
    lastLoginAt: row.lastLoginAt ? new Date(row.lastLoginAt) : null,
    createdAt: row.createdAt ? new Date(row.createdAt) : null,
    inviteExpiresAt: row.inviteExpiresAt ? new Date(row.inviteExpiresAt) : null,
    deactivatedAt: row.deactivatedAt ? new Date(row.deactivatedAt) : null,
  };
}

function isMissingDeactivatedAtColumn(err: any): boolean {
  return err?.code === '42703' || /deactivated_at/.test(String(err?.message || ''));
}

const teamUserSelect = (withDeactivatedAt: boolean) => ({
  id: schema.users.id,
  uid: schema.users.uid,
  organizationId: schema.users.organizationId,
  firstName: schema.users.firstName,
  lastName: schema.users.lastName,
  displayName: schema.users.displayName,
  email: schema.users.email,
  role: schema.users.role,
  status: schema.users.status,
  lastLoginAt: schema.users.lastLoginAt,
  createdAt: schema.users.createdAt,
  inviteExpiresAt: schema.users.inviteExpiresAt,
  ...(withDeactivatedAt ? { deactivatedAt: schema.users.deactivatedAt } : {}),
});

export async function listDbTeamUsers(organizationId: number): Promise<TeamUserRecord[]> {
  if (db) {
    const query = (withDeactivatedAt: boolean) =>
      db!
        .select(teamUserSelect(withDeactivatedAt))
        .from(schema.users)
        .where(sql`COALESCE(${schema.users.organizationId}, 1) = ${organizationId}`)
        .orderBy(desc(schema.users.createdAt));
    try {
      return (await query(true)).map(shapeTeamUser);
    } catch (err: any) {
      if (!isMissingDeactivatedAtColumn(err)) throw err;
      return (await query(false)).map(shapeTeamUser);
    }
  }
  return inMemoryUsers
    .filter((u) => Number(u.organizationId ?? 1) === organizationId)
    .map(shapeTeamUser);
}

export async function getDbTeamUser(
  organizationId: number,
  userId: number
): Promise<TeamUserRecord | null> {
  const users = await listDbTeamUsers(organizationId);
  return users.find((u) => u.id === userId) || null;
}

export interface TeamUserPatch {
  uid?: string;
  firstName?: string | null;
  lastName?: string | null;
  displayName?: string;
  role?: string;
  status?: string;
  inviteToken?: string | null;
  inviteExpiresAt?: Date | null;
  deactivatedAt?: Date | null;
}

/** Org-scoped team update; returns null when the row is not in the org. */
export async function updateDbTeamUser(
  organizationId: number,
  userId: number,
  patch: TeamUserPatch
): Promise<TeamUserRecord | null> {
  if (db) {
    const run = async (values: Record<string, unknown>, withDeactivatedAt: boolean) => {
      const rows = await db!
        .update(schema.users)
        .set({ ...values, updatedAt: new Date() } as any)
        .where(
          and(
            eq(schema.users.id, userId),
            sql`COALESCE(${schema.users.organizationId}, 1) = ${organizationId}`
          )
        )
        .returning(teamUserSelect(withDeactivatedAt));
      return rows[0] ? shapeTeamUser(rows[0]) : null;
    };
    try {
      return await run({ ...patch }, true);
    } catch (err: any) {
      if (!isMissingDeactivatedAtColumn(err)) throw err;
      const { deactivatedAt: _dropped, ...rest } = patch;
      return run(rest, false);
    }
  }
  const user = inMemoryUsers.find(
    (u) => u.id === userId && Number(u.organizationId ?? 1) === organizationId
  );
  if (!user) return null;
  Object.assign(user, patch);
  return shapeTeamUser(user);
}

/**
 * Hard-delete a never-claimed invite row (revoke). Claimed members are
 * never deleted this way — removal soft-deactivates them instead.
 */
export async function deleteDbInvitedUser(
  organizationId: number,
  userId: number
): Promise<boolean> {
  if (db) {
    const rows = await db
      .delete(schema.users)
      .where(
        and(
          eq(schema.users.id, userId),
          eq(schema.users.status, 'invited'),
          sql`COALESCE(${schema.users.organizationId}, 1) = ${organizationId}`
        )
      )
      .returning({ id: schema.users.id });
    return rows.length > 0;
  }
  const idx = inMemoryUsers.findIndex(
    (u) =>
      u.id === userId &&
      u.status === 'invited' &&
      Number(u.organizationId ?? 1) === organizationId
  );
  if (idx < 0) return false;
  inMemoryUsers.splice(idx, 1);
  return true;
}

export function removeInMemoryProvisionedUser(id: number): void {
  repoState.inMemoryUsers = inMemoryUsers.filter((u) => u.id !== id);
}

/** Highest organisation id referenced by in-memory users (org 1 = legacy). */
export function maxInMemoryOrganizationId(): number {
  return inMemoryUsers.reduce(
    (max, u) => Math.max(max, Number(u.organizationId ?? 0) || 0),
    1
  );
}

/**
 * Org-scoped counts for onboarding checklist auto-detection. A null
 * count means "could not be read" (e.g. table not migrated yet) — the
 * step is then honestly not auto-completed rather than shown as zero.
 */
export async function getOnboardingAutoDetectCounts(organizationId: number): Promise<{
  teamMembers: number | null;
  leads: number | null;
  consents: number | null;
}> {
  if (isDbConfigured && db) {
    const countOrNull = async (query: () => Promise<any>): Promise<number | null> => {
      try {
        const res: any = await query();
        const row = (res.rows || res)[0];
        return row ? Number(row.n ?? row.count ?? 0) : 0;
      } catch (err: any) {
        console.warn('[onboarding] auto-detect count failed:', err?.message);
        return null;
      }
    };
    const [teamMembers, leads, consents] = await Promise.all([
      countOrNull(() =>
        db.execute(sql`SELECT count(*)::int AS n FROM users WHERE organization_id = ${organizationId}`)
      ),
      countOrNull(() =>
        db.execute(
          sql`SELECT count(*)::int AS n FROM leads WHERE organization_id = ${organizationId} AND deleted_at IS NULL`
        )
      ),
      countOrNull(() =>
        db.execute(
          sql`SELECT count(*)::int AS n FROM contact_consents WHERE organization_id = ${organizationId}`
        )
      ),
    ]);
    return { teamMembers, leads, consents };
  }
  return {
    teamMembers: inMemoryUsers.filter((u) => Number(u.organizationId ?? 0) === organizationId)
      .length,
    leads: inMemoryLeads.filter(
      (l) => !l.deletedAt && Number(l.organizationId ?? 1) === organizationId
    ).length,
    consents: inMemoryContactConsents.filter(
      (c) => Number(c.organizationId ?? 0) === organizationId
    ).length,
  };
}

