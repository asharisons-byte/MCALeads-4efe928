/**
 * Client portal + help/support repositories (Sprint 6 batch C,
 * MCA-052/054).
 *
 * Same pattern as publicApiRepository / costAttributionRepository:
 * every query is organisation-scoped (organization_id in every WHERE /
 * INSERT); migration 0014 (Batch D) adds FORCE RLS as the backstop.
 * In-memory mirrors keep tests/dev (no DB) on identical semantics.
 * Pre-migration (0014 not applied) DB access fails with a coded 503 —
 * never fabricated state, and portal authentication fails closed.
 *
 * Portal secrets: invite (magic-link) tokens and session tokens are
 * high-entropy random values shown exactly once; only their SHA-256
 * hash (+ a non-secret prefix for invites) is stored. The legacy
 * client-side portal (localStorage + base64 PIN) is NOT used here.
 *
 * Service-context lookups (named *ServiceLookup) are the only reads
 * without an org filter: a presented invite/session token hash
 * resolves exactly one (org, portal client), and every subsequent
 * query is re-scoped to that org + client.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import { isMissingTableOrColumnError } from './sprint2Repository.js';

export class PortalSupportStoreUnavailableError extends Error {
  code = 'PORTAL_SUPPORT_STORE_UNAVAILABLE';
  httpStatus = 503;
  constructor(
    message = 'Client portal / support storage is not available yet (database migration 0014 not applied)'
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export type PortalClientStatus = 'invited' | 'active' | 'revoked';
export type PortalResourceType = 'dashboard' | 'campaign' | 'leads' | 'lead' | 'report' | 'document';

export interface PortalClient {
  id: number | null;
  organizationId: number;
  /** Display name of the external client (person or company). */
  name: string;
  email: string;
  status: PortalClientStatus | string;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface PortalGrantInput {
  resourceType: PortalResourceType | string;
  /** Resource id as text; null for whole-view grants (dashboard/leads). */
  resourceId: string | null;
  label?: string | null;
  canApprove?: boolean;
}

