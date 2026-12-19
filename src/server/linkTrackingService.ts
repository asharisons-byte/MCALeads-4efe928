/**
 * Tracked short links (Sprint 5 batch B, MCA-040).
 *
 * Links are created authenticated + org-scoped for SMS/email, resolve
 * publicly at GET /l/{code} (service-context lookup by code, then
 * immediately re-scoped to the owning org), and every click is an
 * org-scoped event carrying campaign/lead attribution from the link.
 *
 * Bot/prefetch honesty: mail scanners, link previewers and prefetch
 * requests are FLAGGED on the event (is_bot / is_prefetch + reason)
 * and reported separately — never silently dropped and never counted
 * as human clicks. Detection is heuristic (user-agent + prefetch
 * headers); the raw user-agent is kept so the flag can be audited.
 * IPs are stored only as a SHA-256 hash.
 */
import { createHash, randomBytes } from 'node:crypto';
import { getDbLeadById } from '../db/repository.js';
import { getCampaign } from '../db/leadManagementRepository.js';
import {
  findTrackedLinkByCodeServiceLookup,
  getTrackedLink,
  insertLinkClickEvent,
  insertTrackedLink,
  listLinkClickEvents,
  listTrackedLinks,
  updateTrackedLink,
  type LinkClickEvent,
  type TrackedLink,
} from '../db/callingRepository.js';
import {
  auditCalling,
  callingBad,
  callingConflict,
  callingNotFound,
  readDegradingCalling,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
export const TRACKED_LINK_CODE_LENGTH = 10;

export function generateLinkCode(): string {
  const bytes = randomBytes(TRACKED_LINK_CODE_LENGTH);
  let code = '';
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

/** Public short URL when TRACKED_LINK_BASE_URL is configured; else path only. */
export function trackedLinkUrl(code: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = String(env.TRACKED_LINK_BASE_URL || '').trim().replace(/\/+$/, '');
  return base ? `${base}/l/${code}` : `/l/${code}`;
}

function validateDestination(raw: unknown, env: NodeJS.ProcessEnv): string {
  const value = String(raw || '').trim();
  if (!value || value.length > 2048) {
    throw callingBad('destinationUrl is required (max 2048 characters)', 'LINK_DESTINATION_INVALID');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw callingBad('destinationUrl must be a valid absolute URL', 'LINK_DESTINATION_INVALID');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw callingBad('destinationUrl must be http(s)', 'LINK_DESTINATION_INVALID');
  }
  if (url.username || url.password) {
    throw callingBad('destinationUrl must not embed credentials', 'LINK_DESTINATION_INVALID');
  }
  // Optional operator allowlist: when set, only those hosts (or their
  // subdomains) may be tracked — prevents open-redirect abuse.
  const allowed = String(env.TRACKED_LINK_ALLOWED_HOSTS || '')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (allowed.length) {
    const host = url.hostname.toLowerCase();
    const ok = allowed.some((h) => host === h || host.endsWith(`.${h}`));
    if (!ok) {
      throw callingBad(
        `destinationUrl host ${host} is not in TRACKED_LINK_ALLOWED_HOSTS`,
        'LINK_DESTINATION_NOT_ALLOWED'
      );
    }
  }
  return url.toString();
}

async function assertLeadInOrg(organizationId: number, leadId: number | null) {
  if (leadId == null) return;
  const lead: any = await getDbLeadById(leadId).catch(() => null);
  if (!lead || lead.deletedAt || Number(lead.organizationId ?? organizationId) !== organizationId) {
    throw callingNotFound('Lead');
  }
}

async function assertCampaignInOrg(organizationId: number, campaignId: number | null) {
  if (campaignId == null) return;
  const campaign = await getCampaign(organizationId, campaignId).catch(() => null);
  if (!campaign) throw callingNotFound('Campaign');
}

export function publicTrackedLink(link: TrackedLink, env: NodeJS.ProcessEnv = process.env) {
  return {
    id: link.id,
    code: link.code,
    shortUrl: trackedLinkUrl(link.code, env),
    destinationUrl: link.destinationUrl,
    channel: link.channel,
    campaignId: link.campaignId,
    leadId: link.leadId,
    label: link.label,
    status: link.status,
    expiresAt: link.expiresAt?.toISOString() ?? null,
    createdByUserId: link.createdByUserId,
    createdAt: link.createdAt?.toISOString() ?? null,
    updatedAt: link.updatedAt?.toISOString() ?? null,
  };
}

export interface LinkClickStats {
  total: number;
  human: number;
  bot: number;
  prefetch: number;
  uniqueIpHashes: number;
  lastClickedAt: string | null;
}

export function clickStats(events: LinkClickEvent[]): LinkClickStats {
  let bot = 0;
  let prefetch = 0;
  let human = 0;
  const ips = new Set<string>();
  let last: Date | null = null;
  for (const e of events) {
    if (e.isPrefetch) prefetch += 1;
    else if (e.isBot) bot += 1;
    else human += 1;
    if (e.ipHash) ips.add(e.ipHash);
    const at = e.clickedAt ?? e.createdAt;
    if (at && (!last || at > last)) last = at;
  }
  return {
    total: events.length,
    human,
    bot,
    prefetch,
    uniqueIpHashes: ips.size,
    lastClickedAt: last?.toISOString() ?? null,
  };
}

export async function createTrackedLink(
  organizationId: number,
  actor: CallingActor,
  ctx: CallingCtx,
  input: any,
  env: NodeJS.ProcessEnv = process.env
) {
  const destinationUrl = validateDestination(input?.destinationUrl, env);
  const channel = ['sms', 'email', 'other'].includes(String(input?.channel))
    ? (String(input.channel) as TrackedLink['channel'])
    : 'sms';
  const campaignId = input?.campaignId != null ? Number(input.campaignId) : null;
  const leadId = input?.leadId != null ? Number(input.leadId) : null;
  if (campaignId != null && (!Number.isInteger(campaignId) || campaignId <= 0)) {
    throw callingBad('campaignId must be a positive integer');
  }
  if (leadId != null && (!Number.isInteger(leadId) || leadId <= 0)) {
    throw callingBad('leadId must be a positive integer');
  }
  await assertCampaignInOrg(organizationId, campaignId);
  await assertLeadInOrg(organizationId, leadId);
  let expiresAt: Date | null = null;
  if (input?.expiresAt) {
    expiresAt = new Date(input.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) throw callingBad('expiresAt must be a valid date');
  }
  const label = String(input?.label || '').trim().slice(0, 200) || null;

  // Code is globally unique (public resolution); retry on collision.
  let created: TrackedLink | null = null;
  for (let attempt = 0; attempt < 5 && !created; attempt++) {
    created = await insertTrackedLink({
      id: null, organizationId,
      code: generateLinkCode(),
      destinationUrl, channel, campaignId, leadId, label,
      status: 'active', expiresAt,
      createdByUserId: actor.userId, createdAt: null, updatedAt: null,
    });
  }
  if (!created) {
    throw callingConflict('Could not allocate a unique link code; retry', 'LINK_CODE_COLLISION');
  }
  await auditCalling(organizationId, actor, ctx, 'tracked_link.create', 'tracked_link',
    String(created.id), 'success', null, { channel, campaignId, leadId, code: created.code });
  return { link: publicTrackedLink(created, env) };
}

export async function listTrackedLinksView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [links, events] = await Promise.all([
      listTrackedLinks(organizationId),
      listLinkClickEvents(organizationId),
    ]);
    const byLink = new Map<number, LinkClickEvent[]>();
    for (const e of events) {
      const list = byLink.get(e.trackedLinkId) ?? [];
      list.push(e);
      byLink.set(e.trackedLinkId, list);
    }
    return links
      .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
      .map((link) => ({
        ...publicTrackedLink(link),
        clicks: clickStats(byLink.get(link.id!) ?? []),
      }));
  }, [] as any[]);
  return { storeAvailable, links: data };
}

