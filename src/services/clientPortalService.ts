import { authFetch } from '../lib/authHeaders.js';
import {
  ClientPortalUser,
  ClientUserRole,
  ClientRequest,
  ClientApproval,
  SharedDocument,
  ClientPortalActivity,
  ClientServiceProgress,
  ClientDeliverable,
  ClientPerformanceReport,
  ClientMessage,
  ClientOnboardingProgress,
  ClientAccessRequest,
  ClientMeeting,
  ClientBillingInfo,
  ClientInvitation,
  ClientPortalNotification,
  ClientPortalSession,
  ClientPortalAnalytics,
  ApprovalHistoryEntry,
  DeliverableComment,
} from '../types/clientPortal';
import { Client } from '../types';
import { getClients, saveClients } from './conversionService.js';
import { addActivity } from './leadService.js';

// Storage Keys
const USERS_KEY = 'mca_client_portal_users_v1';
const ORGS_KEY = 'mca_client_portal_orgs_v1';
const REQUESTS_KEY = 'mca_client_portal_requests_v1';
const APPROVALS_KEY = 'mca_client_portal_approvals_v1';
const DOCUMENTS_KEY = 'mca_client_portal_documents_v1';
const ACTIVITIES_KEY = 'mca_client_portal_activities_v1';
const SERVICES_KEY = 'mca_client_portal_services_v1';
const DELIVERABLES_KEY = 'mca_client_portal_deliverables_v1';
const REPORTS_KEY = 'mca_client_portal_reports_v1';
const MESSAGES_KEY = 'mca_client_portal_messages_v1';
const ONBOARDING_KEY = 'mca_client_portal_onboarding_v1';
const ACCESS_KEY = 'mca_client_portal_access_v1';
const MEETINGS_KEY = 'mca_client_portal_meetings_v1';
const BILLING_KEY = 'mca_client_portal_billing_v1';
const INVITATIONS_KEY = 'mca_client_portal_invitations_v1';
const NOTIFICATIONS_KEY = 'mca_client_portal_notifications_v1';
const SESSION_KEY = 'mca_client_portal_session_v1';
const CURRENT_SESSION_KEY = 'mca_client_portal_current_session_v1';
const ACCESS_DISABLED_KEY = 'mca_client_portal_disabled_clients_v1';
const PROD_MIGRATION_KEY = 'mca_client_portal_prod_clean_v1';

const SESSION_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours

// Extended local interfaces keeping src/types/clientPortal.ts strictly untouched
export interface PortalOrganizationRecord {
  client_id: string;
  business_name: string;
  owner_name: string;
  owner_email: string;
  phone?: string;
  address?: string;
  website?: string;
  industry?: string;
  services: string[];
  monthly_retainer: number;
  status: 'Active' | 'Onboarding' | 'Suspended';
  created_at: string;
}

export type StoredPortalUser = ClientPortalUser & {
  invite_token?: string | null;
  pin_hash?: string;
};

export type StoredPortalSession = ClientPortalSession & {
  expires_at?: string;
  user: StoredPortalUser;
};

export type StoredClientMessage = ClientMessage & {
  thread_id?: string;
  is_read?: boolean;
};

// Helper storage functions
function getStored<T>(key: string, fallback: T): T {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function setStored<T>(key: string, data: T): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(data));
  } catch (e) {
    console.error(`Failed to store ${key}:`, e);
  }
}

function removeStored(key: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(key);
  } catch (e) {
    console.error(`Failed to remove ${key}:`, e);
  }
}

// One-time non-destructive removal of legacy hardcoded prototype demo seed records
const LEGACY_DEMO_CLIENT_IDS = new Set([
  'cli_west_coast',
  'west_coast_plumbing',
  'cli_apex_roofing',
  'apex_roofing',
  'cli_cascade_hvac',
  'cascade_hvac',
]);

const LEGACY_DEMO_USER_IDS = new Set(['usr_dave_01', 'usr_sarah_02', 'usr_demo']);
const LEGACY_DEMO_USER_EMAILS = new Set([
  'dave@westcoastplumbing.com',
  'sarah@westcoastplumbing.com',
  'sarah@apexroofing.com',
  'michael@cascadehvac.com',
]);

function purgeLegacyPrototypeSeeds(): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  if (localStorage.getItem(PROD_MIGRATION_KEY)) return;

  try {
    const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
    if (users.length > 0) {
      setStored(
        USERS_KEY,
        users.filter(
          (u) =>
            !LEGACY_DEMO_USER_IDS.has(u.user_id) &&
            !LEGACY_DEMO_USER_EMAILS.has((u.email || '').toLowerCase()) &&
            !LEGACY_DEMO_CLIENT_IDS.has(u.client_id)
        )
      );
    }

    const filterByClient = <T extends { client_id?: string }>(key: string) => {
      const list = getStored<T[]>(key, []);
      if (list.length > 0) {
        setStored(
          key,
          list.filter((item) => !item.client_id || !LEGACY_DEMO_CLIENT_IDS.has(item.client_id))
        );
      }
    };

    filterByClient(SERVICES_KEY);
    filterByClient(DELIVERABLES_KEY);
    filterByClient(REPORTS_KEY);
    filterByClient(APPROVALS_KEY);
    filterByClient(REQUESTS_KEY);
    filterByClient(DOCUMENTS_KEY);
    filterByClient(MESSAGES_KEY);
    filterByClient(ONBOARDING_KEY);
    filterByClient(ACCESS_KEY);
    filterByClient(MEETINGS_KEY);
    filterByClient(BILLING_KEY);
    filterByClient(ACTIVITIES_KEY);
    filterByClient(NOTIFICATIONS_KEY);
    filterByClient(INVITATIONS_KEY);

    const activeSess = getStored<StoredPortalSession | null>(SESSION_KEY, null);
    if (
      activeSess &&
      (LEGACY_DEMO_CLIENT_IDS.has(activeSess.user?.client_id) ||
        LEGACY_DEMO_USER_IDS.has(activeSess.user?.user_id))
    ) {
      removeStored(SESSION_KEY);
      removeStored(CURRENT_SESSION_KEY);
    }

    localStorage.setItem(PROD_MIGRATION_KEY, new Date().toISOString());
  } catch (e) {
    console.warn('Legacy demo cleanup skipped:', e);
  }
}

if (typeof window !== 'undefined') {
  purgeLegacyPrototypeSeeds();
}

// ==========================================================
// 1. PIN ENCODING & ORGANIZATION REGISTRY
// ==========================================================

export function encodeClientPin(pin: string): string {
  const trimmed = pin.trim();
  if (!trimmed) return '';
  try {
    return btoa(unescape(encodeURIComponent(trimmed)));
  } catch {
    return btoa(trimmed);
  }
}

export function verifyClientPin(pin: string, pinHash?: string): boolean {
  if (!pinHash) return true;
  if (!pin.trim()) return false;
  return encodeClientPin(pin) === pinHash;
}

export function getPortalOrganizations(): PortalOrganizationRecord[] {
  const storedOrgs = getStored<PortalOrganizationRecord[]>(ORGS_KEY, []);
  const crmClients = getClients();

  const merged = new Map<string, PortalOrganizationRecord>();

  crmClients.forEach((c) => {
    if (LEGACY_DEMO_CLIENT_IDS.has(c.client_id)) return;
    merged.set(c.client_id, {
      client_id: c.client_id,
      business_name: c.business_name,
      owner_name: c.primary_contact?.name || 'Client Owner',
      owner_email: c.primary_contact?.email || '',
      phone: c.primary_contact?.phone || '',
      services: Array.isArray(c.services) ? c.services : [],
      monthly_retainer: Number(c.actual_mrr) || 0,
      status: c.status === 'Onboarding' ? 'Onboarding' : 'Active',
      created_at: c.created_at || new Date().toISOString(),
    });
  });

  storedOrgs.forEach((org) => {
    if (LEGACY_DEMO_CLIENT_IDS.has(org.client_id)) return;
    const existing = merged.get(org.client_id);
    merged.set(org.client_id, {
      ...(existing || {}),
      ...org,
    });
  });

  return Array.from(merged.values());
}

