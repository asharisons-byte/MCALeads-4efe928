/**
 * Help centre / system status / support tickets
 * (Sprint 6 batch C, MCA-054).
 *
 * - Help articles + changelog: static content in helpContent.ts,
 *   searchable; describes only built features, honest about
 *   unconfigured providers.
 * - Status: REAL checks only — same provider-configuration booleans
 *   as GET /api/health, database mode, and durable-queue depth for
 *   the caller's organisation when the queue store is readable.
 *   No uptime percentages, no incident history, nothing invented:
 *   degraded is labelled degraded with the reason.
 * - Support tickets: authenticated org users create tickets;
 *   agency admins (support.manage) run the status workflow
 *   open -> in_progress -> resolved -> closed. In-app only: NO
 *   email is sent or claimed. Cross-org ticket ids answer 404;
 *   internal notes are hidden from non-admin readers.
 * - Pre-migration (0014): ticket reads degrade storeAvailable=false,
 *   mutations fail closed 503. Help/status work regardless.
 */
import {
  PortalSupportStoreUnavailableError,
  getSupportTicket,
  insertSupportTicket,
  insertSupportTicketMessage,
  listSupportTicketMessages,
  listSupportTickets,
  updateSupportTicket,
  type SupportTicket,
  type SupportTicketMessage,
} from '../db/portalSupportRepository.js';
import { getDatabaseDetails } from '../db/index.js';
import { getJobStore } from '../db/jobQueueRepository.js';
import { getFirebaseProjectId } from '../middleware/auth.js';
import { auditCalling } from './callingCore.js';
import { portalConfigured } from './portalService.js';
import { oauthConfigured, encryptionConfigured } from './publicApiCrypto.js';
import {
  CHANGELOG,
  helpCategories,
  searchHelpArticles,
} from './helpContent.js';
import {
  LeadManagementError,
  type LeadManagementActor,
  type LeadManagementCtx,
} from './leadManagementService.js';

export class SupportError extends LeadManagementError {}
export const supportBad = (msg: string, code = 'SUPPORT_BAD_REQUEST') =>
  new SupportError(code, 400, msg);
export const supportNotFound = (what = 'Ticket') =>
  new SupportError('NOT_FOUND', 404, `${what} not found`);

export type SupportActor = LeadManagementActor;
export type SupportCtx = LeadManagementCtx;

export const SUPPORT_CATEGORIES = [
  'general', 'leads_import', 'sms_compliance', 'campaigns', 'calling_sophia',
  'billing', 'api_integrations', 'client_portal', 'bug', 'other',
] as const;
export const SUPPORT_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const SUPPORT_STATUSES = ['open', 'in_progress', 'resolved', 'closed'] as const;

/** Allowed status transitions (admin workflow). */
const TRANSITIONS: Record<string, string[]> = {
  open: ['in_progress', 'resolved', 'closed'],
  in_progress: ['open', 'resolved', 'closed'],
  resolved: ['open', 'closed'],
  closed: ['open'],
};

// ---------------------------------------------------------------------------
// Help centre
// ---------------------------------------------------------------------------

export function helpView(query?: string, category?: string) {
  const articles = searchHelpArticles(query, category);
  return {
    categories: helpCategories(),
    articles,
    total: articles.length,
    changelog: CHANGELOG,
  };
}

// ---------------------------------------------------------------------------
// System status (real checks only)
// ---------------------------------------------------------------------------

