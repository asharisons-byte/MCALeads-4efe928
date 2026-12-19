/**
 * Permission matrix (Sprint 3, MCA-053).
 *
 * Single source of truth for what each canonical role may do, shared by
 * the server (`requirePermission` middleware in src/middleware/auth.ts)
 * and the client (Team page matrix view + button gating). Client gating
 * is cosmetic only — every gated route re-checks server-side.
 *
 * Mapping preserves pre-MCA-053 access on the migrated routes:
 * - AGENCY_DIRECTOR (incl. legacy 'Admin' / 'Super Admin' / 'Agency
 *   Owner'): everything. Legacy admins are never locked out.
 * - SALES_MANAGER (legacy 'Manager'): the previous "org admin" set —
 *   team invites/management, billing, senders, audit, export, delete —
 *   but not agency settings (director-only before, still is), and the
 *   team service additionally stops a manager granting, demoting or
 *   removing an Agency Director.
 * - OPERATIONS_ANALYST: previous audit/integration/export visibility,
 *   no destructive or admin permissions.
 * - recordings.access / campaigns.manage / email.send (Sprint 4 batch
 *   C, MCA-035/039/046): campaigns are director + sales manager only;
 *   recording playback/transcription and email sending also go to the
 *   sales roles (lead-access checks still apply per lead); Client
 *   Success can send email but cannot access recordings.
 * - calling.manage / calling.use (Sprint 5 batch A, MCA-036/037/038):
 *   director + sales manager configure agents/routing/pools; sales
 *   roles use inbound/voicemail/dialer day-to-day (Client Success and
 *   Operations Analyst do not).
 * - aiops.manage / aiops.use (Sprint 5 batch B, MCA-040..043):
 *   director + sales manager own Sophia config/evals, server agents,
 *   approval decisions and cost reporting; sales roles use tracked
 *   links, conversation SLA, handoff and QA review day-to-day.
 * - automation.manage / automation.use (Sprint 5 batch C, MCA-045/
 *   047/048): director + sales manager own AI SMS governance mode,
 *   sequence/workflow definitions and external-action approvals;
 *   sales roles use the unified inbox, enrol leads, request AI
 *   drafts in suggest mode and review QA samples day-to-day.
 * - leads.manage (Sprint 4, MCA-031/032): director + sales manager
 *   build fields/tags/segments/pipelines/assignment rules; day-to-day
 *   tagging, values, segment evaluation and lead moves stay on
 *   leads.read / leads.write for sales roles.
 * - migrations.manage (Sprint 5 follow-up): Agency Director ONLY
 *   (via ALL; deliberately absent from SALES_MANAGER) — running a
 *   database migration is a deployment-level action.
 * - Sales roles (SDR / ACCOUNT_EXECUTIVE / APPOINTMENT_SETTER /
 *   OUTREACH_SPECIALIST) and CLIENT_SUCCESS: day-to-day lead work, SMS
 *   and (except Client Success) AI calls; no export, delete, billing,
 *   team, sender, settings or audit access.
 * - portal.manage / support.manage (Sprint 6 batch C, MCA-052/054):
 *   director + sales manager own portal invites/grants/approvals and
 *   the support-ticket status workflow; any active org member can
 *   read help/status and create/view their own tickets.
 * - security.manage / compliance.* (Sprint 7 batch B, MCA-057/058):
 *   SSO/MFA/security policy is Agency Director ONLY (via ALL;
 *   deliberately absent from SALES_MANAGER, like settings.manage and
 *   migrations.manage — a manager must not weaken MFA/SSO policy).
 *   Compliance readiness is director + sales manager (manage) and
 *   operations analyst (read). Own-MFA enrolment/step-up and session
 *   status need no permission: any active member manages their own.
 * - Unknown roles get no permissions (fail closed on gated routes;
 *   ungated own-data routes still require an active org member).
 */
import { ROLE_DISPLAY_TITLES, type AppRole } from '../constants.js';
import { normalizeAppRole } from './roleUtils.js';