export function getClientOrganizationDetails(clientId: string): PortalOrganizationRecord | null {
  const orgs = getPortalOrganizations();
  return orgs.find((o) => o.client_id === clientId) || null;
}

export function getClientOrganizationName(clientId: string): string {
  const org = getClientOrganizationDetails(clientId);
  if (org?.business_name) return org.business_name;

  const invs = getStored<ClientInvitation[]>(INVITATIONS_KEY, []);
  const inv = invs.find((i) => i.client_id === clientId);
  if (inv?.client_business_name) return inv.client_business_name;

  return 'Client Portal';
}

// Retained as non-seeding no-op so existing callers stay compatible without injecting demo data
export function initClientPortalData(): void {
  purgeLegacyPrototypeSeeds();
}

export const seedClientPortalData = initClientPortalData;

export function createPortalClientAccount(input: {
  business_name: string;
  owner_name: string;
  owner_email: string;
  phone?: string;
  address?: string;
  website?: string;
  industry?: string;
  services: string[];
  monthly_retainer: number;
  pin?: string;
}): {
  client: PortalOrganizationRecord;
  user: StoredPortalUser;
  invite_token: string;
  invite_url: string;
} {
  const cleanBiz = input.business_name.trim();
  const cleanOwner = input.owner_name.trim();
  const cleanEmail = input.owner_email.trim().toLowerCase();
  const cleanServices = (input.services || []).filter(Boolean);
  const retainer = Number(input.monthly_retainer) || 0;
  const nowIso = new Date().toISOString();

  const clientId = `cli_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inviteToken =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `inv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const orgRecord: PortalOrganizationRecord = {
    client_id: clientId,
    business_name: cleanBiz,
    owner_name: cleanOwner,
    owner_email: cleanEmail,
    phone: input.phone?.trim() || '',
    address: input.address?.trim() || '',
    website: input.website?.trim() || '',
    industry: input.industry?.trim() || '',
    services: cleanServices,
    monthly_retainer: retainer,
    status: 'Active',
    created_at: nowIso,
  };

  const existingOrgs = getStored<PortalOrganizationRecord[]>(ORGS_KEY, []);
  existingOrgs.unshift(orgRecord);
  setStored(ORGS_KEY, existingOrgs);

  // Sync with conversion CRM clients list so Hub, Billing, and Services agree
  const crmClients = getClients();
  const newCrmClient: Client = {
    client_id: clientId,
    original_lead_id: '',
    business_name: cleanBiz,
    primary_contact: {
      name: cleanOwner,
      phone: input.phone?.trim() || '',
      email: cleanEmail,
      role: 'Client Owner',
    },
    services: cleanServices,
    actual_mrr: retainer,
    setup_fee: 0,
    contract_start_date: nowIso.slice(0, 10),
    contract_length: 'Month-to-Month',
    status: 'Active',
    created_at: nowIso,
    handoff_brief: {
      business_information: cleanBiz,
      primary_contacts: `${cleanOwner} (${cleanEmail})`,
      services_purchased: cleanServices,
      pain_points: [],
      audit_summary: '',
      sales_conversation_summary: '',
      promises_made: [],
      objections_resolved: [],
      pricing: {
        actual_mrr: retainer,
        setup_fee: 0,
        contract: 'Month-to-Month',
      },
      contract_information: `Active monthly retainer of $${retainer.toLocaleString()}/mo`,
      recommended_onboarding_steps: [],
    },
    onboarding_checklist: [],
  };
  saveClients([newCrmClient, ...crmClients]);

  // Create primary Client Owner user with invite_token & optional btoa PIN hash
  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  const newUser: StoredPortalUser = {
    user_id: `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    client_id: clientId,
    name: cleanOwner,
    email: cleanEmail,
    role: 'Client Owner',
    status: 'Active',
    title: 'Owner / Primary Contact',
    phone: input.phone?.trim() || undefined,
    created_at: nowIso,
    invite_token: inviteToken,
    ...(input.pin?.trim() ? { pin_hash: encodeClientPin(input.pin) } : {}),
    notification_preferences: {
      email_notifications: true,
      portal_notifications: true,
      report_notifications: true,
      approval_notifications: true,
      service_updates: true,
    },
  };
  users.push(newUser);
  setStored(USERS_KEY, users);

  // Initialize selected retainer services cleanly
  if (cleanServices.length > 0) {
    const allServices = getStored<ClientServiceProgress[]>(SERVICES_KEY, []);
    const createdServices: ClientServiceProgress[] = cleanServices.map((srvName, idx) => ({
      service_id: `srv_${clientId}_${idx}_${Date.now()}`,
      client_id: clientId,
      service_name: srvName,
      category: 'Agency Retainer Service',
      status: 'Active',
      current_stage: 'Active Implementation',
      progress_pct: 15,
      completed_milestones: [
        {
          title: 'Portal Account Provisioned',
          completed: true,
          date: nowIso.slice(0, 10),
          description: `Activated ${srvName} workspace for ${cleanBiz}.`,
        },
      ],
      upcoming_milestones: [
        {
          title: 'Baseline Performance Benchmark',
          completed: false,
          date: new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10),
          description: 'Establish initial KPI benchmarks and campaign deliverables.',
        },
      ],
      latest_update: `${srvName} has been provisioned and assigned to your Marketing Charm Agency account team.`,
      agency_notes_for_client: 'Account onboarding and initial campaign preparation underway.',
      updated_at: nowIso,
    }));
    setStored(SERVICES_KEY, [...createdServices, ...allServices]);
  }

  // Initialize Billing Info cleanly without fake paid invoices
  const allBilling = getStored<ClientBillingInfo[]>(BILLING_KEY, []);
  const newBilling: ClientBillingInfo = {
    client_id: clientId,
    current_plan:
      cleanServices.length > 0 ? `${cleanServices.length} Active Retainer Services` : 'Custom Agency Plan',
    monthly_retainer: retainer,
    payment_status: 'Current - In Good Standing',
    next_billing_date: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
    invoices: [],
  };
  setStored(BILLING_KEY, [newBilling, ...allBilling.filter((b) => b.client_id !== clientId)]);

  // Record onboarding initialization
  logClientPortalActivity({
    client_id: clientId,
    user_id: 'agency_admin',
    user_name: 'Marketing Charm Agency',
    activity_type: 'Approval Submitted',
    resource_type: 'auth',
    resource_id: newUser.user_id,
    details: `Provisioned portal access for ${cleanBiz} (${cleanEmail})`,
  });

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const inviteUrl = `${origin}/client-portal?token=${inviteToken}`;

  return {
    client: orgRecord,
    user: newUser,
    invite_token: inviteToken,
    invite_url: inviteUrl,
  };
}

export function regenerateClientInviteToken(userId: string): string | null {
  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  const user = users.find((u) => u.user_id === userId);
  if (!user) return null;

  const newToken =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `inv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  user.invite_token = newToken;
  setStored(USERS_KEY, users);
  return newToken;
}

export function getInviteUrlForToken(token?: string | null): string | null {
  if (!token) return null;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/client-portal?token=${token}`;
}

// ==========================================================
// 2. AUTHENTICATION & SESSION MANAGEMENT (WITH EXPIRY)
// ==========================================================

export function clearClientPortalSession(): void {
  removeStored(SESSION_KEY);
  removeStored(CURRENT_SESSION_KEY);
}

export const clearCurrentClientPortalSession = clearClientPortalSession;

export function logoutClientPortal(): void {
  clearClientPortalSession();
}

function isSessionExpired(session: StoredPortalSession | null): boolean {
  if (!session) return true;
  if (!session.expires_at) return false;
  return new Date(session.expires_at).getTime() < Date.now();
}

export function getClientPortalSession(): StoredPortalSession | null {
  const primary = getStored<StoredPortalSession | null>(SESSION_KEY, null);
  const secondary = getStored<StoredPortalSession | null>(CURRENT_SESSION_KEY, null);
  const session = primary || secondary;

  if (!session) return null;
  if (isSessionExpired(session)) {
    clearClientPortalSession();
    return null;
  }
  return session;
}

export function getCurrentClientPortalSession(): StoredPortalSession | null {
  return getClientPortalSession();
}

export function setClientPortalSession(session: StoredPortalSession | null): void {
  if (!session) {
    clearClientPortalSession();
    return;
  }
  const withExpiry: StoredPortalSession = {
    ...session,
    expires_at: session.expires_at || new Date(Date.now() + SESSION_DURATION_MS).toISOString(),
  };
  setStored(SESSION_KEY, withExpiry);
  setStored(CURRENT_SESSION_KEY, withExpiry);
}

export function loginClientPortal(
  email: string,
  passwordOrPin?: string
): { success: boolean; session?: StoredPortalSession; error?: string } {
  purgeLegacyPrototypeSeeds();
  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  const cleanEmail = email.trim().toLowerCase();

  const user = users.find((u) => u.email.toLowerCase() === cleanEmail);
  if (!user) {
    return {
      success: false,
      error: "Your account isn't set up yet. Contact Marketing Charm Agency to request access.",
    };
  }

  if (user.status === 'Suspended' || isClientPortalAccessDisabled(user.client_id)) {
    return {
      success: false,
      error:
        'Portal access for this account has been temporarily suspended. Please contact Marketing Charm Agency support.',
    };
  }

  if (user.pin_hash && !verifyClientPin(passwordOrPin || '', user.pin_hash)) {
    return {
      success: false,
      error: 'Incorrect PIN or password. Please check your credentials and try again.',
    };
  }

  // Update last login (and optionally set PIN if client provided one on first sign-in without a hash)
  user.last_login = new Date().toISOString();
  user.status = 'Active';
  if (!user.pin_hash && passwordOrPin && passwordOrPin.trim()) {
    user.pin_hash = encodeClientPin(passwordOrPin);
  }
  setStored(USERS_KEY, users);

  logClientPortalActivity({
    client_id: user.client_id,
    user_id: user.user_id,
    user_name: user.name,
    activity_type: 'Login',
    resource_type: 'auth',
    resource_id: user.user_id,
    details: 'Signed in to MCA Client Portal.',
  });

  const clientBizName = getClientOrganizationName(user.client_id);

  const session: StoredPortalSession = {
    token: `sess_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
    user,
    client_business_name: clientBizName,
    is_agency_preview: false,
    expires_at: new Date(Date.now() + SESSION_DURATION_MS).toISOString(),
  };

  setClientPortalSession(session);
  return { success: true, session };
}