export async function statusView(organizationId: number) {
  const dbDetails = getDatabaseDetails();
  const databaseMode = dbDetails.configured ? 'postgres' : 'in-memory';
  const providers = {
    database: dbDetails.configured,
    firebase: Boolean(getFirebaseProjectId()),
    telnyx: Boolean(process.env.TELNYX_API_KEY?.trim()),
    gemini: Boolean(
      process.env.GEMINI_API_KEY?.trim() ||
        process.env.GEMINI_API?.trim() ||
        process.env.GEMINI_KEY?.trim() ||
        process.env.GOOGLE_API_KEY?.trim() ||
        process.env.GOOGLE_GENERATIVE_AI_KEY?.trim() ||
        process.env.AI_STUDIO_API_KEY?.trim()
    ),
    sophiaAiBackend: Boolean(
      process.env.AI_BACKEND_URL?.trim() || process.env.VITE_AI_BACKEND_URL?.trim()
    ),
    stripe: Boolean(process.env.STRIPE_SECRET_KEY?.trim()),
    oauthSigning: oauthConfigured(),
    secretEncryption: encryptionConfigured(),
    clientPortal: portalConfigured(),
    googleCalendar: Boolean(
      process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() &&
        process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() &&
        process.env.GOOGLE_CALENDAR_REDIRECT_URI?.trim()
    ),
  };
  const degradedReasons: string[] = [];
  if (databaseMode === 'in-memory') {
    degradedReasons.push('Database not configured: running on the in-memory fallback (data is not durable).');
  }
  if (!providers.firebase) {
    degradedReasons.push('Firebase authentication is not configured in this environment.');
  }
  const degraded = degradedReasons.length > 0;

  // Durable queue depth for THIS organisation (real rows only).
  let queue: { available: boolean; byStatus?: Record<string, number>; total?: number; note?: string };
  try {
    const { jobs, total } = await getJobStore().listJobs(organizationId, { limit: 500 });
    const byStatus: Record<string, number> = {};
    for (const j of jobs) byStatus[j.status] = (byStatus[j.status] ?? 0) + 1;
    queue = {
      available: true,
      byStatus,
      total,
      note: total > jobs.length
        ? `Counts cover the most recent ${jobs.length} of ${total} jobs.`
        : undefined,
    };
  } catch (err: any) {
    queue = {
      available: false,
      note: `Queue depth unavailable: ${err?.code || err?.message || 'store error'}`,
    };
  }

  return {
    status: degraded ? 'degraded' : 'ok',
    degraded,
    degradedReasons,
    database: {
      mode: databaseMode,
      provider: dbDetails.provider,
      configured: dbDetails.configured,
    },
    providers,
    providerNotes: {
      telnyx: providers.telnyx ? 'Configured' : 'Not configured: SMS/voice sending will refuse.',
      gemini: providers.gemini ? 'Configured' : 'Not configured: AI generation features will refuse.',
      sophiaAiBackend: providers.sophiaAiBackend
        ? 'Backend URL configured (agent heartbeat is checked in Calling settings).'
        : 'Not configured: Sophia AI calling is unavailable until the home-PC agent is set up.',
      stripe: providers.stripe
        ? 'Configured'
        : 'Not configured: new checkouts are refused; legacy organisations keep access.',
      oauthSigning: providers.oauthSigning
        ? 'Configured'
        : 'Not configured: OAuth token issuance is refused; API keys still work.',
      clientPortal: providers.clientPortal
        ? 'Configured'
        : 'Not configured: client portal invites/sessions are refused.',
      googleCalendar: providers.googleCalendar
        ? 'OAuth client configured (per-org refresh token still required).'
        : 'Not configured: calendar sync is labelled not_configured.',
    },
    queue,
    timestamp: new Date().toISOString(),
    note: 'Live configuration checks only. No uptime or incident history is claimed.',
  };
}

// ---------------------------------------------------------------------------
// Support tickets
// ---------------------------------------------------------------------------

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

export function publicTicket(t: SupportTicket) {
  return {
    id: t.id, subject: t.subject, category: t.category,
    priority: t.priority, status: t.status,
    createdByUserId: t.createdByUserId, createdByEmail: t.createdByEmail,
    assignedToUserId: t.assignedToUserId,
    resolvedAt: iso(t.resolvedAt), closedAt: iso(t.closedAt),
    createdAt: iso(t.createdAt), updatedAt: iso(t.updatedAt),
  };
}
export function publicTicketMessage(m: SupportTicketMessage) {
  return {
    id: m.id, ticketId: m.ticketId, authorUserId: m.authorUserId,
    authorEmail: m.authorEmail, authorRole: m.authorRole, body: m.body,
    isInternal: m.isInternal, createdAt: iso(m.createdAt),
  };
}

