/**
 * Self-serve signup + onboarding checklist (Sprint 3, MCA-029).
 *
 * Signup: a Firebase-authenticated user with a VERIFIED email and no
 * existing membership provisions a new organisation as its
 * AGENCY_DIRECTOR on the card-free local trial (Batch 1). Repeat
 * signup by the founder uid returns the existing workspace; an email
 * with a pending invite must claim the invite; an existing member is
 * redirected to their workspace. Nothing here weakens Sprint 1/2
 * guarantees: invite claim, tenant isolation/RLS, sender registry and
 * consent gate all start empty/fail-closed for the new org.
 *
 * Checklist steps auto-detect from live org data where possible
 * (team size, verified sender, consent rows, leads, subscription);
 * manual completions are stored in onboarding_state.steps and merged
 * at read time (auto-detection always wins and is labelled as such).
 *
 * Sample mode is a flag + labelling only. No sample rows are seeded:
 * fabricated seed data contaminated this app before (see
 * initInMemoryDefaults), and labelled-but-real-looking rows would risk
 * mixing into metrics, exports and outreach. The flag drives a banner
 * and empty-state guidance; counts always remain real workspace data.
 */
import {
  getOnboardingAutoDetectCounts,
  lookupOnboardingIdentity,
} from '../db/repository.js';
import {
  getOnboardingState,
  provisionWorkspace,
  upsertOnboardingState,
  OnboardingError,
  type OnboardingState,
  type ProvisionedWorkspace,
} from '../db/onboardingRepository.js';
import { getSubscriptionByOrg } from '../db/billingRepository.js';
import { listSenderIdentities, getAuditStore } from '../db/sprint2Repository.js';
import { bootstrapSendersFromEnv } from './senderRegistry.js';
import { loadPlanCatalogue } from './planCatalogue.js';
import { isLocalTrialExpired } from './billingService.js';
import { recordAudit } from './auditLog.js';
import type { FirebaseUser } from '../middleware/auth.js';

export { OnboardingError };

export const ONBOARDING_STEPS = [
  {
    id: 'workspace_created',
    title: 'Create your workspace',
    description: 'Your organisation and admin account exist.',
    guidance: 'Done automatically at signup.',
  },
  {
    id: 'team_invited',
    title: 'Invite your team',
    description: 'Invite at least one teammate (or mark done if you work solo).',
    guidance: 'Team page → Invite member. Invited users claim their invite with a verified email.',
  },
  {
    id: 'sender_setup',
    title: 'Set up a verified sender',
    description: 'Register and verify a sending number before any SMS or calls.',
    guidance:
      'No sender is registered for a new workspace and unverified senders cannot send. Register your toll-free (toll-free verification) or 10DLC number (brand + campaign) in the sender registry.',
  },
  {
    id: 'consent_import',
    title: 'Import consent records',
    description: 'Record consent evidence (source + date) for contacts you will message.',
    guidance:
      'The consent registry starts empty and the send gate fails closed without a granted record or a prior inbound conversation. Only import consent you actually hold.',
  },
  {
    id: 'first_lead',
    title: 'Add your first lead',
    description: 'Import or create your first real lead.',
    guidance: 'Import Leads page, or add a lead manually. A new workspace starts with zero leads — nothing is pre-filled.',
  },
  {
    id: 'billing_trial',
    title: 'Trial / billing',
    description: 'Your card-free local trial is running; upgrade before it ends to keep access.',
    guidance: 'Billing & Usage shows plan, trial end and usage caps.',
  },
] as const;

export type OnboardingStepId = (typeof ONBOARDING_STEPS)[number]['id'];
const STEP_IDS = new Set<string>(ONBOARDING_STEPS.map((s) => s.id));

export function isOnboardingStepId(value: unknown): value is OnboardingStepId {
  return typeof value === 'string' && STEP_IDS.has(value);
}

// ---------- Status (pre-tenant bootstrap) ----------