export const PERMISSIONS = [
  'leads.read',
  'leads.write',
  'leads.delete',
  'leads.export',
  'leads.manage',
  'sms.send',
  'ai.call',
  'recordings.access',
  'campaigns.manage',
  'email.send',
  'calling.manage',
  'calling.use',
  'aiops.manage',
  'aiops.use',
  'automation.manage',
  'automation.use',
  'billing.manage',
  'team.manage',
  'sender.manage',
  'settings.manage',
  'migrations.manage',
  'audit.read',
  'integrations.manage',
  'portal.manage',
  'support.manage',
  'security.manage',
  'compliance.read',
  'compliance.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_LABELS: Record<Permission, string> = {
  'leads.read': 'View leads',
  'leads.write': 'Create / edit leads',
  'leads.delete': 'Delete leads',
  'leads.export': 'Export leads / SMS',
  'leads.manage': 'Manage fields, tags, segments, pipelines & assignment rules',
  'sms.send': 'Send SMS',
  'ai.call': 'Start AI calls',
  'recordings.access': 'Play / transcribe call recordings (fetched from Telnyx on demand)',
  'campaigns.manage': 'Build and run SMS/email campaigns',
  'email.send': 'Send email and manage email consent/suppression',
  'calling.manage': 'Configure Sophia agents, inbound routing and number pools',
  'calling.use': 'Use inbound log, voicemail and the power dialer',
  'aiops.manage': 'Manage Sophia config/evals, server agents, approvals and AI cost reporting',
  'aiops.use': 'Use tracked links, conversation SLA, handoff queue and QA reviews',
  'automation.manage': 'Manage AI SMS governance, sequences, workflows and automation approvals',
  'automation.use': 'Use unified inbox, sequence enrolment, AI SMS drafts and QA samples',
  'billing.manage': 'Manage billing',
  'team.manage': 'Manage team & invites',
  'sender.manage': 'Manage senders & domains',
  'settings.manage': 'Manage agency settings',
  'migrations.manage': 'Run database migrations (Agency Director only)',
  'audit.read': 'Read audit log',
  'integrations.manage': 'Manage integrations',
  'portal.manage': 'Manage client portal invites, grants and approvals',
  'support.manage': 'Manage support tickets (status workflow, internal notes)',
  'security.manage': 'Manage SSO, MFA and security policy (Agency Director only)',
  'compliance.read': 'Read SOC 2 readiness controls, access reviews and vulnerability reports',
  'compliance.manage': 'Manage compliance attestations, access reviews, audit exports and subprocessors',
};

const ALL: Permission[] = [...PERMISSIONS];

export const ROLE_PERMISSIONS: Record<AppRole, Permission[]> = {
  AGENCY_DIRECTOR: ALL,
  SALES_MANAGER: [
    'leads.read',
    'leads.write',
    'leads.delete',
    'leads.export',
    'leads.manage',
    'sms.send',
    'ai.call',
    'recordings.access',
    'campaigns.manage',
    'email.send',
    'calling.manage',
    'calling.use',
    'aiops.manage',
    'aiops.use',
    'automation.manage',
    'automation.use',
    'billing.manage',
    'team.manage',
    'sender.manage',
    'audit.read',
    'integrations.manage',
    'portal.manage',
    'support.manage',
    'compliance.read',
    'compliance.manage',
  ],
  SDR: ['leads.read', 'leads.write', 'sms.send', 'ai.call', 'recordings.access', 'email.send', 'calling.use', 'aiops.use', 'automation.use'],
  ACCOUNT_EXECUTIVE: ['leads.read', 'leads.write', 'sms.send', 'ai.call', 'recordings.access', 'email.send', 'calling.use', 'aiops.use', 'automation.use'],
  APPOINTMENT_SETTER: ['leads.read', 'leads.write', 'sms.send', 'ai.call', 'recordings.access', 'email.send', 'calling.use', 'aiops.use', 'automation.use'],
  OUTREACH_SPECIALIST: ['leads.read', 'leads.write', 'sms.send', 'ai.call', 'recordings.access', 'email.send', 'calling.use', 'aiops.use', 'automation.use'],
  CLIENT_SUCCESS: ['leads.read', 'leads.write', 'sms.send', 'email.send'],
  OPERATIONS_ANALYST: [
    'leads.read',
    'leads.write',
    'leads.export',
    'audit.read',
    'integrations.manage',
    'compliance.read',
  ],
};

/**
 * Canonicalise any stored role spelling to an AppRole. Covers the
 * legacy title-case roles (via normalizeAppRole) plus the upper-snake
 * aliases seen in older rows/UI code ('ADMIN', 'SUPER_ADMIN',
 * 'AGENCY_OWNER', 'DIRECTOR', 'MANAGER').
 */
export function canonicalizeRole(role: string | null | undefined): AppRole | null {
  if (!role) return null;
  const direct = normalizeAppRole(String(role).trim());
  if (direct) return direct;
  switch (String(role).trim().toUpperCase().replace(/[\s-]+/g, '_')) {
    case 'ADMIN':
    case 'SUPER_ADMIN':
    case 'AGENCY_OWNER':
    case 'DIRECTOR':
      return 'AGENCY_DIRECTOR';
    case 'MANAGER':
      return 'SALES_MANAGER';
    case 'SALES':
      return 'SDR';
    case 'ACCOUNT_MANAGER':
      return 'CLIENT_SUCCESS';
    default:
      return null;
  }
}

export function permissionsForRole(role: string | null | undefined): Permission[] {
  const canonical = canonicalizeRole(role);
  return canonical ? [...ROLE_PERMISSIONS[canonical]] : [];
}

export function hasPermission(
  role: string | null | undefined,
  permission: Permission
): boolean {
  const canonical = canonicalizeRole(role);
  return canonical ? ROLE_PERMISSIONS[canonical].includes(permission) : false;
}

/** Org-admin for team purposes (director or sales manager). */
export function isTeamAdminRole(role: string | null | undefined): boolean {
  return hasPermission(role, 'team.manage');
}

/** Serializable matrix for the Team page / GET /api/team response. */
export function permissionMatrixView() {
  return {
    permissions: PERMISSIONS.map((id) => ({ id, label: PERMISSION_LABELS[id] })),
    roles: (Object.keys(ROLE_PERMISSIONS) as AppRole[]).map((role) => ({
      role,
      label: ROLE_DISPLAY_TITLES[role],
      permissions: [...ROLE_PERMISSIONS[role]],
    })),
  };
}