export async function setTrackedLinkStatus(
  organizationId: number,
  actor: CallingActor,
  ctx: CallingCtx,
  linkId: number,
  input: any
) {
  const link = await getTrackedLink(organizationId, linkId);
  if (!link) throw callingNotFound('Tracked link');
  const status = String(input?.status || '');
  if (!['active', 'disabled'].includes(status)) {
    throw callingBad('status must be active|disabled');
  }
  const updated = await updateTrackedLink(organizationId, linkId, {
    status: status as TrackedLink['status'],
  });
  await auditCalling(organizationId, actor, ctx, 'tracked_link.status', 'tracked_link',
    String(linkId), 'success', null, { status });
  return { link: publicTrackedLink(updated!) };
}

/** Per-campaign / per-lead click attribution (human vs bot/prefetch split). */
export async function linkAttributionReport(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [links, events] = await Promise.all([
      listTrackedLinks(organizationId),
      listLinkClickEvents(organizationId),
    ]);
    const group = (keyOf: (e: LinkClickEvent) => number | null) => {
      const map = new Map<number, LinkClickEvent[]>();
      for (const e of events) {
        const key = keyOf(e);
        if (key == null) continue;
        const list = map.get(key) ?? [];
        list.push(e);
        map.set(key, list);
      }
      return [...map.entries()]
        .map(([id, list]) => ({ id, ...clickStats(list) }))
        .sort((a, b) => b.human - a.human || b.total - a.total);
    };
    return {
      links: links.length,
      totals: clickStats(events),
      byCampaign: group((e) => e.campaignId),
      byLead: group((e) => e.leadId),
      byChannel: ['sms', 'email', 'other'].map((channel) => ({
        channel,
        ...clickStats(events.filter((e) => e.channel === channel)),
      })),
    };
  }, {
    links: 0,
    totals: clickStats([]),
    byCampaign: [] as any[], byLead: [] as any[], byChannel: [] as any[],
  });
  return { storeAvailable, ...data };
}