export type OnboardingStatusState =
  | 'member'
  | 'invited'
  | 'no_workspace'
  | 'inactive'
  | 'email_unverified';

export interface OnboardingStatus {
  state: OnboardingStatusState;
  canCreateWorkspace: boolean;
  emailVerified: boolean;
  organizationId: number | null;
  guidance: string;
}

export async function getOnboardingStatus(user: FirebaseUser): Promise<OnboardingStatus> {
  const emailVerified = user.email_verified === true;
  const identity = await lookupOnboardingIdentity({
    uid: user.uid,
    // Only a verified email may be matched to an invite/membership row;
    // an unverified claim must not learn that an invite exists.
    email: emailVerified ? user.email : null,
  });

  if (identity.byUid) {
    const row = identity.byUid;
    const status = row.status.trim().toLowerCase();
    if (status === 'active' && row.organizationId != null) {
      return {
        state: 'member',
        canCreateWorkspace: false,
        emailVerified,
        organizationId: row.organizationId,
        guidance: 'You already belong to a workspace.',
      };
    }
    return {
      state: 'inactive',
      canCreateWorkspace: false,
      emailVerified,
      organizationId: row.organizationId,
      guidance: 'Your account exists but is not active in a workspace. Contact your administrator.',
    };
  }

  if (!emailVerified || !user.email) {
    return {
      state: 'email_unverified',
      canCreateWorkspace: false,
      emailVerified,
      organizationId: null,
      guidance:
        'Verify your email address first — workspace creation and invite claims both require a verified email.',
    };
  }

  if (identity.byEmail) {
    const row = identity.byEmail;
    const status = row.status.trim().toLowerCase();
    if (status === 'invited' || row.uid.startsWith('invite_') || row.uid.startsWith('pending_')) {
      return {
        state: 'invited',
        canCreateWorkspace: false,
        emailVerified,
        organizationId: null,
        guidance:
          'You have a pending invitation for this email. Open your invite link to claim it instead of creating a new workspace.',
      };
    }
    if (status === 'active' && row.organizationId != null) {
      return {
        state: 'member',
        canCreateWorkspace: false,
        emailVerified,
        // Do not disclose the other sign-in's organisation id.
        organizationId: null,
        guidance: 'This email already belongs to a workspace under a different sign-in.',
      };
    }
    return {
      state: 'inactive',
      canCreateWorkspace: false,
      emailVerified,
      organizationId: row.organizationId,
      guidance: 'An account already exists for this email but is not active. Contact your administrator.',
    };
  }

  return {
    state: 'no_workspace',
    canCreateWorkspace: true,
    emailVerified,
    organizationId: null,
    guidance: 'Create your workspace to get started on a card-free trial.',
  };
}

// ---------- Signup ----------

export interface SignupInput {
  workspaceName?: unknown;
  displayName?: unknown;
  sampleMode?: unknown;
}

export function validateWorkspaceName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 2 || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new OnboardingError(
      'WORKSPACE_NAME_INVALID',
      400,
      'Workspace name must be 2-80 characters'
    );
  }
  return name;
}