export function consumeInviteTokenLogin(
  token: string
): { success: boolean; session?: StoredPortalSession; user?: StoredPortalUser; error?: string } {
  purgeLegacyPrototypeSeeds();
  const cleanToken = token.trim();
  if (!cleanToken) {
    return { success: false, error: 'Invalid invite link token.' };
  }

  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  let matchedUser = users.find((u) => u.invite_token === cleanToken);

  if (!matchedUser) {
    // Check invitations registry in case a team member was invited via ClientInvitation
    const invitations = getStored<ClientInvitation[]>(INVITATIONS_KEY, []);
    const matchedInvite = invitations.find(
      (i) => i.token === cleanToken && i.status !== 'Revoked' && i.status !== 'Expired'
    );

    if (matchedInvite) {
      if (new Date(matchedInvite.expires_at).getTime() < Date.now()) {
        matchedInvite.status = 'Expired';
        setStored(INVITATIONS_KEY, invitations);
        return { success: false, error: 'This invitation link has expired. Contact Marketing Charm Agency.' };
      }

      matchedUser = users.find(
        (u) => u.client_id === matchedInvite.client_id && u.email.toLowerCase() === matchedInvite.email.toLowerCase()
      );

      if (!matchedUser) {
        matchedUser = {
          user_id: `usr_${Date.now()}`,
          client_id: matchedInvite.client_id,
          name: matchedInvite.name,
          email: matchedInvite.email,
          role: matchedInvite.role,
          status: 'Active',
          created_at: new Date().toISOString(),
          notification_preferences: {
            email_notifications: true,
            portal_notifications: true,
            report_notifications: true,
            approval_notifications: true,
            service_updates: true,
          },
        };
        users.push(matchedUser);
      }

      matchedInvite.status = 'Accepted';
      setStored(INVITATIONS_KEY, invitations);
    }
  }

  if (!matchedUser) {
    return {
      success: false,
      error: 'This invite link is invalid or has already been used. Contact Marketing Charm Agency for assistance.',
    };
  }

  if (matchedUser.status === 'Suspended' || isClientPortalAccessDisabled(matchedUser.client_id)) {
    return {
      success: false,
      error: 'Portal access for this organization has been suspended by Marketing Charm Agency.',
    };
  }

  matchedUser.last_login = new Date().toISOString();
  matchedUser.status = 'Active';
  matchedUser.invite_token = null;
  setStored(USERS_KEY, users);

  const clientBizName = getClientOrganizationName(matchedUser.client_id);

  const session: StoredPortalSession = {
    token: `sess_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
    user: matchedUser,
    client_business_name: clientBizName,
    is_agency_preview: false,
    expires_at: new Date(Date.now() + SESSION_DURATION_MS).toISOString(),
  };

  setClientPortalSession(session);

  logClientPortalActivity({
    client_id: matchedUser.client_id,
    user_id: matchedUser.user_id,
    user_name: matchedUser.name,
    activity_type: 'Login',
    resource_type: 'auth',
    resource_id: matchedUser.user_id,
    details: 'Authenticated cleanly via secure invite link.',
  });

  return { success: true, session, user: matchedUser };
}

export function loginAsAgencyPreview(clientId: string): StoredPortalSession {
  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  let user = users.find((u) => u.client_id === clientId && u.role === 'Client Owner') || users.find((u) => u.client_id === clientId);

  const org = getClientOrganizationDetails(clientId);
  const clientBizName = org?.business_name || getClientOrganizationName(clientId);

  if (!user) {
    user = {
      user_id: `usr_preview_${clientId}`,
      client_id: clientId,
      name: org?.owner_name || 'Client Owner',
      email: org?.owner_email || '',
      role: 'Client Owner',
      status: 'Active',
      title: 'Authorized Executive',
      last_login: new Date().toISOString(),
      created_at: new Date().toISOString(),
      notification_preferences: {
        email_notifications: true,
        portal_notifications: true,
        report_notifications: true,
        approval_notifications: true,
        service_updates: true,
      },
    };
  }

  const session: StoredPortalSession = {
    token: `preview_${Date.now()}`,
    user,
    client_business_name: clientBizName,
    is_agency_preview: true,
    expires_at: new Date(Date.now() + SESSION_DURATION_MS).toISOString(),
  };

  setClientPortalSession(session);
  return session;
}

export function createClientPortalSession(
  user: ClientPortalUser,
  isAgencyPreview: boolean = false
): StoredPortalSession {
  const bizName = getClientOrganizationName(user.client_id);
  const session: StoredPortalSession = {
    token: `sess_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
    user,
    client_business_name: bizName,
    is_agency_preview: isAgencyPreview,
    expires_at: new Date(Date.now() + SESSION_DURATION_MS).toISOString(),
  };
  setClientPortalSession(session);

  if (!isAgencyPreview) {
    const allUsers = getStored<StoredPortalUser[]>(USERS_KEY, []);
    const u = allUsers.find((item) => item.user_id === user.user_id);
    if (u) {
      u.last_login = new Date().toISOString();
      setStored(USERS_KEY, allUsers);
    }
  }

  logClientPortalActivity({
    client_id: user.client_id,
    user_id: user.user_id,
    user_name: user.name,
    activity_type: 'Login',
    resource_type: 'auth',
    resource_id: session.token,
    details: `${user.name} entered Client Experience Portal (${isAgencyPreview ? 'Agency Preview Mode' : 'Direct Client Access'})`,
  });

  return session;
}