// ---------------------------------------------------------------------------
// Bot / prefetch detection (heuristic, recorded — never silent)
// ---------------------------------------------------------------------------

const BOT_UA_PATTERNS: Array<[RegExp, string]> = [
  [/facebookexternalhit|facebot/i, 'facebook_link_preview'],
  [/twitterbot/i, 'twitter_link_preview'],
  [/slackbot|slack-imgproxy/i, 'slack_link_preview'],
  [/discordbot/i, 'discord_link_preview'],
  [/telegrambot/i, 'telegram_link_preview'],
  [/whatsapp/i, 'whatsapp_link_preview'],
  [/linkedinbot/i, 'linkedin_link_preview'],
  [/googlebot|bingbot|duckduckbot|baiduspider|yandexbot/i, 'search_crawler'],
  [/headlesschrome|phantomjs|puppeteer|playwright/i, 'headless_browser'],
  [/curl|wget|python-requests|python-urllib|go-http-client|okhttp|libwww|httpclient/i, 'http_client_library'],
  [/bot|crawler|spider|preview|scanner|monitor|uptime/i, 'generic_bot_user_agent'],
];

export function classifyClick(params: {
  userAgent?: string | null;
  headers?: Record<string, string | string[] | undefined>;
}): { isBot: boolean; botReason: string | null; isPrefetch: boolean } {
  const headers = params.headers ?? {};
  const header = (name: string) => {
    const v = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(v) ? v.join(',') : String(v || '');
  };
  const purpose = `${header('purpose')} ${header('sec-purpose')} ${header('x-purpose')} ${header('x-moz')}`.toLowerCase();
  const isPrefetch = purpose.includes('prefetch') || purpose.includes('prerender');
  const ua = String(params.userAgent || '').trim();
  if (!ua) {
    return { isBot: true, botReason: 'missing_user_agent', isPrefetch };
  }
  for (const [pattern, reason] of BOT_UA_PATTERNS) {
    if (pattern.test(ua)) return { isBot: true, botReason: reason, isPrefetch };
  }
  return { isBot: false, botReason: null, isPrefetch };
}

export function hashClickIp(ip: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const value = String(ip || '').trim();
  if (!value) return null;
  const salt = String(env.LINK_CLICK_IP_HASH_SALT || '');
  return createHash('sha256').update(`${salt}:${value}`, 'utf8').digest('hex');
}

export type ResolveLinkResult =
  | { outcome: 'redirect'; destinationUrl: string; linkId: number; organizationId: number }
  | { outcome: 'not_found' }
  | { outcome: 'gone'; reason: 'disabled' | 'expired' };

/**
 * Resolve a public short code: record the click (org-scoped via the
 * link row, with bot/prefetch flags + campaign/lead attribution), then
 * redirect. Disabled/expired links record nothing and answer gone.
 */
export async function resolveTrackedLink(params: {
  code: string;
  userAgent?: string | null;
  referer?: string | null;
  ip?: string | null;
  headers?: Record<string, string | string[] | undefined>;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<ResolveLinkResult> {
  const code = String(params.code || '').trim();
  if (!/^[A-Za-z0-9]{4,32}$/.test(code)) return { outcome: 'not_found' };
  const link = await findTrackedLinkByCodeServiceLookup(code).catch(() => null);
  if (!link) return { outcome: 'not_found' };
  const now = params.now ?? new Date();
  if (link.status === 'disabled') return { outcome: 'gone', reason: 'disabled' };
  if (link.status === 'expired' || (link.expiresAt && link.expiresAt <= now)) {
    if (link.status !== 'expired') {
      await updateTrackedLink(link.organizationId, link.id!, { status: 'expired' }).catch(() => null);
    }
    return { outcome: 'gone', reason: 'expired' };
  }
  const classification = classifyClick({
    userAgent: params.userAgent,
    headers: params.headers,
  });
  await insertLinkClickEvent({
    id: null,
    organizationId: link.organizationId,
    trackedLinkId: link.id!,
    leadId: link.leadId,
    campaignId: link.campaignId,
    channel: link.channel,
    userAgent: String(params.userAgent || '').slice(0, 512) || null,
    referer: String(params.referer || '').slice(0, 1024) || null,
    ipHash: hashClickIp(params.ip, params.env),
    isBot: classification.isBot,
    botReason: classification.botReason,
    isPrefetch: classification.isPrefetch,
    clickedAt: now,
    createdAt: null, updatedAt: null,
  });
  return {
    outcome: 'redirect',
    destinationUrl: link.destinationUrl,
    linkId: link.id!,
    organizationId: link.organizationId,
  };
}
