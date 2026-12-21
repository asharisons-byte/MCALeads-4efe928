/**
 * Audit log for sensitive actions (Sprint 2, MCA-010).
 *
 * Org-scoped, append-only records answering who did what, when, from
 * where, with what outcome. Denied/blocked attempts are recorded too
 * (outcome='denied' + reason) — e.g. consent/compliance gate blocks.
 * Audit writes must never break the primary action: failures are logged
 * to console and swallowed, except they are never silently faked.
 */
import { formatSmsPersistErrorForLog } from './smsPersist.js';

export type AuditOutcome = 'success' | 'denied' | 'failed' | 'error';

export interface AuditEntry {
  organizationId: number;
  userId?: number | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  action: string; // auth.login | lead.export | lead.delete | sms.send | ai_call.start | role.change | integration.change | consent.record | campaign.pause ...
  resourceType: string;
  resourceId: string;
  outcome?: AuditOutcome;
  reason?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  previousData?: unknown;
  newData?: unknown;
}

export interface AuditStore {
  record(entry: AuditEntry): Promise<void>;
  list(
    organizationId: number,
    opts?: { action?: string; resourceType?: string; resourceId?: string; limit?: number; offset?: number }
  ): Promise<{ entries: Array<AuditEntry & { id: number; createdAt: Date }>; total: number }>;
}

export class InMemoryAuditStore implements AuditStore {
  private entries: Array<AuditEntry & { id: number; createdAt: Date }> = [];
  private nextId = 1;

  async record(entry: AuditEntry) {
    this.entries.push({ ...entry, outcome: entry.outcome ?? 'success', id: this.nextId++, createdAt: new Date() });
  }

  async list(organizationId: number, opts: { action?: string; resourceType?: string; resourceId?: string; limit?: number; offset?: number } = {}) {
    const filtered = this.entries
      .filter(
        (e) =>
          e.organizationId === organizationId &&
          (!opts.action || e.action === opts.action) &&
          (!opts.resourceType || e.resourceType === opts.resourceType) &&
          (!opts.resourceId || e.resourceId === opts.resourceId)
      )
      .sort((a, b) => b.id - a.id);
    const offset = opts.offset ?? 0;
    const limit = Math.min(opts.limit ?? 100, 500);
    return { entries: filtered.slice(offset, offset + limit), total: filtered.length };
  }
}

/** Fire-and-forget wrapper: audit failure never breaks the action. */
export async function recordAudit(store: AuditStore, entry: AuditEntry): Promise<void> {
  try {
    await store.record(entry);
  } catch (err: any) {
    console.error('[audit] failed to record', entry.action, formatSmsPersistErrorForLog(err));
  }
}

/** Extract actor context from an authenticated Express request. */
export function auditActorFromRequest(req: any): {
  userId: number | null;
  actorEmail: string | null;
  actorRole: string | null;
  ip: string | null;
  userAgent: string | null;
} {
  const user = req?.dbUser || req?.user || {};
  return {
    userId: user.id != null ? Number(user.id) : null,
    actorEmail: user.email || null,
    actorRole: user.role || null,
    ip: req?.ip || req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || null,
    userAgent: req?.headers?.['user-agent'] || null,
  };
}