// ==========================================================
// 3. ORGANIZATION DATA ISOLATION QUERIES
// ==========================================================

export function getClientUsers(clientId: string): StoredPortalUser[] {
  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  return users.filter((u) => u.client_id === clientId);
}

export function getClientServices(clientId: string): ClientServiceProgress[] {
  const services = getStored<ClientServiceProgress[]>(SERVICES_KEY, []);
  const filtered = services.filter((s) => s.client_id === clientId);
  if (filtered.length > 0) return filtered;

  const org = getClientOrganizationDetails(clientId);
  if (org && org.services.length > 0) {
    return org.services.map((name, i) => ({
      service_id: `srv_${clientId}_${i}`,
      client_id: clientId,
      service_name: name,
      category: 'Agency Retainer Service',
      status: 'Active',
      current_stage: 'Active Execution & Quality Assurance',
      progress_pct: 20,
      completed_milestones: [
        {
          title: 'Service Enrolled',
          completed: true,
          date: org.created_at.slice(0, 10),
          description: `Confirmed scope for ${name}.`,
        },
      ],
      upcoming_milestones: [
        {
          title: 'Performance Benchmark Review',
          completed: false,
          date: new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10),
          description: 'Review initial optimization metrics and campaign progress.',
        },
      ],
      latest_update: `${name} is actively managed by your Marketing Charm Agency account team.`,
      agency_notes_for_client: 'Dedicated agency oversight active.',
      updated_at: org.created_at || new Date().toISOString(),
    }));
  }
  return [];
}

export function getClientDeliverables(clientId: string): ClientDeliverable[] {
  const items = getStored<ClientDeliverable[]>(DELIVERABLES_KEY, []);
  return items.filter((d) => d.client_id === clientId);
}

export function getClientReports(clientId: string): ClientPerformanceReport[] {
  const items = getStored<ClientPerformanceReport[]>(REPORTS_KEY, []);
  return items.filter((r) => r.client_id === clientId);
}

export function getClientApprovals(clientId: string): ClientApproval[] {
  const items = getStored<ClientApproval[]>(APPROVALS_KEY, []);
  return items.filter((a) => a.client_id === clientId);
}

export function getClientRequests(clientId: string): ClientRequest[] {
  const items = getStored<ClientRequest[]>(REQUESTS_KEY, []);
  return items.filter((r) => r.client_id === clientId);
}

export function getClientDocuments(clientId: string): SharedDocument[] {
  const items = getStored<SharedDocument[]>(DOCUMENTS_KEY, []);
  return items.filter((d) => d.client_id === clientId && d.visibility !== 'Internal Only');
}

export function getAllClientDocumentsForAgency(clientId: string): SharedDocument[] {
  const items = getStored<SharedDocument[]>(DOCUMENTS_KEY, []);
  return items.filter((d) => d.client_id === clientId);
}

export function getClientMessages(clientId: string): StoredClientMessage[] {
  const items = getStored<StoredClientMessage[]>(MESSAGES_KEY, []);
  return items.filter((m) => m.client_id === clientId);
}

export function saveClientMessages(clientId: string, clientMessages: StoredClientMessage[]): void {
  const allMessages = getStored<StoredClientMessage[]>(MESSAGES_KEY, []);
  const otherMessages = allMessages.filter((m) => m.client_id !== clientId);
  setStored(MESSAGES_KEY, [...otherMessages, ...clientMessages]);
}

export function getClientOnboarding(clientId: string): ClientOnboardingProgress {
  const progressList = getStored<ClientOnboardingProgress[]>(ONBOARDING_KEY, []);
  const found = progressList.find((o) => o.client_id === clientId);

  const users = getClientUsers(clientId);
  const reports = getClientReports(clientId);
  const deliverables = getClientDeliverables(clientId);

  const defaultSteps = [
    {
      id: 'onb_account_created',
      title: 'Account Created',
      description: 'Client portal account provisioned and authenticated by authorized contact.',
      completed: users.length > 0,
      action_label: users.length > 0 ? 'Completed' : 'Pending',
      category: 'Setup',
    },
    {
      id: 'onb_first_report',
      title: 'First Report Published',
      description: 'First monthly performance digest published to your portal.',
      completed: reports.length > 0,
      action_label: reports.length > 0 ? 'Completed' : 'Pending',
      category: 'Reporting',
    },
    {
      id: 'onb_first_deliverable',
      title: 'First Deliverable Approved',
      description: 'Review and approve your first agency deliverable in the Deliverables tab.',
      completed: deliverables.some((d) => d.status === 'Approved'),
      action_label: deliverables.some((d) => d.status === 'Approved') ? 'Completed' : 'Pending',
      category: 'Deliverables',
    },
    {
      id: 'onb_team_member',
      title: 'Team Member Added',
      description: 'Invite a colleague or partner to collaborate inside your organization workspace.',
      completed: users.length > 1,
      action_label: users.length > 1 ? 'Completed' : 'Pending',
      category: 'Team Access',
    },
  ];

  const baseSteps = found && found.steps.length > 0 ? found.steps : defaultSteps;

  const syncedSteps = baseSteps.map((s) => {
    const titleLower = s.title.toLowerCase();
    let completed = s.completed;
    if (titleLower.includes('account created')) completed = true;
    else if (titleLower.includes('first report published')) completed = reports.length > 0;
    else if (titleLower.includes('first deliverable approved'))
      completed = deliverables.some((d) => d.status === 'Approved');
    else if (titleLower.includes('team member added')) completed = users.length > 1;

    return {
      ...s,
      completed,
      action_label: completed ? 'Completed' : 'Pending',
    };
  });

  return {
    client_id: clientId,
    current_step: syncedSteps.filter((s) => s.completed).length,
    total_steps: syncedSteps.length,
    steps: syncedSteps,
  };
}

export function getClientAccessRequests(clientId: string): ClientAccessRequest[] {
  const items = getStored<ClientAccessRequest[]>(ACCESS_KEY, []);
  return items.filter((a) => a.client_id === clientId);
}