function requireText(value: unknown, field: string, max: number): string {
  const text = String(value || '').trim();
  if (!text) throw supportBad(`${field} is required`);
  if (text.length > max) throw supportBad(`${field} must be at most ${max} characters`);
  return text;
}

export async function listTicketsView(
  org: number, actor: SupportActor, opts: { isAdmin: boolean; status?: string }
) {
  try {
    let tickets = await listSupportTickets(org);
    // Non-admins see only their own tickets.
    if (!opts.isAdmin) tickets = tickets.filter((t) => t.createdByUserId === actor.userId);
    if (opts.status) tickets = tickets.filter((t) => t.status === opts.status);
    const messages = await listSupportTicketMessages(org);
    return {
      storeAvailable: true,
      categories: [...SUPPORT_CATEGORIES],
      priorities: [...SUPPORT_PRIORITIES],
      statuses: [...SUPPORT_STATUSES],
      tickets: [...tickets]
        .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .map((t) => ({
          ...publicTicket(t),
          messageCount: messages.filter(
            (m) => m.ticketId === t.id && (opts.isAdmin || !m.isInternal)
          ).length,
        })),
      note: 'Support tickets are in-app only. No email is sent when a ticket is created or updated.',
    };
  } catch (err: any) {
    if (err instanceof PortalSupportStoreUnavailableError) {
      return {
        storeAvailable: false,
        categories: [...SUPPORT_CATEGORIES],
        priorities: [...SUPPORT_PRIORITIES],
        statuses: [...SUPPORT_STATUSES],
        tickets: [],
        note: 'Support ticket storage is not available yet (database migration 0014 not applied).',
      };
    }
    throw err;
  }
}

export async function createTicket(
  org: number, actor: SupportActor, ctx: SupportCtx, input: any
) {
  const subject = requireText(input?.subject, 'subject', 200);
  const message = requireText(input?.message, 'message', 10000);
  const category = String(input?.category || 'general').trim().toLowerCase();
  if (!(SUPPORT_CATEGORIES as readonly string[]).includes(category)) {
    throw supportBad(`category must be one of: ${SUPPORT_CATEGORIES.join(', ')}`);
  }
  const priority = String(input?.priority || 'normal').trim().toLowerCase();
  if (!(SUPPORT_PRIORITIES as readonly string[]).includes(priority)) {
    throw supportBad(`priority must be one of: ${SUPPORT_PRIORITIES.join(', ')}`);
  }
  const ticket = (await insertSupportTicket({
    id: null, organizationId: org, subject, category, priority,
    status: 'open', createdByUserId: actor.userId,
    createdByEmail: actor.email, assignedToUserId: null,
    resolvedAt: null, closedAt: null, createdAt: null, updatedAt: null,
  }))!;
  const first = (await insertSupportTicketMessage({
    id: null, organizationId: org, ticketId: ticket.id!,
    authorUserId: actor.userId, authorEmail: actor.email,
    authorRole: actor.role, body: message, isInternal: false,
    createdAt: null, updatedAt: null,
  }))!;
  await auditCalling(org, actor, ctx, 'support.ticket.create', 'support_ticket',
    String(ticket.id), 'success', null, { subject, category, priority });
  return {
    ticket: publicTicket(ticket),
    messages: [publicTicketMessage(first)],
    note: 'Ticket stored in-app only. No email has been sent.',
  };
}

async function requireTicket(
  org: number, actor: SupportActor, ticketId: number, isAdmin: boolean
): Promise<SupportTicket> {
  if (!Number.isInteger(ticketId) || ticketId <= 0) {
    throw supportBad('A numeric ticket id is required');
  }
  const ticket = await getSupportTicket(org, ticketId);
  // Cross-org and other users' tickets are the same 404.
  if (!ticket || (!isAdmin && ticket.createdByUserId !== actor.userId)) {
    throw supportNotFound('Ticket');
  }
  return ticket;
}

