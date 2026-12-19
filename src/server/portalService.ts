/**
 * Server-side client portal (Sprint 6 batch C, MCA-052).
 *
 * Portal clients are EXTERNAL viewers scoped to exactly one
 * organisation plus explicit grants. This replaces the legacy
 * browser-only portal (localStorage users + base64 PIN, where a
 * missing PIN hash verified as true) — that surface is hidden in the
 * UI and none of its data is read here.
 *
 * Security model:
 * - Invite: director/manager (portal.manage) creates a portal client
 *   + magic-link invite. The token is shown once; only its SHA-256
 *   hash is stored. Invites expire and are revocable; acceptance is
 *   single-use and applies the invite's grants.
 * - Session: acceptance mints a signed JWT (jose HS256, env signing
 *   secret PORTAL_SIGNING_SECRET, falling back to
 *   MCA_OAUTH_SIGNING_SECRET; unset/short = portal unavailable,
 *   fail closed) whose jti secret is stored hashed in
 *   portal_sessions. Every request re-loads client + session +
 *   grants, so revocation (client, session or grant) is effective
 *   immediately, including for already-issued JWTs.
 * - Authorisation: every portal read checks an active grant for
 *   that (org, client, resource). Ungranted, cross-client and
 *   cross-org resources all answer the same 404. There is no route
 *   parameter that can widen scope: org/client come from the
 *   session row, never from the request.
 * - Audit: every portal access (accept, dashboard, resource view,
 *   approval decision, feedback, denied attempt) is audit-logged
 *   with actor `portal:<clientId>` / the client email.
 * - Approvals: agency shares approval items with a specific portal
 *   client (portal_approval_items); only that client can decide,
 *   once, with the decision audited. (The legacy client_approvals
 *   table was never wired server-side; it is not used.)
 * - Pre-migration (0014): admin reads degrade storeAvailable=false,
 *   mutations 503, portal auth fails closed.
 */
import { randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { runWithServiceContext } from '../db/rls.js';
import {
  PortalSupportStoreUnavailableError,
  findPortalInvitesByTokenHashServiceLookup,
  findPortalSessionsByTokenHashServiceLookup,
  getPortalApprovalItem,
  getPortalClient,
  getPortalGrant,
  getPortalInvite,
  insertPortalApprovalItem,
  insertPortalClient,
  insertPortalFeedback,
  insertPortalGrant,
  insertPortalInvite,
  insertPortalSession,
  insertPortalSettings,
  listPortalApprovalItems,
  listPortalClients,
  listPortalFeedback,
  listPortalGrants,
  listPortalInvites,
  listPortalSessions,
  listPortalSettings,
  updatePortalApprovalItem,
  updatePortalClient,
  updatePortalFeedback,
  updatePortalGrant,
  updatePortalInvite,
  updatePortalSession,
  updatePortalSettings as updatePortalSettingsRow,
  type PortalApprovalItem,
  type PortalClient,
  type PortalFeedback,
  type PortalGrant,
  type PortalGrantInput,
  type PortalInvite,
  type PortalSession,
} from '../db/portalSupportRepository.js';
import { getCampaign, listCampaignRecipients } from '../db/leadManagementRepository.js';
import { getAttributionReportSnapshot } from '../db/costAttributionRepository.js';
import { getDbLeads } from '../db/repository.js';
import { db, isDbConfigured, schema } from '../db/index.js';
import { eq } from 'drizzle-orm';
import { auditCalling } from './callingCore.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { recordAudit } from './auditLog.js';
import { secretMatchesHash, sha256Hex } from './publicApiCrypto.js';
import {
  LeadManagementError,
  type LeadManagementActor,
  type LeadManagementCtx,
} from './leadManagementService.js';

export class PortalError extends LeadManagementError {}
export const portalBad = (msg: string, code = 'PORTAL_BAD_REQUEST') =>
  new PortalError(code, 400, msg);
export const portalNotFound = (what = 'Resource') =>
  new PortalError('NOT_FOUND', 404, `${what} not found`);
export const portalForbidden = (msg: string, code: string) =>
  new PortalError(code, 403, msg);
export const portalUnavailable = (msg: string, code: string) =>
  new PortalError(code, 503, msg);

export type PortalActor = LeadManagementActor;
export type PortalCtx = LeadManagementCtx;

export const PORTAL_RESOURCE_TYPES = [
  'dashboard', 'campaign', 'leads', 'lead', 'report', 'document',
] as const;

const b64url = (buf: Buffer) => buf.toString('base64url');

// ---------------------------------------------------------------------------
// Signing secret (fail closed, honest unconfigured state)
// ---------------------------------------------------------------------------

export function portalSigningSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = String(env.PORTAL_SIGNING_SECRET || env.MCA_OAUTH_SIGNING_SECRET || '').trim();
  return raw.length >= 32 ? raw : null;
}
export function portalConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return portalSigningSecret(env) !== null;
}
function requirePortalConfigured(env: NodeJS.ProcessEnv = process.env): string {
  const secret = portalSigningSecret(env);
  if (!secret) {
    throw portalUnavailable(
      'Client portal is not configured in this environment (PORTAL_SIGNING_SECRET unset or shorter than 32 characters)',
      'PORTAL_NOT_CONFIGURED'
    );
  }
  return secret;
}
export function portalSessionTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PORTAL_SESSION_TTL_SECONDS);
  if (!Number.isFinite(n)) return 12 * 60 * 60;
  return Math.min(7 * 24 * 3600, Math.max(300, Math.round(n)));
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function requireEmail(value: unknown): string {
  const email = String(value || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) {
    throw portalBad('A valid email address is required');
  }
  return email;
}
function requireText(value: unknown, field: string, max = 200): string {
  const text = String(value || '').trim();
  if (!text) throw portalBad(`${field} is required`);
  if (text.length > max) throw portalBad(`${field} must be at most ${max} characters`);
  return text;
}

