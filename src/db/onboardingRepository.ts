/**
 * Self-serve onboarding repositories (Sprint 3, MCA-029): atomic org
 * provisioning + onboarding_state checklist persistence.
 *
 * Provisioning is one service-context transaction in Postgres:
 * organisation + admin user + local trial subscription +
 * onboarding_state + agency_settings commit or roll back together, so
 * a half-created org can never fall back to the grandfathered legacy
 * plan (no subscription row = legacy unlimited). If migration 0011 has
 * not been applied, the inserts fail, everything rolls back, and the
 * caller gets a coded 503 — signup is fail-closed pre-migration.
 *
 * Roles/permissions: authorisation in this app is the canonical role
 * string on users.role (normalizeAppRole); the global roles table is
 * reference data. Provisioning seeds the canonical role names there
 * (ON CONFLICT DO NOTHING) and stamps the founder AGENCY_DIRECTOR.
 * Sender registry and consent registry start empty for the new org —
 * nothing is seeded, so unverified senders cannot send and the consent
 * gate fails closed until real records exist.
 *
 * In-memory mirrors keep tests/dev (no DB) on identical semantics.
 */
import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import { withOrganizationTransaction } from './rls.js';
import {
  lookupOnboardingIdentity,
  maxInMemoryOrganizationId,
  registerInMemoryProvisionedUser,
  removeInMemoryProvisionedUser,
  seedInMemoryAgencySettings,
  removeInMemoryAgencySettings,
  type OnboardingIdentityUser,
} from './repository.js';
import {
  getSubscriptionByOrg,
  syncOrganizationPlanFields,
  upsertSubscription,
  type OrgSubscription,
} from './billingRepository.js';
import { ROLE_DISPLAY_TITLES, type AppRole } from '../constants.js';

export const FOUNDER_ROLE: AppRole = 'AGENCY_DIRECTOR';

export interface OnboardingStepRecord {
  completedAt: string;
  completedByUserId: number | null;
  source: 'manual' | 'provisioning';
}

export interface OnboardingState {
  id: number | null;
  organizationId: number;
  createdByUserId: number | null;
  steps: Record<string, OnboardingStepRecord>;
  sampleMode: boolean;
  /** 'none' — sample mode is flag/labelling only, no rows are seeded. */
  sampleDataStatus: string;
  dismissedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  /** False for the synthetic state of an org with no row yet. */
  persisted: boolean;
  /** False when the DB table is missing (migration 0011 not applied). */
  storeAvailable: boolean;
}

export interface ProvisionedWorkspace {
  organization: { id: number; name: string; slug: string };
  user: OnboardingIdentityUser;
  subscription: OrgSubscription;
  onboarding: OnboardingState;
  /** True when an earlier signup by this uid was returned as-is. */
  alreadyProvisioned: boolean;
}