export async function ticketDetailView(
  org: number, actor: SupportActor, ticketId: number, opts: { isAdmin: boolean }
) {
  const ticket = await requireTicket(org, actor, ticketId, opts.isAdmin);
  const messages = (await listSupportTicketMessages(org))
    .filter((m) => m.ticketId === ticketId && (opts.isAdmin || !m.isInternal))
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  return {
    ticket: publicTicket(ticket),
    messages: messages.map(publicTicketMessage),
  };
}

export async function addTicketMessage(
  org: number, actor: SupportActor, ctx: SupportCtx,
  ticketId: number, input: any, opts: { isAdmin: boolean }
) {
  const ticket = await requireTicket(org, actor, ticketId, opts.isAdmin);
  const body = requireText(input?.body, 'body', 10000);
  const isInternal = Boolean(input?.isInternal) && opts.isAdmin;
  if (ticket.status === 'closed' && !opts.isAdmin) {
    throw supportBad('Ticket is closed; open a new ticket or ask an admin to reopen it',
      'SUPPORT_TICKET_CLOSED');
  }
  const message = (await insertSupportTicketMessage({
    id: null, organizationId: org, ticketId,
    authorUserId: actor.userId, authorEmail: actor.email,
    authorRole: actor.role, body, isInternal,
    createdAt: null, updatedAt: null,
  }))!;
  // A creator reply on a resolved ticket reopens it for the admins.
  let updated = ticket;
  if (!opts.isAdmin && ticket.status === 'resolved') {
    updated = (await updateSupportTicket(org, ticketId, {
      status: 'open', resolvedAt: null,
    }))!;
  }
  await auditCalling(org, actor, ctx, 'support.ticket.message', 'support_ticket',
    String(ticketId), 'success', null, { isInternal });
  return { ticket: publicTicket(updated), message: publicTicketMessage(message) };
}

export async function updateTicketStatus(
  org: number, actor: SupportActor, ctx: SupportCtx,
  ticketId: number, input: any
) {
  // Admin-only route (support.manage checked in routes); still org-scoped.
  const ticket = await getSupportTicket(org, ticketId);
  if (!ticket) throw supportNotFound('Ticket');
  const status = String(input?.status || '').trim().toLowerCase();
  if (!(SUPPORT_STATUSES as readonly string[]).includes(status)) {
    throw supportBad(`status must be one of: ${SUPPORT_STATUSES.join(', ')}`);
  }
  if (status !== ticket.status && !(TRANSITIONS[ticket.status] || []).includes(status)) {
    throw supportBad(
      `Cannot move ticket from ${ticket.status} to ${status}`,
      'SUPPORT_TICKET_TRANSITION'
    );
  }
  const now = new Date();
  const patch: Partial<SupportTicket> = { status };
  if (status === 'resolved') patch.resolvedAt = now;
  if (status === 'closed') patch.closedAt = now;
  if (status === 'open') { patch.resolvedAt = null; patch.closedAt = null; }
  if (input?.assignedToUserId !== undefined) {
    patch.assignedToUserId =
      input.assignedToUserId == null ? null : Number(input.assignedToUserId);
    if (patch.assignedToUserId !== null &&
        (!Number.isInteger(patch.assignedToUserId) || patch.assignedToUserId <= 0)) {
      throw supportBad('assignedToUserId must be a positive integer or null');
    }
  }
  const updated = await updateSupportTicket(org, ticketId, patch);
  await auditCalling(org, actor, ctx, 'support.ticket.status', 'support_ticket',
    String(ticketId), 'success', null,
    { from: ticket.status, to: status, assignedToUserId: patch.assignedToUserId ?? ticket.assignedToUserId });
  return { ticket: publicTicket(updated!) };
}