export function normalizeGrants(input: unknown): PortalGrantInput[] {
  if (input === undefined || input === null) return [{ resourceType: 'dashboard', resourceId: null }];
  if (!Array.isArray(input)) throw portalBad('grants must be an array');
  if (input.length > 100) throw portalBad('At most 100 grants per invite/client');
  const seen = new Set<string>();
  const out: PortalGrantInput[] = [];
  for (const raw of input) {
    const resourceType = String((raw as any)?.resourceType || '').trim().toLowerCase();
    if (!(PORTAL_RESOURCE_TYPES as readonly string[]).includes(resourceType)) {
      throw portalBad(
        `Unknown grant resourceType "${resourceType}" (allowed: ${PORTAL_RESOURCE_TYPES.join(', ')})`
      );
    }
    let resourceId: string | null =
      (raw as any)?.resourceId === undefined || (raw as any)?.resourceId === null
        ? null
        : String((raw as any).resourceId).trim();
    if (resourceType === 'dashboard' || resourceType === 'leads') {
      resourceId = null; // whole-view grants
    } else {
      if (!resourceId || !/^\d+$/.test(resourceId)) {
        throw portalBad(`Grant resourceType "${resourceType}" requires a numeric resourceId`);
      }
    }
    const key = `${resourceType}:${resourceId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      resourceType,
      resourceId,
      label: (raw as any)?.label ? String((raw as any).label).slice(0, 200) : null,
      canApprove: Boolean((raw as any)?.canApprove),
    });
  }
  return out;
}

/** Verify granted resources exist in this org (no dangling/cross-org grants). */
async function assertGrantResourcesExist(org: number, grants: PortalGrantInput[]) {
  for (const g of grants) {
    if (g.resourceId == null) continue;
    const id = Number(g.resourceId);
    let exists = false;
    try {
      if (g.resourceType === 'campaign') exists = Boolean(await getCampaign(org, id));
      else if (g.resourceType === 'report') {
        exists = Boolean(await getAttributionReportSnapshot(org, id));
      } else if (g.resourceType === 'lead') {
        const rows = await getDbLeads({ organizationId: org, limit: 25000, offset: 0 });
        exists = rows.some((r: any) => Number(r.id) === id);
      } else if (g.resourceType === 'document') {
        exists = Boolean(await getDocumentRow(org, id));
      }
    } catch (err: any) {
      if (err instanceof PortalSupportStoreUnavailableError) throw err;
      exists = false;
    }
    if (!exists) {
      throw portalBad(
        `Granted ${g.resourceType} ${g.resourceId} does not exist in this organisation`,
        'PORTAL_GRANT_RESOURCE_NOT_FOUND'
      );
    }
  }
}

async function getDocumentRow(org: number, id: number): Promise<any | null> {
  if (!isDbConfigured || !db) return null; // documents live only in Postgres
  try {
    const rows = await db
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.id, id))
      .limit(1);
    const row: any = rows[0];
    if (!row || Number(row.organizationId) !== org) return null;
    return row;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Public shapes (never hashes)
// ---------------------------------------------------------------------------

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

export function publicPortalClient(c: PortalClient) {
  return {
    id: c.id, name: c.name, email: c.email, status: c.status,
    lastSeenAt: iso(c.lastSeenAt), revokedAt: iso(c.revokedAt),
    createdByUserId: c.createdByUserId,
    createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt),
  };
}
export function publicPortalInvite(i: PortalInvite) {
  return {
    id: i.id, portalClientId: i.portalClientId, email: i.email,
    tokenPrefix: i.tokenPrefix, grants: i.grants, status: i.status,
    expiresAt: iso(i.expiresAt), acceptedAt: iso(i.acceptedAt),
    revokedAt: iso(i.revokedAt), createdByUserId: i.createdByUserId,
    createdAt: iso(i.createdAt),
  };
}
export function publicPortalGrant(g: PortalGrant) {
  return {
    id: g.id, portalClientId: g.portalClientId, resourceType: g.resourceType,
    resourceId: g.resourceId, label: g.label, canApprove: g.canApprove,
    revokedAt: iso(g.revokedAt), createdAt: iso(g.createdAt),
  };
}
export function publicApprovalItem(a: PortalApprovalItem) {
  return {
    id: a.id, portalClientId: a.portalClientId, title: a.title,
    description: a.description, resourceType: a.resourceType,
    resourceId: a.resourceId, status: a.status, decidedAt: iso(a.decidedAt),
    decisionNote: a.decisionNote, createdAt: iso(a.createdAt),
  };
}
export function publicFeedback(f: PortalFeedback) {
  return {
    id: f.id, portalClientId: f.portalClientId, resourceType: f.resourceType,
    resourceId: f.resourceId, kind: f.kind, body: f.body, status: f.status,
    createdAt: iso(f.createdAt),
  };
}

async function auditPortalAccess(
  org: number,
  client: PortalClient,
  ctx: PortalCtx,
  action: string,
  resourceType: string,
  resourceId: string,
  outcome: 'success' | 'denied' | 'failed' = 'success',
  reason: string | null = null,
  newData?: unknown
) {
  await recordAudit(getAuditStore(), {
    organizationId: org,
    userId: null,
    actorEmail: client.email,
    actorRole: `portal:${client.id}`,
    action,
    resourceType,
    resourceId,
    outcome,
    reason,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent ?? null,
    newData,
  });
}

// ---------------------------------------------------------------------------
// Agency admin: overview, invite, grants, revoke, white-label, approvals
// ---------------------------------------------------------------------------

export async function portalAdminOverview(org: number) {
  const base = {
    configured: portalConfigured(),
    resourceTypes: [...PORTAL_RESOURCE_TYPES],
    note: portalConfigured()
      ? 'Magic-link tokens are shown once; share the link with the client yourself — no invite email is sent.'
      : 'Portal is not configured (PORTAL_SIGNING_SECRET unset/short): invites and sessions are refused until the operator configures it.',
  };
  try {
    const [clients, invites, grants, sessions, approvals, feedback, settings] =
      await Promise.all([
        listPortalClients(org), listPortalInvites(org), listPortalGrants(org),
        listPortalSessions(org), listPortalApprovalItems(org),
        listPortalFeedback(org), listPortalSettings(org),
      ]);
    const now = Date.now();
    return {
      ...base,
      storeAvailable: true,
      clients: clients.map(publicPortalClient),
      invites: invites.map(publicPortalInvite),
      grants: grants.map(publicPortalGrant),
      sessions: sessions.map((s) => ({
        id: s.id, portalClientId: s.portalClientId,
        expiresAt: iso(s.expiresAt), revokedAt: iso(s.revokedAt),
        lastSeenAt: iso(s.lastSeenAt),
        active: !s.revokedAt && new Date(s.expiresAt).getTime() > now,
      })),
      approvalItems: approvals.map(publicApprovalItem),
      feedback: feedback.map(publicFeedback),
      settings: settings[0]
        ? { displayName: settings[0].displayName, logoUrl: settings[0].logoUrl }
        : { displayName: null, logoUrl: null },
    };
  } catch (err: any) {
    if (err instanceof PortalSupportStoreUnavailableError) {
      return {
        ...base, storeAvailable: false, clients: [], invites: [], grants: [],
        sessions: [], approvalItems: [], feedback: [],
        settings: { displayName: null, logoUrl: null },
      };
    }
    throw err;
  }
}

async function requirePortalClient(org: number, id: number): Promise<PortalClient> {
  if (!Number.isInteger(id) || id <= 0) throw portalBad('A numeric portal client id is required');
  const client = await getPortalClient(org, id);
  if (!client) throw portalNotFound('Portal client');
  return client;
}

export async function createPortalInvite(
  org: number, actor: PortalActor, ctx: PortalCtx, input: any
) {
  requirePortalConfigured();
  const email = requireEmail(input?.email);
  const name = requireText(input?.name || email, 'name');
  const grants = normalizeGrants(input?.grants);
  await assertGrantResourcesExist(org, grants);
  const expiryDays = Math.min(30, Math.max(1, Number(input?.expiryDays) || 7));

  // Reuse an existing non-revoked client for the same email in this org.
  const existing = (await listPortalClients(org)).find(
    (c) => c.email === email && c.status !== 'revoked'
  );
  const client =
    existing ??
    (await insertPortalClient({
      id: null, organizationId: org, name, email, status: 'invited',
      lastSeenAt: null, revokedAt: null, createdByUserId: actor.userId,
      createdAt: null, updatedAt: null,
    }))!;
  if (existing && existing.name !== name) {
    await updatePortalClient(org, existing.id!, { name });
  }

  const token = `mca_portal_${b64url(randomBytes(32))}`;
  const invite = (await insertPortalInvite({
    id: null, organizationId: org, portalClientId: client.id!, email,
    tokenHash: sha256Hex(token), tokenPrefix: token.slice(0, 19),
    grants, status: 'pending',
    expiresAt: new Date(Date.now() + expiryDays * 24 * 3600 * 1000),
    acceptedAt: null, revokedAt: null, createdByUserId: actor.userId,
    createdAt: null, updatedAt: null,
  }))!;
  await auditCalling(org, actor, ctx, 'portal.invite.create', 'portal_client',
    String(client.id), 'success', null,
    { inviteId: invite.id, email, grants: grants.map((g) => `${g.resourceType}:${g.resourceId ?? ''}`) });
  return {
    client: publicPortalClient(client),
    invite: publicPortalInvite(invite),
    // Shown exactly once; only the hash is stored. No email is sent.
    magicLinkToken: token,
    magicLinkPath: `/portal?token=${token}`,
    note: 'Share this magic link with the client yourself — no invite email is sent. The token is shown once and cannot be retrieved again.',
  };
}

export async function revokePortalInvite(
  org: number, actor: PortalActor, ctx: PortalCtx, inviteId: number
) {
  const invite = await getPortalInvite(org, inviteId);
  if (!invite) throw portalNotFound('Portal invite');
  if (invite.status === 'accepted') {
    throw portalBad('Invite already accepted; revoke the client or their sessions instead',
      'PORTAL_INVITE_ACCEPTED');
  }
  const updated = await updatePortalInvite(org, inviteId, {
    status: 'revoked', revokedAt: new Date(),
  });
  await auditCalling(org, actor, ctx, 'portal.invite.revoke', 'portal_invite',
    String(inviteId), 'success');
  return { invite: publicPortalInvite(updated!) };
}

export async function addPortalGrants(
  org: number, actor: PortalActor, ctx: PortalCtx, clientId: number, input: any
) {
  const client = await requirePortalClient(org, clientId);
  if (client.status === 'revoked') {
    throw portalBad('Portal client is revoked; create a new invite instead', 'PORTAL_CLIENT_REVOKED');
  }
  const grants = normalizeGrants(input?.grants ?? input);
  await assertGrantResourcesExist(org, grants);
  const existing = (await listPortalGrants(org)).filter(
    (g) => g.portalClientId === clientId && !g.revokedAt
  );
  const created: PortalGrant[] = [];
  for (const g of grants) {
    const dupe = existing.find(
      (e) => e.resourceType === g.resourceType && (e.resourceId ?? null) === (g.resourceId ?? null)
    );
    if (dupe) continue;
    created.push((await insertPortalGrant({
      id: null, organizationId: org, portalClientId: clientId,
      resourceType: g.resourceType, resourceId: g.resourceId ?? null,
      label: g.label ?? null, canApprove: Boolean(g.canApprove),
      grantedByUserId: actor.userId, revokedAt: null,
      createdAt: null, updatedAt: null,
    }))!);
  }
  await auditCalling(org, actor, ctx, 'portal.grant.add', 'portal_client',
    String(clientId), 'success', null,
    { grants: created.map((g) => `${g.resourceType}:${g.resourceId ?? ''}`) });
  return { grants: created.map(publicPortalGrant) };
}

export async function revokePortalGrant(
  org: number, actor: PortalActor, ctx: PortalCtx, grantId: number
) {
  const grant = await getPortalGrant(org, grantId);
  if (!grant) throw portalNotFound('Portal grant');
  const updated = await updatePortalGrant(org, grantId, { revokedAt: new Date() });
  await auditCalling(org, actor, ctx, 'portal.grant.revoke', 'portal_grant',
    String(grantId), 'success', null,
    { portalClientId: grant.portalClientId, resourceType: grant.resourceType, resourceId: grant.resourceId });
  return { grant: publicPortalGrant(updated!) };
}

export async function revokePortalClient(
  org: number, actor: PortalActor, ctx: PortalCtx, clientId: number
) {
  const client = await requirePortalClient(org, clientId);
  const now = new Date();
  const updated = await updatePortalClient(org, clientId, {
    status: 'revoked', revokedAt: now,
  });
  // Kill live sessions + pending invites too (defence in depth; the
  // per-request client-status check already denies immediately).
  for (const s of await listPortalSessions(org)) {
    if (s.portalClientId === clientId && !s.revokedAt) {
      await updatePortalSession(org, s.id!, { revokedAt: now });
    }
  }
  for (const i of await listPortalInvites(org)) {
    if (i.portalClientId === clientId && i.status === 'pending') {
      await updatePortalInvite(org, i.id!, { status: 'revoked', revokedAt: now });
    }
  }
  await auditCalling(org, actor, ctx, 'portal.client.revoke', 'portal_client',
    String(clientId), 'success', null, { email: client.email });
  return { client: publicPortalClient(updated!) };
}

export async function updatePortalSettings(
  org: number, actor: PortalActor, ctx: PortalCtx, input: any
) {
  const displayName = input?.displayName == null ? null : requireText(input.displayName, 'displayName');
  let logoUrl: string | null = null;
  if (input?.logoUrl) {
    logoUrl = String(input.logoUrl).trim();
    let parsed: URL;
    try { parsed = new URL(logoUrl); } catch { throw portalBad('logoUrl must be a valid URL'); }
    if (parsed.protocol !== 'https:') throw portalBad('logoUrl must be an https URL');
    if (logoUrl.length > 500) throw portalBad('logoUrl is too long');
  }
  const existing = (await listPortalSettings(org))[0];
  const saved = existing
    ? await updatePortalSettingsRow(org, existing.id!, {
        displayName, logoUrl, updatedByUserId: actor.userId,
      })
    : await insertPortalSettings({
        id: null, organizationId: org, displayName, logoUrl,
        updatedByUserId: actor.userId, createdAt: null, updatedAt: null,
      });
  await auditCalling(org, actor, ctx, 'portal.settings.update', 'portal_settings',
    String(saved!.id), 'success', null, { displayName, hasLogo: Boolean(logoUrl) });
  return { settings: { displayName: saved!.displayName, logoUrl: saved!.logoUrl } };
}

export async function createPortalApprovalItem(
  org: number, actor: PortalActor, ctx: PortalCtx, input: any
) {
  const client = await requirePortalClient(org, Number(input?.portalClientId));
  if (client.status === 'revoked') {
    throw portalBad('Portal client is revoked', 'PORTAL_CLIENT_REVOKED');
  }
  const title = requireText(input?.title, 'title');
  const description = input?.description ? String(input.description).slice(0, 5000) : null;
  let resourceType: string | null = null;
  let resourceId: string | null = null;
  if (input?.resourceType) {
    const grants = normalizeGrants([
      { resourceType: input.resourceType, resourceId: input.resourceId },
    ]);
    await assertGrantResourcesExist(org, grants);
    resourceType = grants[0].resourceType;
    resourceId = grants[0].resourceId ?? null;
  }
  const item = (await insertPortalApprovalItem({
    id: null, organizationId: org, portalClientId: client.id!, title,
    description, resourceType, resourceId, status: 'pending',
    decidedAt: null, decisionNote: null, createdByUserId: actor.userId,
    createdAt: null, updatedAt: null,
  }))!;
  await auditCalling(org, actor, ctx, 'portal.approval.create', 'portal_approval_item',
    String(item.id), 'success', null, { portalClientId: client.id, title });
  return { approvalItem: publicApprovalItem(item) };
}

export async function updatePortalFeedbackStatus(
  org: number, actor: PortalActor, ctx: PortalCtx, feedbackId: number, input: any
) {
  const status = String(input?.status || '').trim().toLowerCase();
  if (!['open', 'acknowledged', 'closed'].includes(status)) {
    throw portalBad('status must be open, acknowledged or closed');
  }
  const rows = await listPortalFeedback(org);
  const row = rows.find((f) => f.id === feedbackId);
  if (!row) throw portalNotFound('Portal feedback');
  const updated = await updatePortalFeedback(org, feedbackId, { status });
  await auditCalling(org, actor, ctx, 'portal.feedback.update', 'portal_feedback',
    String(feedbackId), 'success', null, { status });
  return { feedback: publicFeedback(updated!) };
}

// ---------------------------------------------------------------------------
// Portal client: magic-link acceptance + signed session
// ---------------------------------------------------------------------------

const PORTAL_ISSUER = 'mca-leads-suite';
const PORTAL_AUDIENCE = 'mca-client-portal';

export interface PortalSessionContext {
  organizationId: number;
  client: PortalClient;
  session: PortalSession;
  grants: PortalGrant[];
}

async function issuePortalSession(
  org: number, client: PortalClient, ctx: PortalCtx
): Promise<{ sessionToken: string; expiresAt: string }> {
  const secret = requirePortalConfigured();
  const ttl = portalSessionTtlSeconds();
  const jtiSecret = b64url(randomBytes(32));
  const expiresAt = new Date(Date.now() + ttl * 1000);
  const session = (await insertPortalSession({
    id: null, organizationId: org, portalClientId: client.id!,
    tokenHash: sha256Hex(jtiSecret), expiresAt, revokedAt: null,
    lastSeenAt: new Date(), ipAddress: ctx.ip ?? null,
    userAgent: ctx.userAgent ? String(ctx.userAgent).slice(0, 300) : null,
    createdAt: null, updatedAt: null,
  }))!;
  const sessionToken = await new SignJWT({
    org, client_id: client.id, session_id: session.id, jti_secret: jtiSecret,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(PORTAL_ISSUER)
    .setAudience(PORTAL_AUDIENCE)
    .setSubject(`portal:${client.id}`)
    .setIssuedAt()
    .setExpirationTime(`${ttl}s`)
    .sign(new TextEncoder().encode(secret));
  return { sessionToken, expiresAt: expiresAt.toISOString() };
}

export async function acceptPortalInvite(token: string, ctx: PortalCtx) {
  // Pre-organisation lookup: the invite token hash resolves the
  // org, so reads/writes here run in service RLS context —
  // migration 0014 FORCEs RLS with a 'service' allowance for
  // exactly this, like sophia_agents in 0013. Without it the
  // lookup would see zero rows once 0014 is applied.
  return runWithServiceContext(() => acceptPortalInviteInner(token, ctx));
}

async function acceptPortalInviteInner(token: string, ctx: PortalCtx) {
  requirePortalConfigured();
  const presented = String(token || '').trim();
  if (!presented.startsWith('mca_portal_') || presented.length < 30) {
    throw portalForbidden('Invalid or expired portal invite link', 'PORTAL_INVITE_INVALID');
  }
  let invites: PortalInvite[];
  try {
    invites = await findPortalInvitesByTokenHashServiceLookup(sha256Hex(presented));
  } catch (err: any) {
    if (err instanceof PortalSupportStoreUnavailableError) throw err;
    throw portalForbidden('Invalid or expired portal invite link', 'PORTAL_INVITE_INVALID');
  }
  const invite = invites.find((i) => secretMatchesHash(presented, i.tokenHash));
  const deny = async (reason: string) => {
    if (invite) {
      const client = await getPortalClient(invite.organizationId, invite.portalClientId)
        .catch(() => null);
      if (client) {
        await auditPortalAccess(invite.organizationId, client, ctx,
          'portal.invite.accept', 'portal_invite', String(invite.id),
          'denied', reason);
      }
    }
    throw portalForbidden('Invalid or expired portal invite link', 'PORTAL_INVITE_INVALID');
  };
  if (!invite) return deny('NOT_FOUND');
  if (invite!.status !== 'pending') return deny(`STATUS_${invite!.status.toUpperCase()}`);
  if (new Date(invite!.expiresAt).getTime() <= Date.now()) {
    await updatePortalInvite(invite!.organizationId, invite!.id!, { status: 'expired' })
      .catch(() => null);
    return deny('EXPIRED');
  }
  const org = invite!.organizationId;
  const client = await getPortalClient(org, invite!.portalClientId);
  if (!client || client.status === 'revoked') return deny('CLIENT_REVOKED');

  // Single-use: mark accepted before minting the session.
  await updatePortalInvite(org, invite!.id!, {
    status: 'accepted', acceptedAt: new Date(),
  });
  if (client!.status !== 'active') {
    await updatePortalClient(org, client!.id!, { status: 'active', lastSeenAt: new Date() });
    client!.status = 'active';
  }
  // Apply invite grants (idempotent against existing active grants).
  const existing = (await listPortalGrants(org)).filter(
    (g) => g.portalClientId === client!.id && !g.revokedAt
  );
  for (const g of normalizeGrants(invite!.grants)) {
    const dupe = existing.some(
      (e) => e.resourceType === g.resourceType && (e.resourceId ?? null) === (g.resourceId ?? null)
    );
    if (dupe) continue;
    await insertPortalGrant({
      id: null, organizationId: org, portalClientId: client!.id!,
      resourceType: g.resourceType, resourceId: g.resourceId ?? null,
      label: g.label ?? null, canApprove: Boolean(g.canApprove),
      grantedByUserId: invite!.createdByUserId, revokedAt: null,
      createdAt: null, updatedAt: null,
    });
  }
  const { sessionToken, expiresAt } = await issuePortalSession(org, client!, ctx);
  await auditPortalAccess(org, client!, ctx, 'portal.invite.accept',
    'portal_invite', String(invite!.id), 'success');
  const view = await portalDashboardView(
    await authenticatePortalSession(sessionToken, ctx), ctx, { skipAudit: true }
  );
  return { sessionToken, expiresAt, ...view };
}

/**
 * Authenticate a portal session JWT. Re-loads session + client +
 * grants from the store on every call: revocation/expiry apply
 * immediately. Any failure is the same 403 (no oracle).
 */
export async function authenticatePortalSession(
  token: string, ctx: PortalCtx
): Promise<PortalSessionContext> {
  // Pre-organisation lookup: the session token hash resolves the
  // org, so reads here run in service RLS context (migration 0014
  // phase 5 'service' allowance). The route layer switches to the
  // resolved org context for the handler afterwards.
  return runWithServiceContext(() => authenticatePortalSessionInner(token, ctx));
}

async function authenticatePortalSessionInner(
  token: string, ctx: PortalCtx
): Promise<PortalSessionContext> {
  const secret = portalSigningSecret();
  const presented = String(token || '').trim();
  if (!secret) {
    throw portalUnavailable(
      'Client portal is not configured in this environment (PORTAL_SIGNING_SECRET unset or shorter than 32 characters)',
      'PORTAL_NOT_CONFIGURED'
    );
  }
  const invalid = () =>
    portalForbidden('Invalid or expired portal session', 'PORTAL_SESSION_INVALID');
  if (!presented || presented.split('.').length !== 3) throw invalid();
  let payload: any;
  try {
    ({ payload } = await jwtVerify(presented, new TextEncoder().encode(secret), {
      issuer: PORTAL_ISSUER, audience: PORTAL_AUDIENCE, algorithms: ['HS256'],
    }));
  } catch {
    throw invalid();
  }
  const org = Number(payload.org);
  const clientId = Number(payload.client_id);
  const sessionId = Number(payload.session_id);
  const jtiSecret = String(payload.jti_secret || '');
  if (!Number.isInteger(org) || org <= 0 || !Number.isInteger(clientId) ||
      !Number.isInteger(sessionId) || !jtiSecret) {
    throw invalid();
  }
  let sessions: PortalSession[];
  try {
    sessions = await findPortalSessionsByTokenHashServiceLookup(sha256Hex(jtiSecret));
  } catch (err: any) {
    if (err instanceof PortalSupportStoreUnavailableError) throw err;
    throw invalid();
  }
  const session = sessions.find(
    (s) => s.id === sessionId && s.organizationId === org &&
      s.portalClientId === clientId && secretMatchesHash(jtiSecret, s.tokenHash)
  );
  if (!session) throw invalid();
  if (session.revokedAt) throw invalid();
  if (new Date(session.expiresAt).getTime() <= Date.now()) throw invalid();
  const client = await getPortalClient(org, clientId);
  if (!client || client.status === 'revoked') throw invalid();
  const grants = (await listPortalGrants(org)).filter(
    (g) => g.portalClientId === clientId && !g.revokedAt
  );
  // Best-effort last-seen (never blocks the request).
  void updatePortalSession(org, session.id!, { lastSeenAt: new Date() }).catch(() => null);
  void updatePortalClient(org, clientId, { lastSeenAt: new Date() }).catch(() => null);
  return { organizationId: org, client, session, grants };
}

export async function logoutPortalSession(pctx: PortalSessionContext, ctx: PortalCtx) {
  await updatePortalSession(pctx.organizationId, pctx.session.id!, {
    revokedAt: new Date(),
  });
  await auditPortalAccess(pctx.organizationId, pctx.client, ctx,
    'portal.session.logout', 'portal_session', String(pctx.session.id), 'success');
  return { loggedOut: true };
}

// ---------------------------------------------------------------------------
// Portal client: grant-scoped read views (every access audited)
// ---------------------------------------------------------------------------

function hasGrant(pctx: PortalSessionContext, resourceType: string, resourceId?: string | null) {
  return pctx.grants.some(
    (g) => g.resourceType === resourceType &&
      (resourceId === undefined || (g.resourceId ?? null) === (resourceId ?? null))
  );
}

async function requireGrant(
  pctx: PortalSessionContext, ctx: PortalCtx,
  resourceType: string, resourceId: string | null
) {
  if (!hasGrant(pctx, resourceType, resourceId)) {
    await auditPortalAccess(pctx.organizationId, pctx.client, ctx,
      'portal.resource.view', resourceType, resourceId ?? '',
      'denied', 'NO_GRANT');
    // Same 404 as a nonexistent resource: no existence oracle.
    throw portalNotFound('Resource');
  }
}

async function whiteLabel(org: number) {
  const settings = (await listPortalSettings(org).catch(() => []))[0];
  let orgName: string | null = null;
  let orgLogo: string | null = null;
  if (isDbConfigured && db) {
    try {
      const rows = await db.select().from(schema.organizations)
        .where(eq(schema.organizations.id, org)).limit(1);
      orgName = rows[0]?.name ?? null;
      orgLogo = rows[0]?.logoUrl ?? null;
    } catch { /* white-label falls back to settings only */ }
  }
  return {
    displayName: settings?.displayName || orgName || 'Client Portal',
    logoUrl: settings?.logoUrl || orgLogo || null,
  };
}

function portalLeadView(row: any) {
  // Deliberately minimal: no phone/email/address PII in portal views.
  return {
    id: Number(row.id),
    businessName: row.businessName ?? null,
    contactName: row.contactName ?? null,
    city: row.city ?? null,
    niche: row.niche ?? null,
    leadSource: row.leadSource ?? null,
    pipelineStage: row.leadStatus ?? row.pipelineStage ?? null,
    leadScore: row.leadScore ?? null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
  };
}

async function portalCampaignSummary(org: number, campaignId: number) {
  const campaign = await getCampaign(org, campaignId);
  if (!campaign) return null;
  const recipients = await listCampaignRecipients(org, campaignId).catch(() => []);
  const byStatus: Record<string, number> = {};
  for (const r of recipients as any[]) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  }
  return {
    id: campaign.id, name: campaign.name, channel: campaign.channel,
    status: campaign.status, subject: campaign.subject,
    audienceCount: campaign.audienceCount, eligibleCount: campaign.eligibleCount,
    blockedCount: campaign.blockedCount, recipientsByStatus: byStatus,
    scheduledAt: iso(campaign.scheduledAt), startedAt: iso(campaign.startedAt),
    completedAt: iso(campaign.completedAt), createdAt: iso(campaign.createdAt),
  };
}

export async function portalDashboardView(
  pctx: PortalSessionContext, ctx: PortalCtx, opts: { skipAudit?: boolean } = {}
) {
  const org = pctx.organizationId;
  const [label, approvals, feedback] = await Promise.all([
    whiteLabel(org),
    listPortalApprovalItems(org),
    listPortalFeedback(org),
  ]);
  const myApprovals = approvals.filter((a) => a.portalClientId === pctx.client.id);
  const summary: Record<string, unknown> = {};
  if (hasGrant(pctx, 'leads', null)) {
    const rows = await getDbLeads({ organizationId: org, limit: 25000, offset: 0 })
      .catch(() => []);
    const byStage: Record<string, number> = {};
    for (const r of rows as any[]) {
      const stage = r.leadStatus || 'Unknown';
      byStage[stage] = (byStage[stage] ?? 0) + 1;
    }
    summary.leads = { total: rows.length, byStage };
  }
  const campaignGrants = pctx.grants.filter((g) => g.resourceType === 'campaign');
  if (campaignGrants.length) {
    const campaigns = [];
    for (const g of campaignGrants) {
      const c = await portalCampaignSummary(org, Number(g.resourceId)).catch(() => null);
      if (c) campaigns.push(c);
    }
    summary.campaigns = campaigns;
  }
  if (!opts.skipAudit) {
    await auditPortalAccess(org, pctx.client, ctx, 'portal.dashboard.view',
      'portal_client', String(pctx.client.id), 'success');
  }
  return {
    whiteLabel: label,
    client: { id: pctx.client.id, name: pctx.client.name, email: pctx.client.email },
    grants: pctx.grants.map(publicPortalGrant),
    summary,
    approvalItems: myApprovals.map(publicApprovalItem),
    feedback: feedback
      .filter((f) => f.portalClientId === pctx.client.id)
      .map(publicFeedback),
  };
}

export async function portalResourceView(
  pctx: PortalSessionContext, ctx: PortalCtx,
  resourceType: string, resourceId: string
) {
  const org = pctx.organizationId;
  const type = String(resourceType || '').trim().toLowerCase();
  const id = String(resourceId || '').trim();
  if (!(PORTAL_RESOURCE_TYPES as readonly string[]).includes(type) || !/^\d+$/.test(id)) {
    throw portalNotFound('Resource');
  }
  await requireGrant(pctx, ctx, type, id);
  let resource: any = null;
  if (type === 'campaign') {
    resource = await portalCampaignSummary(org, Number(id));
  } else if (type === 'lead') {
    const rows = await getDbLeads({ organizationId: org, limit: 25000, offset: 0 })
      .catch(() => []);
    const row = (rows as any[]).find((r) => Number(r.id) === Number(id));
    resource = row ? portalLeadView(row) : null;
  } else if (type === 'report') {
    const snapshot = await getAttributionReportSnapshot(org, Number(id)).catch(() => null);
    resource = snapshot
      ? {
          id: snapshot.id, periodKey: snapshot.periodKey,
          createdAt: iso(snapshot.createdAt), payload: snapshot.payload,
        }
      : null;
  } else if (type === 'document') {
    const doc = await getDocumentRow(org, Number(id));
    resource = doc
      ? {
          id: doc.id, title: doc.title, category: doc.category,
          fileName: doc.fileName, mimeType: doc.mimeType,
          fileSize: doc.fileSize, createdAt: iso(doc.createdAt),
          note: 'Document metadata only; file download is not exposed through the portal.',
        }
      : null;
  }
  if (!resource) {
    await auditPortalAccess(org, pctx.client, ctx, 'portal.resource.view',
      type, id, 'denied', 'NOT_FOUND');
    throw portalNotFound('Resource');
  }
  await auditPortalAccess(org, pctx.client, ctx, 'portal.resource.view',
    type, id, 'success');
  return { resourceType: type, resource };
}

export async function portalLeadsView(pctx: PortalSessionContext, ctx: PortalCtx) {
  await requireGrant(pctx, ctx, 'leads', null);
  const rows = await getDbLeads({
    organizationId: pctx.organizationId, limit: 500, offset: 0,
  }).catch(() => []);
  await auditPortalAccess(pctx.organizationId, pctx.client, ctx,
    'portal.resource.view', 'leads', '', 'success', null, { count: rows.length });
  return { leads: (rows as any[]).map(portalLeadView), total: rows.length };
}

export async function decidePortalApproval(
  pctx: PortalSessionContext, ctx: PortalCtx, itemId: number, input: any
) {
  const org = pctx.organizationId;
  const decision = String(input?.decision || '').trim().toLowerCase();
  if (!['approved', 'rejected'].includes(decision)) {
    throw portalBad('decision must be "approved" or "rejected"');
  }
  const item = await getPortalApprovalItem(org, itemId);
  // Scoped to THIS client: another client's item is a plain 404.
  if (!item || item.portalClientId !== pctx.client.id) {
    await auditPortalAccess(org, pctx.client, ctx, 'portal.approval.decide',
      'portal_approval_item', String(itemId), 'denied', 'NOT_FOUND');
    throw portalNotFound('Approval item');
  }
  if (item.status !== 'pending') {
    throw portalBad(`Approval item already ${item.status}`, 'PORTAL_APPROVAL_DECIDED');
  }
  const updated = await updatePortalApprovalItem(org, itemId, {
    status: decision, decidedAt: new Date(),
    decisionNote: input?.note ? String(input.note).slice(0, 2000) : null,
  });
  await auditPortalAccess(org, pctx.client, ctx, 'portal.approval.decide',
    'portal_approval_item', String(itemId), 'success', null, { decision });
  return { approvalItem: publicApprovalItem(updated!) };
}

export async function submitPortalFeedback(
  pctx: PortalSessionContext, ctx: PortalCtx, input: any
) {
  const body = requireText(input?.body, 'body', 5000);
  const kind = String(input?.kind || 'comment').trim().toLowerCase();
  if (!['comment', 'feedback'].includes(kind)) {
    throw portalBad('kind must be "comment" or "feedback"');
  }
  let resourceType: string | null = null;
  let resourceId: string | null = null;
  if (input?.resourceType) {
    resourceType = String(input.resourceType).trim().toLowerCase();
    resourceId = input.resourceId == null ? null : String(input.resourceId).trim();
    // Feedback can only reference resources the client is granted.
    await requireGrant(pctx, ctx, resourceType, resourceId);
  }
  const row = (await insertPortalFeedback({
    id: null, organizationId: pctx.organizationId,
    portalClientId: pctx.client.id!, resourceType, resourceId,
    kind, body, status: 'open', createdAt: null, updatedAt: null,
  }))!;
  await auditPortalAccess(pctx.organizationId, pctx.client, ctx,
    'portal.feedback.submit', 'portal_feedback', String(row.id), 'success',
    null, { kind, resourceType, resourceId });
  return { feedback: publicFeedback(row) };
}