export async function signupWorkspace(params: {
  user: FirebaseUser;
  input: SignupInput;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  ip?: string | null;
  userAgent?: string | null;
}): Promise<ProvisionedWorkspace> {
  const { user } = params;
  if (!user.email) {
    throw new OnboardingError(
      'EMAIL_REQUIRED',
      403,
      'A verified email address is required to create a workspace'
    );
  }
  if (user.email_verified !== true) {
    throw new OnboardingError(
      'EMAIL_NOT_VERIFIED',
      403,
      'Verify your email address before creating a workspace'
    );
  }
  const workspaceName = validateWorkspaceName(params.input.workspaceName);
  const displayNameRaw =
    typeof params.input.displayName === 'string' && params.input.displayName.trim()
      ? params.input.displayName.trim()
      : user.name?.trim() || user.email.split('@')[0];
  const displayName = displayNameRaw.slice(0, 120);
  const sampleMode = params.input.sampleMode === true;

  // Trial plan comes from the Batch 1 catalogue. An invalid override
  // or a catalogue without a trial plan fails closed: provisioning an
  // org with no subscription would silently grandfather it as legacy.
  const catalogue = loadPlanCatalogue(params.env || process.env);
  if (catalogue.error) {
    throw new OnboardingError(
      'BILLING_CATALOGUE_INVALID',
      503,
      'Workspace signup is unavailable: billing plan catalogue is invalid'
    );
  }
  const trialPlan = catalogue.plans.find((p) => p.id === 'trial' && p.purchasable);
  if (!trialPlan) {
    throw new OnboardingError(
      'TRIAL_PLAN_NOT_CONFIGURED',
      503,
      'Workspace signup is unavailable: no trial plan is configured'
    );
  }

  let result: ProvisionedWorkspace;
  try {
    result = await provisionWorkspace({
      uid: user.uid,
      email: user.email,
      displayName,
      workspaceName,
      sampleMode,
      trialPlanId: trialPlan.id,
      trialDays: trialPlan.trialDays,
      now: params.now,
    });
  } catch (err: any) {
    // Denied attempts against a known org (already member / invite
    // pending) are audited there; pre-org denials have no org to audit
    // into (audit_logs.organization_id is NOT NULL) and are not faked.
    if (err instanceof OnboardingError && ['ALREADY_MEMBER', 'INVITE_PENDING_CLAIM_REQUIRED'].includes(err.code)) {
      const identity = await lookupOnboardingIdentity({ uid: user.uid, email: user.email }).catch(
        () => null
      );
      const orgId = identity?.byUid?.organizationId ?? identity?.byEmail?.organizationId ?? null;
      if (orgId != null) {
        await recordAudit(getAuditStore(), {
          organizationId: orgId,
          actorEmail: user.email,
          action: 'onboarding.signup',
          resourceType: 'organization',
          resourceId: String(orgId),
          outcome: 'denied',
          reason: err.code,
          ip: params.ip ?? null,
          userAgent: params.userAgent ?? null,
        });
      }
    }
    throw err;
  }

  if (!result.alreadyProvisioned) {
    await recordAudit(getAuditStore(), {
      organizationId: result.organization.id,
      userId: result.user.id,
      actorEmail: result.user.email,
      actorRole: result.user.role,
      action: 'onboarding.signup',
      resourceType: 'organization',
      resourceId: String(result.organization.id),
      newData: {
        workspaceName: result.organization.name,
        slug: result.organization.slug,
        role: result.user.role,
        planId: result.subscription.planId,
        trialEnd: result.subscription.trialEnd?.toISOString() ?? null,
        sampleMode: result.onboarding.sampleMode,
        sampleDataStatus: result.onboarding.sampleDataStatus,
      },
      ip: params.ip ?? null,
      userAgent: params.userAgent ?? null,
    });
  }
  return result;
}

// ---------- Checklist ----------

export interface ChecklistStepView {
  id: OnboardingStepId;
  title: string;
  description: string;
  guidance: string;
  completed: boolean;
  source: 'auto' | 'manual' | 'provisioning' | null;
  completedAt: string | null;
  detail: string | null;
}

export interface ChecklistView {
  organizationId: number;
  persisted: boolean;
  storeAvailable: boolean;
  sampleMode: boolean;
  sampleDataStatus: string;
  sampleModeNote: string;
  dismissedAt: string | null;
  completedAt: string | null;
  steps: ChecklistStepView[];
  completedCount: number;
  totalCount: number;
  allComplete: boolean;
}

const SAMPLE_MODE_NOTE =
  'Sample mode is labelling/guidance only: no sample rows are created, and every count shown is your real workspace data.';