export interface PortalInvite {
  id: number | null;
  organizationId: number;
  portalClientId: number;
  email: string;
  /** SHA-256 hex of the magic-link token. Plaintext shown once. */
  tokenHash: string;
  tokenPrefix: string;
  /** Grants applied on acceptance (PortalGrantInput[]). */
  grants: PortalGrantInput[];
  /** pending | accepted | revoked | expired (expiry also checked live) */
  status: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface PortalGrant {
  id: number | null;
  organizationId: number;
  portalClientId: number;
  resourceType: string;
  resourceId: string | null;
  label: string | null;
  canApprove: boolean;
  grantedByUserId: number | null;
  revokedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface PortalSession {
  id: number | null;
  organizationId: number;
  portalClientId: number;
  /** SHA-256 hex of the session token (the JWT jti secret). */
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  lastSeenAt: Date | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface PortalApprovalItem {
  id: number | null;
  organizationId: number;
  portalClientId: number;
  title: string;
  description: string | null;
  resourceType: string | null;
  resourceId: string | null;
  /** pending | approved | rejected */
  status: string;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface PortalFeedback {
  id: number | null;
  organizationId: number;
  portalClientId: number;
  resourceType: string | null;
  resourceId: string | null;
  /** comment | feedback */
  kind: string;
  body: string;
  /** open | acknowledged | closed (agency-managed) */
  status: string;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface PortalSettings {
  id: number | null;
  organizationId: number;
  /** White-label display name shown to portal clients. */
  displayName: string | null;
  logoUrl: string | null;
  updatedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type SupportTicketStatus = 'open' | 'in_progress' | 'resolved' | 'closed';

export interface SupportTicket {
  id: number | null;
  organizationId: number;
  subject: string;
  category: string;
  priority: string;
  status: SupportTicketStatus | string;
  createdByUserId: number | null;
  createdByEmail: string | null;
  assignedToUserId: number | null;
  resolvedAt: Date | null;
  closedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface SupportTicketMessage {
  id: number | null;
  organizationId: number;
  ticketId: number;
  authorUserId: number | null;
  authorEmail: string | null;
  authorRole: string | null;
  body: string;
  /** Internal notes are hidden from the ticket creator view. */
  isInternal: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Generic spec-driven store (mirrors costAttributionRepository, plus
// service-context lookups with organizationId=null like callingRepository)
// ---------------------------------------------------------------------------

interface TableSpec {
  table: string;
  columns: Record<string, string>;
  jsonFields: Set<string>;
  dateFields: Set<string>;
  boolFields: Set<string>;
  numericFields: Set<string>;
}

const snake = (field: string) =>
  field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

function spec(
  table: string,
  fields: string[],
  opts: { json?: string[]; dates?: string[]; bools?: string[]; numeric?: string[] } = {}
): TableSpec {
  const columns: Record<string, string> = {
    id: 'id',
    organizationId: 'organization_id',
  };
  for (const f of fields) columns[f] = snake(f);
  columns.createdAt = 'created_at';
  columns.updatedAt = 'updated_at';
  return {
    table,
    columns,
    jsonFields: new Set(opts.json ?? []),
    dateFields: new Set(['createdAt', 'updatedAt', ...(opts.dates ?? [])]),
    boolFields: new Set(opts.bools ?? []),
    numericFields: new Set(opts.numeric ?? []),
  };
}

const SPECS = {
  portalClients: spec('portal_clients',
    ['name', 'email', 'status', 'lastSeenAt', 'revokedAt', 'createdByUserId'],
    { dates: ['lastSeenAt', 'revokedAt'] }),
  portalInvites: spec('portal_invites',
    ['portalClientId', 'email', 'tokenHash', 'tokenPrefix', 'grants', 'status',
     'expiresAt', 'acceptedAt', 'revokedAt', 'createdByUserId'],
    { json: ['grants'], dates: ['expiresAt', 'acceptedAt', 'revokedAt'] }),
  portalGrants: spec('portal_grants',
    ['portalClientId', 'resourceType', 'resourceId', 'label', 'canApprove',
     'grantedByUserId', 'revokedAt'],
    { dates: ['revokedAt'], bools: ['canApprove'] }),
  portalSessions: spec('portal_sessions',
    ['portalClientId', 'tokenHash', 'expiresAt', 'revokedAt', 'lastSeenAt',
     'ipAddress', 'userAgent'],
    { dates: ['expiresAt', 'revokedAt', 'lastSeenAt'] }),
  portalApprovalItems: spec('portal_approval_items',
    ['portalClientId', 'title', 'description', 'resourceType', 'resourceId',
     'status', 'decidedAt', 'decisionNote', 'createdByUserId'],
    { dates: ['decidedAt'] }),
  portalFeedback: spec('portal_feedback',
    ['portalClientId', 'resourceType', 'resourceId', 'kind', 'body', 'status']),
  portalSettings: spec('portal_settings',
    ['displayName', 'logoUrl', 'updatedByUserId']),
  supportTickets: spec('support_tickets',
    ['subject', 'category', 'priority', 'status', 'createdByUserId',
     'createdByEmail', 'assignedToUserId', 'resolvedAt', 'closedAt'],
    { dates: ['resolvedAt', 'closedAt'] }),
  supportTicketMessages: spec('support_ticket_messages',
    ['ticketId', 'authorUserId', 'authorEmail', 'authorRole', 'body', 'isInternal'],
    { bools: ['isInternal'] }),
} as const;

type TableName = keyof typeof SPECS;

const memory: Record<TableName, any[]> = {
  portalClients: [], portalInvites: [], portalGrants: [], portalSessions: [],
  portalApprovalItems: [], portalFeedback: [], portalSettings: [],
  supportTickets: [], supportTicketMessages: [],
};
const memorySeq: Record<TableName, number> = {
  portalClients: 1, portalInvites: 1, portalGrants: 1, portalSessions: 1,
  portalApprovalItems: 1, portalFeedback: 1, portalSettings: 1,
  supportTickets: 1, supportTicketMessages: 1,
};


export function __resetMemoryPortalSupportForTest() {
  for (const table of Object.keys(memory) as TableName[]) {
    memory[table] = [];
    memorySeq[table] = 1;
  }
}

function rethrow(err: any): never {
  if (isMissingTableOrColumnError(err)) {
    throw new PortalSupportStoreUnavailableError();
  }
  throw err;
}

function mapRow(table: TableName, row: any): any {
  const s = SPECS[table];
  const out: any = {};
  for (const [field, column] of Object.entries(s.columns)) {
    let v = row[column];
    if (v === undefined) v = null;
    if (s.dateFields.has(field)) v = v ? new Date(v) : null;
    else if (field === 'id' || field === 'organizationId') v = v == null ? null : Number(v);
    else if (s.numericFields.has(field)) v = v == null ? null : Number(v);
    else if (s.boolFields.has(field)) v = Boolean(v);
    else if (typeof v === 'string' && /^-?\d+$/.test(v) && column.endsWith('_id')) v = Number(v);
    out[field] = v;
  }
  return out;
}

function param(table: TableName, field: string, value: unknown) {
  const s = SPECS[table];
  if (value === undefined) value = null;
  if (s.jsonFields.has(field)) {
    return value === null ? sql`NULL` : sql`${JSON.stringify(value)}::jsonb`;
  }
  return sql`${value as any}`;
}

function clone<T>(v: T): T {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}
function memoryClone(row: any): any {
  const out: any = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? new Date(v) : clone(v);
  }
  return out;
}

/** organizationId=null is service-context only (auth lookups). */
async function listRows<T>(
  table: TableName,
  organizationId: number | null,
  where: Record<string, unknown> = {}
): Promise<T[]> {
  const s = SPECS[table];
  if (isDbConfigured && db) {
    try {
      const clauses: any[] = [];
      if (organizationId != null) {
        clauses.push(sql`"organization_id" = ${organizationId}`);
      }
      for (const [field, value] of Object.entries(where)) {
        clauses.push(sql`${sql.raw(`"${s.columns[field]}"`)} = ${param(table, field, value)}`);
      }
      const whereSql = clauses.length
        ? sql` WHERE ${sql.join(clauses, sql` AND `)}`
        : sql``;
      const res: any = await db.execute(
        sql`SELECT * FROM ${sql.raw(`"${s.table}"`)}${whereSql} ORDER BY "id" ASC`
      );
      return (res.rows || res).map((r: any) => mapRow(table, r));
    } catch (err: any) {
      rethrow(err);
    }
  }
  return memory[table]
    .filter(
      (r) =>
        (organizationId == null || r.organizationId === organizationId) &&
        Object.entries(where).every(([f, v]) => r[f] === v)
    )
    .sort((a, b) => a.id - b.id)
    .map(memoryClone);
}

async function getRow<T>(table: TableName, organizationId: number, id: number): Promise<T | null> {
  const rows = await listRows<T>(table, organizationId, { id });
  return rows[0] ?? null;
}

async function insertRow<T extends { id: number | null; organizationId: number }>(
  table: TableName,
  record: T,
  opts: { conflictFields?: string[]; conflictMode?: 'nothing' | 'update' } = {}
): Promise<T | null> {
  const s = SPECS[table];
  const now = new Date();
  const normalized: any = { ...record, createdAt: (record as any).createdAt ?? now, updatedAt: now };
  const fields = Object.keys(s.columns).filter(
    (f) => f !== 'id' && normalized[f] !== undefined
  );

  if (isDbConfigured && db) {
    try {
      const cols = fields.map((f) => sql.raw(`"${s.columns[f]}"`));
      const vals = fields.map((f) => param(table, f, normalized[f]));
      let conflict = sql``;
      if (opts.conflictFields?.length) {
        const target = opts.conflictFields.map((f) => sql.raw(`"${s.columns[f]}"`));
        if (opts.conflictMode === 'update') {
          const sets = fields
            .filter((f) => !opts.conflictFields!.includes(f) && f !== 'createdAt')
            .map((f) => sql`${sql.raw(`"${s.columns[f]}"`)} = EXCLUDED.${sql.raw(`"${s.columns[f]}"`)}`);
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO UPDATE SET ${sql.join(sets, sql`, `)}`;
        } else {
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO NOTHING`;
        }
      }
      const res: any = await db.execute(
        sql`INSERT INTO ${sql.raw(`"${s.table}"`)} (${sql.join(cols, sql`, `)})
            VALUES (${sql.join(vals, sql`, `)})${conflict} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }

  if (opts.conflictFields?.length) {
    const existing = memory[table].find((r) =>
      opts.conflictFields!.every((f) => r[f] === normalized[f])
    );
    if (existing) {
      if (opts.conflictMode !== 'update') return null;
      for (const f of fields) {
        if (!opts.conflictFields.includes(f) && f !== 'createdAt') {
          existing[f] = normalized[f] instanceof Date ? new Date(normalized[f]) : clone(normalized[f]);
        }
      }
      return memoryClone(existing);
    }
  }
  const saved = { ...normalized, id: normalized.id ?? memorySeq[table]++ };
  memory[table].push(saved);
  return memoryClone(saved);
}

async function updateRow<T>(
  table: TableName,
  organizationId: number,
  id: number,
  patch: Record<string, unknown>
): Promise<T | null> {
  const s = SPECS[table];
  const fields = Object.keys(patch).filter(
    (f) => f !== 'id' && f !== 'organizationId' && s.columns[f]
  );
  if (isDbConfigured && db) {
    try {
      const sets = fields.map(
        (f) => sql`${sql.raw(`"${s.columns[f]}"`)} = ${param(table, f, patch[f])}`
      );
      sets.push(sql`"updated_at" = now()`);
      const res: any = await db.execute(
        sql`UPDATE ${sql.raw(`"${s.table}"`)} SET ${sql.join(sets, sql`, `)}
            WHERE "id" = ${id} AND "organization_id" = ${organizationId} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }
  const row = memory[table].find((r) => r.id === id && r.organizationId === organizationId);
  if (!row) return null;
  for (const f of fields) {
    row[f] = patch[f] instanceof Date ? new Date(patch[f] as Date) : clone(patch[f]);
  }
  row.updatedAt = new Date();
  return memoryClone(row);
}


// ---------------------------------------------------------------------------
// Typed accessors (all org-scoped unless named *ServiceLookup)
// ---------------------------------------------------------------------------

export const listPortalClients = (org: number) => listRows<PortalClient>('portalClients', org);
export const getPortalClient = (org: number, id: number) =>
  getRow<PortalClient>('portalClients', org, id);
export const insertPortalClient = (r: PortalClient) => insertRow('portalClients', r);
export const updatePortalClient = (org: number, id: number, patch: Partial<PortalClient>) =>
  updateRow<PortalClient>('portalClients', org, id, patch as any);

export const listPortalInvites = (org: number) => listRows<PortalInvite>('portalInvites', org);
export const getPortalInvite = (org: number, id: number) =>
  getRow<PortalInvite>('portalInvites', org, id);
export const insertPortalInvite = (r: PortalInvite) => insertRow('portalInvites', r);
export const updatePortalInvite = (org: number, id: number, patch: Partial<PortalInvite>) =>
  updateRow<PortalInvite>('portalInvites', org, id, patch as any);
/** Service-context only: a magic-link token hash resolves its invite. */
export const findPortalInvitesByTokenHashServiceLookup = (tokenHash: string) =>
  listRows<PortalInvite>('portalInvites', null, { tokenHash });

export const listPortalGrants = (org: number) => listRows<PortalGrant>('portalGrants', org);
export const getPortalGrant = (org: number, id: number) =>
  getRow<PortalGrant>('portalGrants', org, id);
export const insertPortalGrant = (r: PortalGrant) => insertRow('portalGrants', r);
export const updatePortalGrant = (org: number, id: number, patch: Partial<PortalGrant>) =>
  updateRow<PortalGrant>('portalGrants', org, id, patch as any);

export const listPortalSessions = (org: number) => listRows<PortalSession>('portalSessions', org);
export const insertPortalSession = (r: PortalSession) => insertRow('portalSessions', r);
export const updatePortalSession = (org: number, id: number, patch: Partial<PortalSession>) =>
  updateRow<PortalSession>('portalSessions', org, id, patch as any);
/** Service-context only: a session token hash resolves its session. */
export const findPortalSessionsByTokenHashServiceLookup = (tokenHash: string) =>
  listRows<PortalSession>('portalSessions', null, { tokenHash });

export const listPortalApprovalItems = (org: number) =>
  listRows<PortalApprovalItem>('portalApprovalItems', org);
export const getPortalApprovalItem = (org: number, id: number) =>
  getRow<PortalApprovalItem>('portalApprovalItems', org, id);
export const insertPortalApprovalItem = (r: PortalApprovalItem) =>
  insertRow('portalApprovalItems', r);
export const updatePortalApprovalItem = (
  org: number, id: number, patch: Partial<PortalApprovalItem>
) => updateRow<PortalApprovalItem>('portalApprovalItems', org, id, patch as any);

export const listPortalFeedback = (org: number) => listRows<PortalFeedback>('portalFeedback', org);
export const insertPortalFeedback = (r: PortalFeedback) => insertRow('portalFeedback', r);
export const updatePortalFeedback = (org: number, id: number, patch: Partial<PortalFeedback>) =>
  updateRow<PortalFeedback>('portalFeedback', org, id, patch as any);

export const listPortalSettings = (org: number) => listRows<PortalSettings>('portalSettings', org);
export const insertPortalSettings = (r: PortalSettings) => insertRow('portalSettings', r);
export const updatePortalSettings = (org: number, id: number, patch: Partial<PortalSettings>) =>
  updateRow<PortalSettings>('portalSettings', org, id, patch as any);

export const listSupportTickets = (org: number) => listRows<SupportTicket>('supportTickets', org);
export const getSupportTicket = (org: number, id: number) =>
  getRow<SupportTicket>('supportTickets', org, id);
export const insertSupportTicket = (r: SupportTicket) => insertRow('supportTickets', r);
export const updateSupportTicket = (org: number, id: number, patch: Partial<SupportTicket>) =>
  updateRow<SupportTicket>('supportTickets', org, id, patch as any);

export const listSupportTicketMessages = (org: number) =>
  listRows<SupportTicketMessage>('supportTicketMessages', org);
export const insertSupportTicketMessage = (r: SupportTicketMessage) =>
  insertRow('supportTicketMessages', r);