export class OnboardingError extends Error {
  code: string;
  httpStatus: number;
  constructor(code: string, httpStatus: number, message: string) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function toDate(value: any): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function slugifyWorkspaceName(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return base || 'workspace';
}

function workspaceSlug(name: string): string {
  return `${slugifyWorkspaceName(name)}-${crypto.randomBytes(4).toString('hex')}`;
}

function mapOnboardingState(r: any): OnboardingState {
  return {
    id: r.id != null ? Number(r.id) : null,
    organizationId: Number(r.organization_id),
    createdByUserId: r.created_by_user_id != null ? Number(r.created_by_user_id) : null,
    steps: r.steps && typeof r.steps === 'object' ? r.steps : {},
    sampleMode: Boolean(r.sample_mode),
    sampleDataStatus: r.sample_data_status || 'none',
    dismissedAt: toDate(r.dismissed_at),
    completedAt: toDate(r.completed_at),
    createdAt: toDate(r.created_at),
    updatedAt: toDate(r.updated_at),
    persisted: true,
    storeAvailable: true,
  };
}

export function syntheticOnboardingState(
  organizationId: number,
  storeAvailable = true
): OnboardingState {
  return {
    id: null,
    organizationId,
    createdByUserId: null,
    steps: {},
    sampleMode: false,
    sampleDataStatus: 'none',
    dismissedAt: null,
    completedAt: null,
    createdAt: null,
    updatedAt: null,
    persisted: false,
    storeAvailable,
  };
}

// ---------- In-memory mirrors ----------

const memoryOnboarding = new Map<number, OnboardingState>();
const memoryOrganizations = new Map<
  number,
  { id: number; name: string; slug: string; email: string }
>();
let memoryOnboardingSeq = 1;

export function __resetMemoryOnboardingForTest() {
  memoryOnboarding.clear();
  memoryOrganizations.clear();
  memoryOnboardingSeq = 1;
}

export function __getMemoryOrganizationForTest(organizationId: number) {
  return memoryOrganizations.get(organizationId) || null;
}

// ---------- Onboarding state ----------

function isMissingTableError(err: any): boolean {
  // 42P01 undefined_table, 42703 undefined_column (pre-0011 schema).
  // Drizzle wraps pg errors inside err.cause.
  const code = err?.code ?? err?.cause?.code;
  return code === '42P01' || code === '42703';
}

export async function getOnboardingState(
  organizationId: number
): Promise<OnboardingState> {
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        SELECT * FROM onboarding_state WHERE organization_id = ${organizationId} LIMIT 1`);
      const row = (res.rows || res)[0];
      return row ? mapOnboardingState(row) : syntheticOnboardingState(organizationId);
    } catch (err: any) {
      if (isMissingTableError(err)) {
        return syntheticOnboardingState(organizationId, false);
      }
      throw err;
    }
  }
  const found = memoryOnboarding.get(organizationId);
  return found
    ? { ...found, steps: { ...found.steps } }
    : syntheticOnboardingState(organizationId);
}

export async function upsertOnboardingState(params: {
  organizationId: number;
  createdByUserId?: number | null;
  steps: Record<string, OnboardingStepRecord>;
  sampleMode: boolean;
  dismissedAt?: Date | null;
  completedAt?: Date | null;
}): Promise<OnboardingState> {
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        INSERT INTO onboarding_state
          (organization_id, created_by_user_id, steps, sample_mode,
           sample_data_status, dismissed_at, completed_at)
        VALUES (${params.organizationId}, ${params.createdByUserId ?? null},
                ${JSON.stringify(params.steps)}::jsonb, ${params.sampleMode},
                'none', ${params.dismissedAt ?? null}, ${params.completedAt ?? null})
        ON CONFLICT (organization_id) DO UPDATE SET
          steps = EXCLUDED.steps,
          sample_mode = EXCLUDED.sample_mode,
          dismissed_at = EXCLUDED.dismissed_at,
          completed_at = EXCLUDED.completed_at,
          updated_at = now()
        RETURNING *`);
      return mapOnboardingState((res.rows || res)[0]);
    } catch (err: any) {
      if (isMissingTableError(err)) {
        throw new OnboardingError(
          'ONBOARDING_STORE_UNAVAILABLE',
          503,
          'Onboarding storage is not available yet (database migration 0011 not applied)'
        );
      }
      throw err;
    }
  }
  const existing = memoryOnboarding.get(params.organizationId);
  const record: OnboardingState = {
    id: existing?.id ?? memoryOnboardingSeq++,
    organizationId: params.organizationId,
    createdByUserId: existing?.createdByUserId ?? params.createdByUserId ?? null,
    steps: { ...params.steps },
    sampleMode: params.sampleMode,
    sampleDataStatus: 'none',
    dismissedAt: params.dismissedAt ?? null,
    completedAt: params.completedAt ?? null,
    createdAt: existing?.createdAt ?? new Date(),
    updatedAt: new Date(),
    persisted: true,
    storeAvailable: true,
  };
  memoryOnboarding.set(params.organizationId, record);
  return { ...record, steps: { ...record.steps } };
}

// ---------- Provisioning ----------

export interface ProvisionWorkspaceParams {
  uid: string;
  email: string;
  displayName: string;
  workspaceName: string;
  sampleMode: boolean;
  trialPlanId: string;
  trialDays: number;
  now?: Date;
}

/**
 * Classify an existing identity row that blocks self-serve signup.
 * Returns null when the row is the founder of its own provisioned
 * workspace (idempotent repeat signup).
 */