export function getClientMeetings(clientId: string): ClientMeeting[] {
  const items = getStored<ClientMeeting[]>(MEETINGS_KEY, []);
  return items.filter((m) => m.client_id === clientId);
}

export function getClientBilling(clientId: string): ClientBillingInfo {
  const items = getStored<ClientBillingInfo[]>(BILLING_KEY, []);
  const found = items.find((b) => b.client_id === clientId);
  if (found) return found;

  const org = getClientOrganizationDetails(clientId);
  const mrr = org?.monthly_retainer || 0;
  const serviceCount = org?.services?.length || 0;

  return {
    client_id: clientId,
    current_plan:
      serviceCount > 0 ? `${serviceCount} Active Retainer Services` : 'Custom Agency Retainer',
    monthly_retainer: mrr,
    payment_status: 'Current - In Good Standing',
    next_billing_date: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
    invoices: [],
  };
}

export function getClientNotifications(clientId: string): ClientPortalNotification[] {
  const items = getStored<ClientPortalNotification[]>(NOTIFICATIONS_KEY, []);
  return items.filter((n) => n.client_id === clientId);
}

// ==========================================================
// 4. CLIENT MUTATIONS & WORKFLOW AUTOMATION
// ==========================================================

export function submitClientRequest(
  clientId: string,
  data: {
    category: ClientRequest['category'];
    subject: string;
    description: string;
    priority: ClientRequest['priority'];
    attachments?: Array<{ id: string; name: string; size: string }>;
  },
  user: ClientPortalUser
): ClientRequest {
  const allRequests = getStored<ClientRequest[]>(REQUESTS_KEY, []);
  const newReq: ClientRequest = {
    request_id: `req_${Date.now()}`,
    client_id: clientId,
    submitted_by: {
      user_id: user.user_id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
    category: data.category,
    subject: data.subject,
    description: data.description,
    priority: data.priority,
    status: 'Submitted',
    attachments: data.attachments || [],
    internal_task_id: `task_agency_${Date.now().toString().slice(-4)}`,
    agency_response: 'Request received and routed to your account operations team.',
    response_date: new Date().toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  allRequests.unshift(newReq);
  setStored(REQUESTS_KEY, allRequests);

  const clients = getClients();
  const client = clients.find((c) => c.client_id === clientId);
  if (client?.original_lead_id) {
    addActivity({
      id: `act_${Date.now()}`,
      lead_id: client.original_lead_id,
      type: 'note_added',
      activity_type: 'note_added',
      channel: 'NOTE',
      title: `Client Request Submitted: ${data.subject}`,
      description: `Client ${user.name} (${user.role}) submitted a ${data.priority} priority ${data.category}: "${data.description}". Created internal task #${newReq.internal_task_id}.`,
      timestamp: new Date().toISOString(),
      author: user.name,
    });
  }

  logClientPortalActivity({
    client_id: clientId,
    user_id: user.user_id,
    user_name: user.name,
    activity_type: 'Request Created',
    resource_type: 'request',
    resource_id: newReq.request_id,
    details: `Submitted ${data.category}: "${data.subject}"`,
  });

  createPortalNotification({
    client_id: clientId,
    title: 'Request Submitted to Agency',
    message: `Your request "${data.subject}" has been assigned to operations for review.`,
    type: 'request',
    link_tab: 'requests',
  });

  return newReq;
}

export function respondToClientApproval(
  approvalId: string,
  action: 'Approve' | 'Request Changes' | 'Reject',
  user: ClientPortalUser,
  feedbackNote?: string
): ClientApproval | undefined {
  const allApprovals = getStored<ClientApproval[]>(APPROVALS_KEY, []);
  const index = allApprovals.findIndex((a) => a.approval_id === approvalId);
  if (index < 0) return undefined;

  const current = allApprovals[index];
  const newStatus =
    action === 'Approve'
      ? 'Approved'
      : action === 'Request Changes'
      ? 'Changes Requested'
      : 'Rejected';

  const historyEntry: ApprovalHistoryEntry = {
    action: action === 'Approve' ? 'Approved' : action === 'Request Changes' ? 'Changes Requested' : 'Rejected',
    timestamp: new Date().toISOString(),
    user_name: user.name,
    user_role: user.role,
    note: feedbackNote || `Client ${action.toLowerCase()}d this item.`,
  };

  const updated: ClientApproval = {
    ...current,
    status: newStatus,
    responded_at: new Date().toISOString(),
    responded_by: {
      user_id: user.user_id,
      name: user.name,
      email: user.email,
    },
    client_feedback: feedbackNote || current.client_feedback,
    history: [historyEntry, ...current.history],
  };

  allApprovals[index] = updated;
  setStored(APPROVALS_KEY, allApprovals);

  logClientPortalActivity({
    client_id: current.client_id,
    user_id: user.user_id,
    user_name: user.name,
    activity_type: 'Approval Submitted',
    resource_type: 'approval',
    resource_id: approvalId,
    details: `${action}d: "${current.title}". Note: ${feedbackNote || 'None'}`,
  });

  const clients = getClients();
  const client = clients.find((c) => c.client_id === current.client_id);
  if (client?.original_lead_id) {
    addActivity({
      id: `act_${Date.now()}`,
      lead_id: client.original_lead_id,
      type: 'note_added',
      activity_type: 'note_added',
      channel: 'NOTE',
      title: `Client Approval ${newStatus}: ${current.title}`,
      description: `${user.name} has ${action.toLowerCase()}d "${current.title}". Feedback: ${feedbackNote || 'No feedback notes provided.'}`,
      timestamp: new Date().toISOString(),
      author: user.name,
    });
  }

  return updated;
}

export function sendClientMessage(
  clientId: string,
  user: ClientPortalUser,
  data: {
    category: ClientMessage['category'];
    content: string;
    subject?: string;
    thread_id?: string;
  }
): StoredClientMessage {
  const clientMessages = getClientMessages(clientId);
  const newMsg: StoredClientMessage = {
    message_id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    client_id: clientId,
    thread_id: data.thread_id || `thread_${clientId}`,
    sender_type: 'client',
    sender_name: user.name,
    sender_email: user.email,
    sender_role: user.role,
    category: data.category,
    subject: data.subject || 'Message from Client',
    content: data.content.trim(),
    read_by_client: true,
    read_by_agency: false,
    is_read: false,
    created_at: new Date().toISOString(),
  };

  saveClientMessages(clientId, [...clientMessages, newMsg]);

  logClientPortalActivity({
    client_id: clientId,
    user_id: user.user_id,
    user_name: user.name,
    activity_type: 'Message Sent',
    resource_type: 'message',
    resource_id: newMsg.message_id,
    details: `Sent ${data.category} message: "${data.content.slice(0, 80)}"`,
  });

  return newMsg;
}

export function sendAgencyMessage(
  clientId: string,
  data: {
    sender_name?: string;
    sender_email?: string;
    sender_role?: string;
    category: ClientMessage['category'];
    subject?: string;
    content: string;
    thread_id?: string;
  }
): StoredClientMessage {
  const clientMessages = getClientMessages(clientId);
  const newMsg: StoredClientMessage = {
    message_id: `msg_agency_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    client_id: clientId,
    thread_id: data.thread_id || `thread_${clientId}`,
    sender_type: 'agency',
    sender_name: data.sender_name || 'Marketing Charm Agency',
    sender_email: data.sender_email || 'support@marketingcharmagency.com',
    sender_role: data.sender_role || 'Account Manager',
    category: data.category,
    subject: data.subject || 'Account Update',
    content: data.content.trim(),
    read_by_client: false,
    read_by_agency: true,
    is_read: false,
    created_at: new Date().toISOString(),
  };

  saveClientMessages(clientId, [...clientMessages, newMsg]);

  createPortalNotification({
    client_id: clientId,
    title: 'New Message from Your Account Manager',
    message: data.content.trim().slice(0, 100),
    type: 'message',
    link_tab: 'messages',
  });

  logClientPortalActivity({
    client_id: clientId,
    user_id: 'agency_admin',
    user_name: newMsg.sender_name,
    activity_type: 'Message Sent',
    resource_type: 'message',
    resource_id: newMsg.message_id,
    details: `Agency sent reply in ${data.category}: "${data.content.slice(0, 80)}"`,
  });

  return newMsg;
}

export function markClientMessagesRead(clientId: string, reader: 'client' | 'agency'): void {
  const clientMessages = getClientMessages(clientId);
  if (clientMessages.length === 0) return;

  const updated = clientMessages.map((m) => {
    if (reader === 'client' && m.sender_type === 'agency') {
      return { ...m, read_by_client: true, is_read: true };
    }
    if (reader === 'agency' && m.sender_type === 'client') {
      return { ...m, read_by_agency: true, is_read: true };
    }
    return m;
  });
  saveClientMessages(clientId, updated);
}

export function addDeliverableComment(
  deliverableId: string,
  user: ClientPortalUser,
  message: string
): ClientDeliverable | undefined {
  const allDeliverables = getStored<ClientDeliverable[]>(DELIVERABLES_KEY, []);
  const item = allDeliverables.find((d) => d.deliverable_id === deliverableId);
  if (!item) return undefined;

  const newComment: DeliverableComment = {
    id: `com_${Date.now()}`,
    author_name: user.name,
    author_role: 'Client',
    message,
    timestamp: new Date().toISOString(),
  };

  item.comments.push(newComment);
  setStored(DELIVERABLES_KEY, allDeliverables);
  return item;
}

export function updateDeliverableStatus(
  deliverableId: string,
  newStatus: ClientDeliverable['status'],
  user: ClientPortalUser
): ClientDeliverable | undefined {
  const allDeliverables = getStored<ClientDeliverable[]>(DELIVERABLES_KEY, []);
  const item = allDeliverables.find((d) => d.deliverable_id === deliverableId);
  if (!item) return undefined;

  item.status = newStatus;
  setStored(DELIVERABLES_KEY, allDeliverables);

  logClientPortalActivity({
    client_id: item.client_id,
    user_id: user.user_id,
    user_name: user.name,
    activity_type: 'Approval Submitted',
    resource_type: 'deliverable' as any,
    resource_id: deliverableId,
    details: `Changed status to "${newStatus}" for ${item.title}`,
  });

  return item;
}

export function toggleOnboardingStep(
  clientId: string,
  stepId: string
): ClientOnboardingProgress | undefined {
  const allProgress = getStored<ClientOnboardingProgress[]>(ONBOARDING_KEY, []);
  let prog = allProgress.find((p) => p.client_id === clientId);
  if (!prog) {
    prog = getClientOnboarding(clientId);
    allProgress.push(prog);
  }

  const step = prog.steps.find((s) => s.id === stepId);
  if (step) {
    step.completed = !step.completed;
    step.action_label = step.completed ? 'Completed' : 'Pending';
  }

  prog.current_step = prog.steps.filter((s) => s.completed).length;
  setStored(ONBOARDING_KEY, allProgress);
  return prog;
}

export function logClientPortalActivity(
  activity: Omit<ClientPortalActivity, 'activity_id' | 'created_at'>
): void {
  const activities = getStored<ClientPortalActivity[]>(ACTIVITIES_KEY, []);
  const newActivity: ClientPortalActivity = {
    ...activity,
    activity_id: `act_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    created_at: new Date().toISOString(),
  };
  activities.unshift(newActivity);
  if (activities.length > 300) activities.length = 300;
  setStored(ACTIVITIES_KEY, activities);
}

export function getClientPortalActivities(clientId?: string): ClientPortalActivity[] {
  const activities = getStored<ClientPortalActivity[]>(ACTIVITIES_KEY, []);
  if (!clientId) return activities;
  return activities.filter((a) => a.client_id === clientId);
}

export function createPortalNotification(
  notification: Omit<ClientPortalNotification, 'notification_id' | 'read' | 'created_at'>
): void {
  const notifications = getStored<ClientPortalNotification[]>(NOTIFICATIONS_KEY, []);
  const newNotif: ClientPortalNotification = {
    ...notification,
    notification_id: `notif_${Date.now()}`,
    read: false,
    created_at: new Date().toISOString(),
  };
  notifications.unshift(newNotif);
  setStored(NOTIFICATIONS_KEY, notifications);
}

export function markNotificationRead(notificationId: string): void {
  const notifications = getStored<ClientPortalNotification[]>(NOTIFICATIONS_KEY, []);
  const notif = notifications.find((n) => n.notification_id === notificationId);
  if (notif) {
    notif.read = true;
    setStored(NOTIFICATIONS_KEY, notifications);
  }
}

export function markAllNotificationsRead(clientId: string): void {
  const notifications = getStored<ClientPortalNotification[]>(NOTIFICATIONS_KEY, []);
  notifications.forEach((n) => {
    if (n.client_id === clientId) n.read = true;
  });
  setStored(NOTIFICATIONS_KEY, notifications);
}

export function updateClientUserPreferences(
  userId: string,
  preferences: ClientPortalUser['notification_preferences']
): StoredPortalUser | undefined {
  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  const idx = users.findIndex((u) => u.user_id === userId);
  if (idx < 0) return undefined;

  users[idx] = {
    ...users[idx],
    notification_preferences: preferences,
  };
  setStored(USERS_KEY, users);

  const session = getClientPortalSession();
  if (session && session.user.user_id === userId) {
    setClientPortalSession({
      ...session,
      user: users[idx],
    });
  }

  return users[idx];
}

// ==========================================================
// 5. INVITATIONS & TEAM MANAGEMENT
// ==========================================================

export function createClientInvitation(
  clientId: string,
  businessName: string,
  name: string,
  email: string,
  role: ClientUserRole
): ClientInvitation {
  const invitations = getStored<ClientInvitation[]>(INVITATIONS_KEY, []);
  const token =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `inv_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;

  const newInv: ClientInvitation = {
    invitation_id: `inv_${Date.now()}`,
    client_id: clientId,
    client_business_name: businessName,
    email: email.trim().toLowerCase(),
    name: name.trim(),
    role,
    token,
    status: 'Pending',
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
  };

  invitations.unshift(newInv);
  setStored(INVITATIONS_KEY, invitations);

  // Attach token to matching user record if present
  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  const matchedUser = users.find(
    (u) => u.client_id === clientId && u.email.toLowerCase() === newInv.email
  );
  if (matchedUser && !matchedUser.invite_token) {
    matchedUser.invite_token = token;
    setStored(USERS_KEY, users);
  }

  return newInv;
}

export function getClientInvitations(clientId: string): ClientInvitation[] {
  const invitations = getStored<ClientInvitation[]>(INVITATIONS_KEY, []);
  return invitations.filter((i) => i.client_id === clientId);
}

export function revokeInvitation(invitationId: string): void {
  const invitations = getStored<ClientInvitation[]>(INVITATIONS_KEY, []);
  const inv = invitations.find((i) => i.invitation_id === invitationId);
  if (inv) {
    inv.status = 'Revoked';
    setStored(INVITATIONS_KEY, invitations);
  }
}

export function addClientUser(
  user: Omit<StoredPortalUser, 'user_id' | 'created_at'>
): StoredPortalUser {
  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  const inviteToken =
    user.invite_token !== undefined
      ? user.invite_token
      : typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `inv_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;

  const newUser: StoredPortalUser = {
    ...user,
    user_id: `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    created_at: new Date().toISOString(),
    invite_token: inviteToken,
  };
  users.push(newUser);
  setStored(USERS_KEY, users);
  return newUser;
}

export function removeClientUser(userId: string): void {
  const users = getStored<StoredPortalUser[]>(USERS_KEY, []);
  const filtered = users.filter((u) => u.user_id !== userId);
  setStored(USERS_KEY, filtered);
}

// ==========================================================
// 6. CONTENT SHARING, REPORTS & DELIVERABLES MANAGEMENT
// ==========================================================

export function updateDocumentSharing(
  documentId: string,
  visibility: SharedDocument['visibility']
): SharedDocument | undefined {
  const docs = getStored<SharedDocument[]>(DOCUMENTS_KEY, []);
  const doc = docs.find((d) => d.document_id === documentId);
  if (doc) {
    doc.visibility = visibility;
    setStored(DOCUMENTS_KEY, docs);
  }
  return doc;
}

export function addSharedDocument(
  doc: Omit<SharedDocument, 'document_id' | 'download_count' | 'shared_at'>
): SharedDocument {
  const docs = getStored<SharedDocument[]>(DOCUMENTS_KEY, []);
  const newDoc: SharedDocument = {
    ...doc,
    document_id: `doc_${Date.now()}`,
    download_count: 0,
    shared_at: new Date().toISOString(),
  };
  docs.unshift(newDoc);
  setStored(DOCUMENTS_KEY, docs);
  return newDoc;
}

export function publishClientReport(
  clientId: string,
  data: {
    title: string;
    period: string;
    report_type?: ClientPerformanceReport['report_type'];
    executive_summary: string;
    calls_generated: number;
    calls_change_pct?: number;
    qualified_inquiries: number;
    inquiries_change_pct?: number;
    website_traffic: number;
    traffic_change_pct?: number;
    impressions: number;
    impressions_change_pct?: number;
    google_maps_views?: number;
    maps_change_pct?: number;
    avg_search_position?: number;
    highlights?: string[];
    work_completed?: string[];
    next_month_plan?: string[];
  }
): ClientPerformanceReport {
  const reports = getStored<ClientPerformanceReport[]>(REPORTS_KEY, []);
  const newReport: ClientPerformanceReport = {
    report_id: `rep_${Date.now()}`,
    client_id: clientId,
    title: data.title.trim(),
    report_type: data.report_type || 'Monthly Report',
    period: data.period.trim(),
    created_at: new Date().toISOString(),
    status: 'Published',
    executive_summary: data.executive_summary.trim(),
    highlights:
      data.highlights && data.highlights.length > 0
        ? data.highlights
        : [
            `Generated ${data.calls_generated} direct phone calls and ${data.qualified_inquiries} qualified inquiries`,
          ],
    work_completed:
      data.work_completed && data.work_completed.length > 0
        ? data.work_completed
        : ['Completed scheduled monthly campaign optimization and local search updates'],
    metrics: {
      impressions: {
        value: Number(data.impressions) || 0,
        change_pct: Number(data.impressions_change_pct) || 0,
      },
      website_traffic: {
        value: Number(data.website_traffic) || 0,
        change_pct: Number(data.traffic_change_pct) || 0,
      },
      qualified_inquiries: {
        value: Number(data.qualified_inquiries) || 0,
        change_pct: Number(data.inquiries_change_pct) || 0,
      },
      calls_generated: {
        value: Number(data.calls_generated) || 0,
        change_pct: Number(data.calls_change_pct) || 0,
      },
      google_maps_views: {
        value: Number(data.google_maps_views) || 0,
        change_pct: Number(data.maps_change_pct) || 0,
      },
      avg_search_position: {
        value: Number(data.avg_search_position) || 3,
        change_pct: 0,
      },
    },
    insights: ['Performance metrics synced and verified by your Marketing Charm Agency team.'],
    challenges: [],
    recommendations: [],
    next_month_plan:
      data.next_month_plan && data.next_month_plan.length > 0
        ? data.next_month_plan
        : ['Continue local keyword expansion and conversion optimization'],
  };

  reports.unshift(newReport);
  setStored(REPORTS_KEY, reports);

  createPortalNotification({
    client_id: clientId,
    title: `New Performance Report: ${newReport.period}`,
    message: `Your ${newReport.period} performance report has been published.`,
    type: 'report',
    link_tab: 'reports',
  });

  logClientPortalActivity({
    client_id: clientId,
    user_id: 'agency_admin',
    user_name: 'Agency Operations Lead',
    activity_type: 'Report Viewed',
    resource_type: 'report',
    resource_id: newReport.report_id,
    details: `Published performance report "${newReport.title}" (${newReport.period})`,
  });

  return newReport;
}

export function createClientDeliverable(
  clientId: string,
  data: {
    title: string;
    service_name: string;
    summary: string;
    status?: ClientDeliverable['status'];
    file_type?: string;
    file_size?: string;
    file_url?: string;
  }
): ClientDeliverable {
  const deliverables = getStored<ClientDeliverable[]>(DELIVERABLES_KEY, []);
  const newDeliverable: ClientDeliverable = {
    deliverable_id: `del_${Date.now()}`,
    client_id: clientId,
    title: data.title.trim(),
    service_name: data.service_name.trim() || 'Agency Retainer Service',
    status: data.status || 'Ready for Review',
    date: new Date().toISOString().slice(0, 10),
    file_url: data.file_url?.trim() || undefined,
    file_type: data.file_type?.trim() || 'PDF',
    file_size: data.file_size?.trim() || '1.8 MB',
    summary: data.summary.trim(),
    comments: [],
  };

  deliverables.unshift(newDeliverable);
  setStored(DELIVERABLES_KEY, deliverables);

  createPortalNotification({
    client_id: clientId,
    title: `New Deliverable Ready: ${newDeliverable.title}`,
    message: `A new deliverable under ${newDeliverable.service_name} has been uploaded.`,
    type: 'deliverable',
    link_tab: 'deliverables',
  });

  return newDeliverable;
}

// ==========================================================
// 7. CLIENT PORTAL ANALYTICS FOR INTERNAL AGENCY
// ==========================================================

export function getClientPortalAnalytics(clientId: string): ClientPortalAnalytics {
  const org = getClientOrganizationDetails(clientId);
  const activities = getClientPortalActivities(clientId);
  const users = getClientUsers(clientId);
  const requests = getClientRequests(clientId);
  const approvals = getClientApprovals(clientId);

  const totalLogins = activities.filter((a) => a.activity_type === 'Login').length;
  const reportsViewed = activities.filter((a) => a.activity_type === 'Report Viewed').length;
  const docsDownloaded = activities.filter(
    (a) => a.activity_type === 'File Downloaded' || a.activity_type === 'Document Viewed'
  ).length;
  const openRequests = requests.filter((r) => r.status !== 'Completed' && r.status !== 'Closed').length;
  const pendingApprovals = approvals.filter((a) => a.status === 'Pending').length;

  const lastLogin = users.reduce((latest, u) => {
    if (!u.last_login) return latest;
    if (!latest || new Date(u.last_login) > new Date(latest)) return u.last_login;
    return latest;
  }, undefined as string | undefined);

  let engagement: 'High' | 'Moderate' | 'Low' = 'Moderate';
  if (totalLogins > 8 || reportsViewed > 3) engagement = 'High';
  else if (totalLogins === 0) engagement = 'Low';

  return {
    client_id: clientId,
    business_name: org?.business_name || getClientOrganizationName(clientId),
    total_logins: totalLogins,
    last_login_at: lastLogin,
    reports_viewed_count: reportsViewed,
    documents_downloaded_count: docsDownloaded,
    open_requests_count: openRequests,
    pending_approvals_count: pendingApprovals,
    engagement_level: engagement,
  };
}

// ==========================================================
// 8. AI REPORT EXPLANATION (CLIENT-SAFE CONTEXT)
// ==========================================================

export async function askSophiaAboutReport(
  report: ClientPerformanceReport,
  question: string,
  businessName: string
): Promise<string> {
  try {
    const response = await authFetch('/api/client-portal/sophia-explain', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        business_name: businessName,
        report_period: report.period,
        executive_summary: report.executive_summary,
        highlights: report.highlights,
        work_completed: report.work_completed,
        metrics: report.metrics,
        next_month_plan: report.next_month_plan,
        question,
      }),
    });

    if (response.ok) {
      const data = await response.json();
      if (data.explanation) {
        return data.explanation;
      }
    }
  } catch {
    console.warn('Backend Sophia explanation endpoint unavailable, using deterministic report summary.');
  }

  const q = question.toLowerCase();
  if (q.includes('improve') || q.includes('better') || q.includes('grow') || q.includes('inquir')) {
    return `In ${report.period}, qualified inbound inquiries changed by ${report.metrics.qualified_inquiries.change_pct >= 0 ? '+' : ''}${report.metrics.qualified_inquiries.change_pct}%, with direct phone calls reaching ${report.metrics.calls_generated.value.toLocaleString()}. This reflects active local search optimization and campaign refinements for ${businessName}.`;
  }
  if (q.includes('traffic') || q.includes('visitors') || q.includes('click')) {
    return `Website traffic reached ${report.metrics.website_traffic.value.toLocaleString()} visitors (${report.metrics.website_traffic.change_pct >= 0 ? '+' : ''}${report.metrics.website_traffic.change_pct}%) from prospective customers searching for ${businessName}'s core services.`;
  }
  if (q.includes('next') || q.includes('working on') || q.includes('future') || q.includes('plan')) {
    return `Our priority for the upcoming cycle includes: ${report.next_month_plan.join('; ') || 'continuing local visibility and conversion improvements'}.`;
  }
  if (q.includes('challenge') || q.includes('issue') || q.includes('drop')) {
    return report.challenges.length > 0
      ? `The key challenge addressed for ${report.period} was: "${report.challenges[0]}".`
      : `No critical campaign blockers were recorded during ${report.period}.`;
  }

  return `Based on ${businessName}'s ${report.period} report, your campaigns generated ${report.metrics.calls_generated.value.toLocaleString()} direct telephone calls and ${report.metrics.impressions.value.toLocaleString()} total impressions. Contact your account manager if you would like a detailed walkthrough.`;
}

// ==========================================================
// 9. INTERNAL AGENCY PORTAL ADMINISTRATION CONTROLS
// ==========================================================

export function isClientPortalAccessDisabled(clientId: string): boolean {
  const disabledList = getStored<string[]>(ACCESS_DISABLED_KEY, []);
  return disabledList.includes(clientId);
}

export function toggleClientPortalAccess(clientId: string, disabled: boolean): boolean {
  const disabledList = getStored<string[]>(ACCESS_DISABLED_KEY, []);
  const updatedList = disabled
    ? Array.from(new Set([...disabledList, clientId]))
    : disabledList.filter((id) => id !== clientId);

  setStored(ACCESS_DISABLED_KEY, updatedList);

  logClientPortalActivity({
    client_id: clientId,
    user_id: 'agency_admin',
    user_name: 'Agency Operations Admin',
    activity_type: 'Approval Submitted',
    resource_type: 'auth',
    resource_id: clientId,
    details: disabled
      ? 'Portal access was disabled by agency operations'
      : 'Portal access was enabled by agency operations',
  });

  return disabled;
}

export function updateClientRequestStatus(
  requestId: string,
  newStatus: ClientRequest['status'],
  agencyResponse?: string,
  internalTaskId?: string
): ClientRequest | undefined {
  const allRequests = getStored<ClientRequest[]>(REQUESTS_KEY, []);
  const req = allRequests.find((r) => r.request_id === requestId);
  if (!req) return undefined;

  req.status = newStatus;
  req.updated_at = new Date().toISOString();
  if (agencyResponse) {
    req.agency_response = agencyResponse;
    req.response_date = new Date().toISOString();
  }
  if (internalTaskId) {
    req.internal_task_id = internalTaskId;
  }

  setStored(REQUESTS_KEY, allRequests);

  createPortalNotification({
    client_id: req.client_id,
    title: `Request Status: ${newStatus}`,
    message: `Your request "${req.subject}" has been updated to "${newStatus}".`,
    type: 'request',
    link_tab: 'requests',
  });

  logClientPortalActivity({
    client_id: req.client_id,
    user_id: 'agency_admin',
    user_name: 'Agency Operations Lead',
    activity_type: 'Request Created',
    resource_type: 'request',
    resource_id: requestId,
    details: `Agency marked request as "${newStatus}". Response: ${agencyResponse || 'None'}`,
  });

  return req;
}

export function createAgencyClientApproval(
  clientId: string,
  data: {
    title: string;
    category: ClientApproval['category'];
    description: string;
    supporting_links?: string[];
    deadline?: string;
  }
): ClientApproval {
  const allApprovals = getStored<ClientApproval[]>(APPROVALS_KEY, []);
  const newApproval: ClientApproval = {
    approval_id: `appr_${Date.now()}`,
    client_id: clientId,
    title: data.title,
    category: data.category,
    description: data.description,
    status: 'Pending',
    requested_at: new Date().toISOString(),
    supporting_info: data.supporting_links?.join(', '),
    history: [
      {
        action: 'Requested',
        timestamp: new Date().toISOString(),
        user_name: 'Marketing Charm Agency Operations',
        user_role: 'Agency Project Lead',
        note: data.deadline
          ? `Submitted item for client review and sign-off (target: ${data.deadline}).`
          : 'Submitted item for client review and sign-off.',
      },
    ],
  };

  allApprovals.unshift(newApproval);
  setStored(APPROVALS_KEY, allApprovals);

  createPortalNotification({
    client_id: clientId,
    title: `New Approval Required: ${data.title}`,
    message: `Your sign-off is requested on "${data.title}".`,
    type: 'approval',
    link_tab: 'approvals',
  });

  logClientPortalActivity({
    client_id: clientId,
    user_id: 'agency_admin',
    user_name: 'Agency Lead',
    activity_type: 'Approval Submitted',
    resource_type: 'approval',
    resource_id: newApproval.approval_id,
    details: `Agency created approval item: "${data.title}" (${data.category})`,
  });

  return newApproval;
}

export function getAllClientRequests(): ClientRequest[] {
  return getStored<ClientRequest[]>(REQUESTS_KEY, []);
}

export function getAllClientApprovals(): ClientApproval[] {
  return getStored<ClientApproval[]>(APPROVALS_KEY, []);
}

export function getAllPortalActivities(): ClientPortalActivity[] {
  return getStored<ClientPortalActivity[]>(ACTIVITIES_KEY, []);
}
