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
 * - Sales roles (SDR / ACCOUNT_EXECUTIVE / APPOINTMENT_SETTER /
 *   OUTREACH_SPECIALIST) and CLIENT_SUCCESS: day-to-day lead work, SMS
 *   and (except Client Success) AI calls; no export, delete, billing,
 *   team, sender, settings or audit access.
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
  'sms.send',
  'ai.call',
  'billing.manage',
  'team.manage',
  'sender.manage',
  'settings.manage',
  'audit.read',
  'integrations.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_LABELS: Record<Permission, string> = {
  'leads.read': 'View leads',
  'leads.write': 'Create / edit leads',
  'leads.delete': 'Delete leads',
  'leads.export': 'Export leads / SMS',
  'sms.send': 'Send SMS',
  'ai.call': 'Start AI calls',
  'billing.manage': 'Manage billing',
  'team.manage': 'Manage team & invites',
  'sender.manage': 'Manage senders & domains',
  'settings.manage': 'Manage agency settings',
  'audit.read': 'Read audit log',
  'integrations.manage': 'Manage integrations',
};

const ALL: Permission[] = [...PERMISSIONS];

export const ROLE_PERMISSIONS: Record<AppRole, Permission[]> = {
  AGENCY_DIRECTOR: ALL,
  SALES_MANAGER: [
    'leads.read',
    'leads.write',
    'leads.delete',
    'leads.export',
    'sms.send',
    'ai.call',
    'billing.manage',
    'team.manage',
    'sender.manage',
    'audit.read',
    'integrations.manage',
  ],
  SDR: ['leads.read', 'leads.write', 'sms.send', 'ai.call'],
  ACCOUNT_EXECUTIVE: ['leads.read', 'leads.write', 'sms.send', 'ai.call'],
  APPOINTMENT_SETTER: ['leads.read', 'leads.write', 'sms.send', 'ai.call'],
  OUTREACH_SPECIALIST: ['leads.read', 'leads.write', 'sms.send', 'ai.call'],
  CLIENT_SUCCESS: ['leads.read', 'leads.write', 'sms.send'],
  OPERATIONS_ANALYST: [
    'leads.read',
    'leads.write',
    'leads.export',
    'audit.read',
    'integrations.manage',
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