async function classifyExistingUser(
  user: OnboardingIdentityUser,
  opts: { sameUid: boolean }
): Promise<'already_provisioned' | OnboardingError> {
  const status = user.status.trim().toLowerCase();
  if (status === 'invited' || user.uid.startsWith('invite_') || user.uid.startsWith('pending_')) {
    return new OnboardingError(
      'INVITE_PENDING_CLAIM_REQUIRED',
      409,
      'This email already has a pending invitation. Claim it from your invite link instead of creating a new workspace.'
    );
  }
  if (status !== 'active') {
    return new OnboardingError(
      'ACCOUNT_EXISTS_INACTIVE',
      409,
      'An account already exists for this email but is not active. Contact your workspace administrator.'
    );
  }
  if (user.organizationId == null) {
    return new OnboardingError(
      'ACCOUNT_EXISTS_NO_ORGANIZATION',
      409,
      'An account already exists for this email without a workspace assignment. Contact support to resolve it before creating a workspace.'
    );
  }
  if (opts.sameUid) {
    const state = await getOnboardingState(user.organizationId);
    if (state.persisted && state.createdByUserId === user.id) {
      return 'already_provisioned';
    }
  }
  return new OnboardingError(
    'ALREADY_MEMBER',
    409,
    'This account already belongs to a workspace. Sign in to that workspace instead of creating a new one.'
  );
}

async function existingWorkspaceResult(
  user: OnboardingIdentityUser
): Promise<ProvisionedWorkspace> {
  const organizationId = user.organizationId!;
  const onboarding = await getOnboardingState(organizationId);
  const subscription = await getSubscriptionByOrg(organizationId);
  if (!subscription) {
    // Founder row exists but no subscription: provisioning cannot have
    // committed this state (atomic), so refuse rather than guess.
    throw new OnboardingError(
      'WORKSPACE_INCOMPLETE',
      409,
      'Your workspace exists but its trial subscription is missing. Contact support.'
    );
  }
  let orgName = 'Workspace';
  let orgSlug = '';
  if (isDbConfigured && db) {
    const res: any = await withOrganizationTransaction('service', async (client) => {
      if (client) {
        return client.query('SELECT id, name, slug FROM organizations WHERE id = $1 LIMIT 1', [
          organizationId,
        ]);
      }
      return db.execute(sql`SELECT id, name, slug FROM organizations WHERE id = ${organizationId} LIMIT 1`);
    });
    const row = (res.rows || res)[0];
    if (row) {
      orgName = row.name;
      orgSlug = row.slug;
    }
  } else {
    const org = memoryOrganizations.get(organizationId);
    if (org) {
      orgName = org.name;
      orgSlug = org.slug;
    }
  }
  return {
    organization: { id: organizationId, name: orgName, slug: orgSlug },
    user,
    subscription,
    onboarding,
    alreadyProvisioned: true,
  };
}

// Serialize in-process signups so the in-memory mirror is atomic and
// repeat/concurrent calls collapse onto the idempotency checks. In
// Postgres the advisory locks + unique constraints do the same job
// across processes.
let signupQueue: Promise<unknown> = Promise.resolve();
function withSignupLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = signupQueue.then(fn, fn);
  signupQueue = run.catch(() => {});
  return run;
}

