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
  if (dbUser.organizationId == null) return false;
  const userOrgId = Number(dbUser.organizationId);
  if (!Number.isInteger(userOrgId) || userOrgId <= 0) return false;
  // Legacy leads with no organisation predate multi-tenancy and belong to org 1 only.
  const leadOrgId = lead.organizationId != null ? Number(lead.organizationId) : 1;
  if (userOrgId !== leadOrgId) {
    return false;
  }
  if (isRestrictedSalesRole(dbUser.role)) {
    return Number(lead.assignedUserId) === Number(dbUser.id);
  }
  return true;
}


// --- Pure SMS/date/id helpers (moved from repository.ts, MCA-059) ---
export function isFailedSmsStatus(status?: string | null): boolean {
  const norm = String(status || '').trim().toUpperCase();
  return (
    norm === 'FAILED' ||
    norm === 'TIMEOUT' ||
    norm === 'ERROR' ||
    norm === 'UNDELIVERED' ||
    norm === 'DELIVERY_FAILED' ||
    norm === 'SENDING_FAILED' ||
    norm === 'REJECTED' ||
    norm === 'CANCELLED' ||
    norm === 'BLOCKED'
  );
}

export function isQualifiedSmsContact(msg?: { direction?: string | null; status?: string | null }): boolean {
  if (!msg) return false;
  const dir = String(msg.direction || '').trim().toLowerCase();
  const st = String(msg.status || '').trim().toUpperCase();
  if (dir === 'outbound' || !dir) {
    return !isFailedSmsStatus(st);
  }
  if (dir === 'inbound') {
    return st !== 'OPTED_OUT' && !isFailedSmsStatus(st);
  }
  return false;
}

export function isSafePgInt(value: string | number | null | undefined): boolean {
  const str = String(value ?? '').trim();
  if (!/^\d+$/.test(str)) return false;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 && num <= 2147483647;
}

export function parseDateSafe(val: any): Date | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return isNaN(d.getTime()) ? null : d;
}