async function autoDetectedSteps(
  organizationId: number,
  now: Date
): Promise<Record<OnboardingStepId, { completed: boolean; detail: string | null }>> {
  const [counts, senders, subscription] = await Promise.all([
    getOnboardingAutoDetectCounts(organizationId),
    listSenderIdentities(organizationId).catch(() => []),
    getSubscriptionByOrg(organizationId).catch(() => null),
  ]);
  const bootstrap = bootstrapSendersFromEnv().filter(
    (s) => s.organizationId === organizationId
  );
  const verifiedSenders = [...senders, ...bootstrap].filter(
    (s) => s.verificationStatus === 'verified'
  ).length;

  return {
    workspace_created: { completed: true, detail: 'Workspace exists.' },
    team_invited: {
      completed: counts.teamMembers != null && counts.teamMembers > 1,
      detail:
        counts.teamMembers == null
          ? 'Team size could not be read.'
          : counts.teamMembers > 1
            ? `${counts.teamMembers} team members (including pending invites).`
            : 'Only you so far.',
    },
    sender_setup: {
      completed: verifiedSenders > 0,
      detail:
        verifiedSenders > 0
          ? `${verifiedSenders} verified sender(s) registered.`
          : 'No verified sender registered — sending is blocked until one is verified.',
    },
    consent_import: {
      completed: counts.consents != null && counts.consents > 0,
      detail:
        counts.consents == null
          ? 'Consent registry could not be read.'
          : counts.consents > 0
            ? `${counts.consents} consent record(s).`
            : 'Consent registry is empty; the send gate fails closed without consent evidence.',
    },
    first_lead: {
      completed: counts.leads != null && counts.leads > 0,
      detail:
        counts.leads == null
          ? 'Lead count could not be read.'
          : counts.leads > 0
            ? `${counts.leads} lead(s) in this workspace.`
            : 'No leads yet — this workspace starts empty.',
    },
    billing_trial: {
      completed: true,
      detail: subscription
        ? isLocalTrialExpired(subscription, now)
          ? `Local trial on plan "${subscription.planId}" has ended — upgrade to continue.`
          : `Plan "${subscription.planId}", status "${subscription.status}"${
              subscription.trialEnd
                ? `, trial ends ${subscription.trialEnd.toISOString().slice(0, 10)}`
                : ''
            }.`
        : 'Grandfathered legacy plan (pre-billing organisation): full access, no trial needed.',
    },
  };
}

function checklistView(
  state: OnboardingState,
  auto: Record<OnboardingStepId, { completed: boolean; detail: string | null }>
): ChecklistView {
  const steps: ChecklistStepView[] = ONBOARDING_STEPS.map((step) => {
    const manual = state.steps[step.id];
    const autoStep = auto[step.id];
    const completed = autoStep.completed || Boolean(manual);
    return {
      id: step.id,
      title: step.title,
      description: step.description,
      guidance: step.guidance,
      completed,
      source: autoStep.completed ? 'auto' : manual ? manual.source : null,
      completedAt: manual?.completedAt ?? null,
      detail: autoStep.detail,
    };
  });
  const completedCount = steps.filter((s) => s.completed).length;
  return {
    organizationId: state.organizationId,
    persisted: state.persisted,
    storeAvailable: state.storeAvailable,
    sampleMode: state.sampleMode,
    sampleDataStatus: state.sampleDataStatus,
    sampleModeNote: SAMPLE_MODE_NOTE,
    dismissedAt: state.dismissedAt?.toISOString() ?? null,
    completedAt: state.completedAt?.toISOString() ?? null,
    steps,
    completedCount,
    totalCount: steps.length,
    allComplete: completedCount === steps.length,
  };
}

export async function getChecklist(
  organizationId: number,
  now: Date = new Date()
): Promise<ChecklistView> {
  const [state, auto] = await Promise.all([
    getOnboardingState(organizationId),
    autoDetectedSteps(organizationId, now),
  ]);
  return checklistView(state, auto);
}

