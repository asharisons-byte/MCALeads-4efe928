import { normalizeAppRole } from '../utils/roleUtils.js';

export interface InMemorySmsRepositoryRefs {
  leads: any[];
  orphanSms: any[];
}

let inMemorySmsRefsProvider: (() => InMemorySmsRepositoryRefs) | null = null;

export function registerInMemorySmsRepositoryRefsProvider(
  provider: () => InMemorySmsRepositoryRefs
): void {
  inMemorySmsRefsProvider = provider;
}

export function getInMemorySmsRepositoryRefs(): InMemorySmsRepositoryRefs {
  if (inMemorySmsRefsProvider) {
    return inMemorySmsRefsProvider();
  }
  return { leads: [], orphanSms: [] };
}

export function normalizePhoneDigits(phone?: string | null): string {
  return String(phone || '').replace(/\D/g, '');
}

export function getPhoneLast10(phone?: string | null): string | null {
  const digits = normalizePhoneDigits(phone);
  return digits.length >= 10 ? digits.slice(-10) : null;
}

const RESTRICTED_SALES_ROLES = new Set(['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST']);

export function isRestrictedSalesRole(role?: string | null): boolean {
  if (!role) return false;
  const normalized = normalizeAppRole(role) || role;
  return RESTRICTED_SALES_ROLES.has(normalized);
}

export function canUserAccessLead(
  dbUser: { id: number; role: string; organizationId?: number | null },
  lead: { assignedUserId?: number | null; organizationId?: number | null; deletedAt?: any }
): boolean {
  if (!lead || lead.deletedAt) return false;
  const userOrgId = dbUser.organizationId != null ? Number(dbUser.organizationId) : 1;
  const leadOrgId = lead.organizationId != null ? Number(lead.organizationId) : 1;
  if (userOrgId !== leadOrgId) {
    return false;
  }
  if (isRestrictedSalesRole(dbUser.role)) {
    return Number(lead.assignedUserId) === Number(dbUser.id);
  }
  return true;
}