export async function provisionWorkspace(
  params: ProvisionWorkspaceParams
): Promise<ProvisionedWorkspace> {
  return withSignupLock(async () => {
    const now = params.now ?? new Date();
    const email = params.email.trim().toLowerCase();
    const trialDays = params.trialDays > 0 ? params.trialDays : 14;
    const trialEnd = new Date(now.getTime() + trialDays * 24 * 3600 * 1000);

    const identity = await lookupOnboardingIdentity({ uid: params.uid, email });
    if (identity.byUid) {
      const verdict = await classifyExistingUser(identity.byUid, { sameUid: true });
      if (verdict === 'already_provisioned') return existingWorkspaceResult(identity.byUid);
      throw verdict;
    }
    if (identity.byEmail) {
      const verdict = await classifyExistingUser(identity.byEmail, { sameUid: false });
      // byEmail with a different uid can never be an idempotent repeat.
      throw verdict === 'already_provisioned'
        ? new OnboardingError(
            'ALREADY_MEMBER',
            409,
            'This email already belongs to a workspace. Sign in with that account instead.'
          )
        : verdict;
    }

    const slug = workspaceSlug(params.workspaceName);
    const nameParts = params.displayName.trim().split(/\s+/).filter(Boolean);
    const firstName = nameParts[0] || null;
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : null;

    if (isDbConfigured && db) {
      try {
        return await withOrganizationTransaction('service', async (client) => {
          if (!client) {
            throw new OnboardingError(
              'SIGNUP_UNAVAILABLE',
              503,
              'Workspace signup is not available in this environment'
            );
          }
          // Serialize concurrent signups for the same uid/email; the
          // unique constraints on users.uid/email are the hard guard.
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `onboarding-signup:${params.uid}`,
          ]);
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `onboarding-signup-email:${email}`,
          ]);
          // Re-check inside the lock: a concurrent signup may have won.
          const raced = await client.query(
            'SELECT id, uid, email, display_name AS "displayName", role, status, ' +
              'organization_id AS "organizationId", invite_expires_at AS "inviteExpiresAt" ' +
              'FROM users WHERE uid = $1 OR LOWER(email) = $2 LIMIT 1',
            [params.uid, email]
          );
          if (raced.rows[0]) {
            const racedUser: OnboardingIdentityUser = {
              id: Number(raced.rows[0].id),
              uid: String(raced.rows[0].uid || ''),
              email: String(raced.rows[0].email || ''),
              displayName: String(raced.rows[0].displayName || ''),
              role: String(raced.rows[0].role || ''),
              status: String(raced.rows[0].status || ''),
              organizationId:
                raced.rows[0].organizationId != null
                  ? Number(raced.rows[0].organizationId)
                  : null,
              inviteExpiresAt: raced.rows[0].inviteExpiresAt
                ? new Date(raced.rows[0].inviteExpiresAt)
                : null,
            };
            const verdict = await classifyExistingUser(racedUser, {
              sameUid: racedUser.uid === params.uid,
            });
            if (verdict === 'already_provisioned') {
              // Returning inside the transaction: reads below join it.
              return existingWorkspaceResult(racedUser);
            }
            throw verdict;
          }

          // Explicit NULL website/phone: schema defaults carry the
          // legacy tenant's contact details and must not be inherited.
          const orgRes = await client.query(
            `INSERT INTO organizations
               (name, slug, organization_type, logo_url, website, email, phone,
                status, plan_id, subscription_status, trial_ends_at)
             VALUES ($1, $2, 'AGENCY', NULL, NULL, $3, NULL,
                     'ACTIVE', $4, 'trialing', $5)
             RETURNING id, name, slug`,
            [params.workspaceName, slug, email, params.trialPlanId, trialEnd]
          );
          const org = orgRes.rows[0];
          const organizationId = Number(org.id);

          const userRes = await client.query(
            `INSERT INTO users
               (uid, organization_id, first_name, last_name, display_name,
                email, role, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'active')
             RETURNING id, uid, email, display_name AS "displayName", role,
                       status, organization_id AS "organizationId"`,
            [
              params.uid,
              organizationId,
              firstName,
              lastName,
              params.displayName,
              email,
              FOUNDER_ROLE,
            ]
          );
          const userRow = userRes.rows[0];
          const user: OnboardingIdentityUser = {
            id: Number(userRow.id),
            uid: userRow.uid,
            email: userRow.email,
            displayName: userRow.displayName,
            role: userRow.role,
            status: userRow.status,
            organizationId,
            inviteExpiresAt: null,
          };

          // Canonical role reference rows (global table, idempotent).
          for (const [role, title] of Object.entries(ROLE_DISPLAY_TITLES)) {
            await client.query(
              `INSERT INTO roles (name, description, scope)
               VALUES ($1, $2, 'AGENCY') ON CONFLICT (name) DO NOTHING`,
              [role, title]
            );
          }

          const subRes = await client.query(
            `INSERT INTO subscriptions
               (organization_id, plan_id, status, current_period_start,
                current_period_end, trial_start, trial_end)
             VALUES ($1, $2, 'trialing', $3, $4, $3, $4)
             RETURNING *`,
            [organizationId, params.trialPlanId, now, trialEnd]
          );
          const subRow = subRes.rows[0];
          const subscription: OrgSubscription = {
            id: Number(subRow.id),
            organizationId,
            planId: subRow.plan_id,
            status: subRow.status,
            stripeCustomerId: null,
            stripeSubscriptionId: null,
            stripePriceId: null,
            currentPeriodStart: toDate(subRow.current_period_start),
            currentPeriodEnd: toDate(subRow.current_period_end),
            trialStart: toDate(subRow.trial_start),
            trialEnd: toDate(subRow.trial_end),
            cancelAtPeriodEnd: false,
            canceledAt: null,
            pastDueSince: null,
            dunningAttempts: 0,
            lastPaymentError: null,
            lastStripeEventCreated: null,
            createdAt: toDate(subRow.created_at),
            updatedAt: toDate(subRow.updated_at),
          };

          const steps: Record<string, OnboardingStepRecord> = {
            workspace_created: {
              completedAt: now.toISOString(),
              completedByUserId: user.id,
              source: 'provisioning',
            },
            billing_trial: {
              completedAt: now.toISOString(),
              completedByUserId: user.id,
              source: 'provisioning',
            },
          };
          const stateRes = await client.query(
            `INSERT INTO onboarding_state
               (organization_id, created_by_user_id, steps, sample_mode, sample_data_status)
             VALUES ($1, $2, $3::jsonb, $4, 'none')
             RETURNING *`,
            [organizationId, user.id, JSON.stringify(steps), params.sampleMode]
          );

          // Own agency settings row: workspace name, no inherited
          // sender identity. Sender/consent registries stay empty.
          await client.query(
            `INSERT INTO agency_settings
               (organization_id, company_name, product_name, default_sender_name,
                default_ai_agent, currency, timezone)
             VALUES ($1, $2, 'MCA Lead Agency Suite', $3, 'Sophia', 'USD', 'UTC')`,
            [organizationId, params.workspaceName, params.workspaceName]
          );

          return {
            organization: { id: organizationId, name: org.name, slug: org.slug },
            user,
            subscription,
            onboarding: mapOnboardingState(stateRes.rows[0]),
            alreadyProvisioned: false,
          };
        });
      } catch (err: any) {
        if (err instanceof OnboardingError) throw err;
        if (isMissingTableError(err)) {
          throw new OnboardingError(
            'SIGNUP_NOT_AVAILABLE_MIGRATION_PENDING',
            503,
            'Workspace signup is not available yet (database migration 0011 not applied). Nothing was created.'
          );
        }
        if ((err?.code ?? err?.cause?.code) === '23505') {
          // Unique violation (uid/email/slug race): re-resolve and
          // answer with the idempotent/conflict verdict, never a dup.
          const retry = await lookupOnboardingIdentity({ uid: params.uid, email });
          const existing = retry.byUid || retry.byEmail;
          if (existing) {
            const verdict = await classifyExistingUser(existing, {
              sameUid: existing.uid === params.uid,
            });
            if (verdict === 'already_provisioned') return existingWorkspaceResult(existing);
            throw verdict;
          }
        }
        throw err;
      }
    }

    // In-memory mirror: checks above already passed under the signup
    // lock, so the inserts below cannot race another signup.
    const organizationId =
      Math.max(maxInMemoryOrganizationId(), ...memoryOrganizations.keys()) + 1;
    const organization = { id: organizationId, name: params.workspaceName, slug, email };
    memoryOrganizations.set(organizationId, organization);
    let user: OnboardingIdentityUser | null = null;
    try {
      user = registerInMemoryProvisionedUser({
        uid: params.uid,
        email,
        displayName: params.displayName,
        firstName,
        lastName,
        role: FOUNDER_ROLE,
        organizationId,
      });
      const subscription = await upsertSubscription({
        id: null,
        organizationId,
        planId: params.trialPlanId,
        status: 'trialing',
        stripeCustomerId: null,
        stripeSubscriptionId: null,
        stripePriceId: null,
        currentPeriodStart: now,
        currentPeriodEnd: trialEnd,
        trialStart: now,
        trialEnd,
        cancelAtPeriodEnd: false,
        canceledAt: null,
        pastDueSince: null,
        dunningAttempts: 0,
        lastPaymentError: null,
        lastStripeEventCreated: null,
        createdAt: now,
        updatedAt: now,
      });
      await syncOrganizationPlanFields({
        organizationId,
        planId: params.trialPlanId,
        subscriptionStatus: 'trialing',
        trialEndsAt: trialEnd,
      });
      // Own agency settings row (in-memory mirror of the DB insert):
      // workspace name, never the legacy org's branding.
      seedInMemoryAgencySettings(organizationId, params.workspaceName);
      const onboarding = await upsertOnboardingState({
        organizationId,
        createdByUserId: user.id,
        steps: {
          workspace_created: {
            completedAt: now.toISOString(),
            completedByUserId: user.id,
            source: 'provisioning',
          },
          billing_trial: {
            completedAt: now.toISOString(),
            completedByUserId: user.id,
            source: 'provisioning',
          },
        },
        sampleMode: params.sampleMode,
      });
      return {
        organization: { id: organizationId, name: organization.name, slug },
        user,
        subscription,
        onboarding,
        alreadyProvisioned: false,
      };
    } catch (err) {
      // Roll the mirror back so a failed signup leaves nothing behind.
      memoryOrganizations.delete(organizationId);
      memoryOnboarding.delete(organizationId);
      removeInMemoryAgencySettings(organizationId);
      if (user) removeInMemoryProvisionedUser(user.id);
      throw err;
    }
  });
}