export interface ChecklistPatch {
  step?: unknown;
  completed?: unknown;
  sampleMode?: unknown;
  dismissed?: unknown;
}

export async function patchChecklist(params: {
  organizationId: number;
  actor: { userId: number; email: string; role: string };
  patch: ChecklistPatch;
  now?: Date;
  ip?: string | null;
  userAgent?: string | null;
}): Promise<ChecklistView> {
  const now = params.now ?? new Date();
  const { patch } = params;
  const hasStep = patch.step !== undefined;
  const hasSample = patch.sampleMode !== undefined;
  const hasDismissed = patch.dismissed !== undefined;
  if (!hasStep && !hasSample && !hasDismissed) {
    throw new OnboardingError(
      'CHECKLIST_PATCH_EMPTY',
      400,
      'Provide step+completed, sampleMode, or dismissed'
    );
  }
  if (hasStep && !isOnboardingStepId(patch.step)) {
    throw new OnboardingError(
      'CHECKLIST_STEP_UNKNOWN',
      400,
      `Unknown onboarding step: ${String(patch.step)}`
    );
  }
  if (hasStep && typeof patch.completed !== 'boolean') {
    throw new OnboardingError('CHECKLIST_PATCH_INVALID', 400, 'completed must be a boolean');
  }
  if (hasSample && typeof patch.sampleMode !== 'boolean') {
    throw new OnboardingError('CHECKLIST_PATCH_INVALID', 400, 'sampleMode must be a boolean');
  }
  if (hasDismissed && typeof patch.dismissed !== 'boolean') {
    throw new OnboardingError('CHECKLIST_PATCH_INVALID', 400, 'dismissed must be a boolean');
  }

  const state = await getOnboardingState(params.organizationId);
  if (!state.storeAvailable) {
    throw new OnboardingError(
      'ONBOARDING_STORE_UNAVAILABLE',
      503,
      'Onboarding storage is not available yet (database migration 0011 not applied)'
    );
  }

  const steps = { ...state.steps };
  if (hasStep) {
    const stepId = patch.step as OnboardingStepId;
    if (patch.completed) {
      steps[stepId] = {
        completedAt: now.toISOString(),
        completedByUserId: params.actor.userId,
        source: 'manual',
      };
    } else {
      delete steps[stepId];
    }
  }
  const sampleMode = hasSample ? (patch.sampleMode as boolean) : state.sampleMode;
  const dismissedAt = hasDismissed
    ? patch.dismissed
      ? now
      : null
    : state.dismissedAt;

  // completed_at tracks the merged (auto + manual) checklist.
  const auto = await autoDetectedSteps(params.organizationId, now);
  const provisional: OnboardingState = {
    ...state,
    steps,
    sampleMode,
    dismissedAt,
  };
  const view = checklistView(provisional, auto);
  const completedAt = view.allComplete ? state.completedAt ?? now : null;

  const saved = await upsertOnboardingState({
    organizationId: params.organizationId,
    createdByUserId: state.createdByUserId,
    steps,
    sampleMode,
    dismissedAt,
    completedAt,
  });

  await recordAudit(getAuditStore(), {
    organizationId: params.organizationId,
    userId: params.actor.userId,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    action: hasSample && sampleMode !== state.sampleMode
      ? 'onboarding.sample_mode'
      : 'onboarding.checklist',
    resourceType: 'onboarding_state',
    resourceId: String(params.organizationId),
    newData: {
      step: hasStep ? patch.step : null,
      completed: hasStep ? patch.completed : null,
      sampleMode,
      dismissed: hasDismissed ? patch.dismissed : null,
      completedCount: view.completedCount,
      totalCount: view.totalCount,
    },
    ip: params.ip ?? null,
    userAgent: params.userAgent ?? null,
  });

  return checklistView(saved, auto);
}
