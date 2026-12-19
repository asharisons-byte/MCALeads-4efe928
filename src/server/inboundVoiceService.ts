/**
 * Inbound voice routing / IVR / voicemail (Sprint 5 batch A, MCA-036).
 *
 * CRITICAL ARCHITECTURE: Sophia AI runs on the operator's LOCAL HOME
 * PC. Nothing here dials into the PC and no inbound port on the PC is
 * required:
 * - The PC agent registers + heartbeats OUTBOUND to this app
 *   (POST /api/calling/agent/register|heartbeat, agent token auth,
 *   constant-time compare, hash-only storage) and POLLS for pending
 *   inbound-call work (GET /api/calling/agent/poll).
 * - Telnyx sends the inbound webhook to this app (existing
 *   /webhooks/telnyx/voice route, signature-verified). The org is
 *   identified by the CALLED number (routing config /
 *   org_sender_assignments / number pool / env bootstrap), the lead
 *   by the caller number. The call + routing decision are logged.
 * - If a Sophia agent is online (fresh heartbeat) and routing allows
 *   it, the call is offered to Sophia: the inbound_calls row is the
 *   work item the PC agent picks up on its next poll (seconds), and
 *   the caller hears the greeting meanwhile — never dead air. The
 *   existing Sophia backend shape (AI_BACKEND_URL + WEBAPP_SECRET,
 *   /health) is reported honestly; unconfigured/offline = fallback.
 * - Fallback is a configurable IVR (greeting, press-1 sales etc.,
 *   business-hours rules) then voicemail/message-taking, driven with
 *   documented Telnyx Call Control actions (answer / speak /
 *   gather_using_speak / record_start / hangup on
 *   {TELNYX_API_BASE_URL}/calls/{call_control_id}/actions/* — the
 *   hangup action shape already existed in telephony-server.ts; the
 *   others are the documented Programmable Voice commands). Without
 *   TELNYX_API_KEY no command is sent and that is logged honestly —
 *   the routing decision + task/notification still happen.
 * - Voicemail is metadata only (audio at Telnyx), transcription on
 *   demand reusing the MCA-035 provider contract, and every
 *   voicemail/missed call creates a follow-up task + notification.
 * - Post-call outcome/disposition/transcript/summary/recording
 *   metadata sync from the PC agent is authenticated, org-scoped and
 *   idempotent, and lands on the lead timeline.
 *
 * BATCH D SIP-TRUNK FIT (user-confirmed): inbound media arrives over
 * a Telnyx SIP trunk direct to the home-PC Sophia. MCA therefore does
 * NOT answer/speak/gather/record on a SIP leg (the PC owns that media
 * and this codebase has no call-control transfer action); it records
 * the SIP destination/trunk + heartbeat state with the routing
 * decision, expects the PC to answer within the configured ring
 * timeout while the agent heartbeat is fresh, and treats
 * no-answer/timeout/unreachable hangup evidence (cause + SIP response
 * code, read defensively) as a missed call with callback task +
 * notification. IVR/voicemail media fallback can only run on a leg
 * Telnyx delivers to the Voice API application (e.g. trunk failover /
 * no-answer routing configured in the Telnyx portal — operator to
 * verify); such a leg is recognised by an explicit failover/Voice-API
 * indication in the payload, or by arriving on a routing config with
 * no SIP destination. SIP credentials are never accepted or stored.
 */
import { createHash } from 'node:crypto';
import { db, isDbConfigured, schema } from '../db/index.js';
import { findLeadByPhone, getDbLeadById } from '../db/repository.js';
import {
  CallingStoreUnavailableError,
  findInboundCallsByCallControlIdServiceLookup,
  findSophiaAgentsByKeyServiceLookup,
  getInboundCall,
  getInboundRoutingConfig,
  getSophiaAgent,
  getVoicemailMessage,
  getCallFollowupTask,
  insertAgentCallSync,
  insertCallDispositionRecord,
  insertCallFollowupTask,
  insertCallNotification,
  insertInboundCall,
  insertInboundRoutingConfig,
  insertSophiaAgent,
  insertVoicemailMessage,
  isUuidString,
  listAgentCallSyncs,
  listCallFollowupTasks,
  listCallNotifications,
  listInboundCalls,
  listInboundRoutingConfigs,
  listSophiaAgents,
  listVoicemailMessages,
  resolveOrganizationByCalledNumber,
  resolveOrganizationBySipDestination,
  updateCallFollowupTask,
  updateCallNotification,
  updateInboundCall,
  updateInboundRoutingConfig,
  updateSophiaAgent,
  updateVoicemailMessage,
  type IvrMenuOption,
  type InboundCall,
  type InboundRoutingConfig,
  type InboundRoutingDecision,
  type SophiaAgent,
  type VoicemailMessage,
} from '../db/callingRepository.js';
import { normalizeE164 } from './senderRegistry.js';
import {
  fetchTelnyxRecordingOnDemand,
  transcriptionProviderConfigured,
} from './recordingService.js';
import {
  agentTokenMatches,
  assertNoSipCredentials,
  classifySipHangup,
  extractSipSignal,
  sipUriUserPart,
  validateSipDestination,
  validateSipFallbackMode,
  validateSipNoAnswerAction,
  validateSipRingTimeoutSeconds,
  type SipSignal,
  auditCalling,
  callingBad,
  callingConflict,
  callingForbidden,
  callingNotFound,
  callingUnavailable,
  callingConfigFromEnv,
  constantTimeEqual,
  generateAgentToken,
  hashAgentToken,
  isWithinBusinessHours,
  readDegradingCalling,
  validateBusinessHours,
  validateDisposition,
  validateTimezone,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';
import {
  activeSophiaConfig,
  agentConfigPayload,
  recordDisclosure,
} from './sophiaConfigService.js';
import { insertHumanHandoffRequest } from '../db/callingRepository.js';

// Test seam: mocked Telnyx Call Control / provider fetch (no real calls).
let fetchOverride: typeof fetch | null = null;
export function __setCallingFetchForTest(fn: typeof fetch | null) {
  fetchOverride = fn;
}
const doFetch = (input: any, init?: any) => (fetchOverride || fetch)(input, init);

// ---------------------------------------------------------------------------
// Home-PC agent registry: registration, heartbeat, freshness, auth
// ---------------------------------------------------------------------------

export function isAgentOnline(
  agent: Pick<SophiaAgent, 'status' | 'lastHeartbeatAt' | 'revokedAt'>,
  now: Date,
  freshSeconds: number
): boolean {
  if (agent.revokedAt || agent.status === 'revoked') return false;
  if (!agent.lastHeartbeatAt) return false;
  return now.getTime() - agent.lastHeartbeatAt.getTime() <= freshSeconds * 1000;
}

function publicAgent(agent: SophiaAgent, now: Date, freshSeconds: number) {
  const online = isAgentOnline(agent, now, freshSeconds);
  return {
    id: agent.id,
    name: agent.name,
    agentKey: agent.agentKey,
    // Honest status: derived from heartbeat freshness, not stored flag.
    status: agent.revokedAt ? 'revoked' : online ? 'online' : 'offline',
    online,
    capabilities: agent.capabilities ?? {},
    agentVersion: agent.agentVersion,
    lastHeartbeatAt: agent.lastHeartbeatAt?.toISOString() ?? null,
    heartbeatAgeSeconds: agent.lastHeartbeatAt
      ? Math.max(0, Math.round((now.getTime() - agent.lastHeartbeatAt.getTime()) / 1000))
      : null,
    registeredAt: agent.registeredAt?.toISOString() ?? null,
    revokedAt: agent.revokedAt?.toISOString() ?? null,
    hasToken: Boolean(agent.tokenHash),
  };
}

export async function listAgentsView(organizationId: number, env = process.env) {
  const config = callingConfigFromEnv(env);
  const now = new Date();
  const { data, storeAvailable } = await readDegradingCalling(
    () => listSophiaAgents(organizationId), [] as SophiaAgent[]
  );
  return {
    storeAvailable,
    heartbeatFreshSeconds: config.heartbeatFreshSeconds,
    aiBackendConfigured: Boolean(config.aiBackendUrl),
    envAgentTokenConfigured: Boolean(config.agentToken),
    agents: data.map((a) => publicAgent(a, now, config.heartbeatFreshSeconds)),
    note:
      'Sophia runs on the local home PC; inbound media arrives over the ' +
      'Telnyx SIP trunk direct to that PC. The PC agent connects OUTBOUND ' +
      'to this app (register/heartbeat/poll/sync). Online = heartbeat ' +
      'within the freshness window; a fresh heartbeat is not proof the ' +
      'SIP endpoint is registered — test calls verify that.',
  };
}

/**
 * Create an agent registration from the CRM (director/manager). The
 * token is returned ONCE; only its hash is stored. The operator puts
 * the token in the PC agent's local config.
 */
export async function createAgentRegistration(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const name = String(input?.name || '').trim();
  if (!name || name.length > 120) throw callingBad('Agent name is required (max 120 characters)');
  const agentKey = String(input?.agentKey || name)
    .trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(agentKey)) {
    throw callingBad('agentKey must be 2-64 chars of lowercase letters, digits, - or _');
  }
  const token = generateAgentToken();
  const created = await insertSophiaAgent({
    id: null, organizationId, name, agentKey,
    tokenHash: hashAgentToken(token),
    status: 'registered', capabilities: {}, agentVersion: null,
    lastHeartbeatAt: null, registeredAt: null, revokedAt: null,
    createdByUserId: actor.userId, createdAt: null, updatedAt: null,
  });
  if (!created) {
    throw callingConflict(
      `An agent with key "${agentKey}" already exists in this organisation`,
      'AGENT_KEY_EXISTS'
    );
  }
  await auditCalling(organizationId, actor, ctx, 'sophia_agent.register',
    'sophia_agent', String(created.id), 'success', null, { agentKey, name });
  return {
    agent: publicAgent(created, new Date(), callingConfigFromEnv().heartbeatFreshSeconds),
    // Shown once; store it in the PC agent config, it cannot be read back.
    agentToken: token,
    pcSetup: pcSetupSteps(agentKey),
  };
}

export function pcSetupSteps(agentKey = '<agent-key>'): string[] {
  return [
    'On the home PC, set the Sophia agent config: MCA_BASE_URL=<this app URL>, SOPHIA_AGENT_KEY=' + agentKey + ', SOPHIA_AGENT_TOKEN=<token shown once at registration>.',
    'The agent heartbeat/poll/sync connection to this app is outbound HTTPS only. Separately, Sophia on the PC must register/reach the Telnyx SIP trunk endpoint (SIP credentials stay on the PC and in Telnyx — never enter them in this app).',
    'Start the agent; it POSTs /api/calling/agent/register then /api/calling/agent/heartbeat. The Calling tab should show the agent Online within one heartbeat (heartbeat alone does not prove SIP registration).',
    'In Telnyx, assign the inbound number to the SIP connection/trunk that delivers to the home PC, set the webhook URL to <this app URL>/webhooks/telnyx/voice where the connection supports it, and record the SIP destination/trunk reference on the routing config in the Calling tab.',
    'Test both paths with real calls: agent running (Sophia answers over the SIP trunk) and agent stopped / PC unreachable (no-answer is logged with its SIP cause/code and a callback task is created; IVR/voicemail media needs Telnyx failover to a Voice API leg — verify that routing in the Telnyx portal).',
  ];
}

export async function revokeAgent(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const agent = await getSophiaAgent(organizationId, id);
  if (!agent) throw callingNotFound('Sophia agent');
  const updated = await updateSophiaAgent(organizationId, id, {
    status: 'revoked', revokedAt: new Date(), tokenHash: null,
  });
  await auditCalling(organizationId, actor, ctx, 'sophia_agent.revoke',
    'sophia_agent', String(id));
  return {
    agent: publicAgent(updated!, new Date(), callingConfigFromEnv().heartbeatFreshSeconds),
  };
}

export interface AgentAuthResult {
  organizationId: number;
  agent: SophiaAgent | null;
  via: 'per_org_token' | 'env_token';
}

/**
 * Authenticate a PC-agent request. Per-org token (hash compare,
 * constant-time) is preferred; the env SOPHIA_AGENT_TOKEN is the
 * single-tenant bootstrap and REQUIRES SOPHIA_AGENT_ORG_ID so it can
 * never float across tenants. Fail closed when neither is configured.
 */
export async function authenticateAgent(params: {
  agentKey?: string | null;
  token?: string | null;
  env?: NodeJS.ProcessEnv;
}): Promise<AgentAuthResult> {
  const env = params.env ?? process.env;
  const config = callingConfigFromEnv(env);
  const token = String(params.token || '').trim();
  const agentKey = String(params.agentKey || '').trim().toLowerCase();
  if (!token) {
    throw callingForbidden('Agent token is required', 'AGENT_TOKEN_REQUIRED');
  }
  if (agentKey) {
    const candidates = await findSophiaAgentsByKeyServiceLookup(agentKey).catch(
      (err: any) => {
        if (err instanceof CallingStoreUnavailableError) throw err;
        return [] as SophiaAgent[];
      }
    );
    for (const candidate of candidates) {
      if (candidate.revokedAt) continue;
      if (agentTokenMatches(token, candidate.tokenHash)) {
        return { organizationId: candidate.organizationId, agent: candidate, via: 'per_org_token' };
      }
    }
  }
  if (config.agentToken && constantTimeEqual(token, config.agentToken)) {
    if (!config.agentOrgId) {
      throw callingUnavailable(
        'SOPHIA_AGENT_TOKEN is set but SOPHIA_AGENT_ORG_ID is not; the env agent token is refused until its organisation is pinned',
        'AGENT_ORG_NOT_PINNED'
      );
    }
    // Env-token agent: materialise/refresh the registry row for that org.
    const key = agentKey || 'home-pc';
    const existing = (await findSophiaAgentsByKeyServiceLookup(key).catch(() => []))
      .find((a) => a.organizationId === config.agentOrgId && !a.revokedAt);
    return { organizationId: config.agentOrgId, agent: existing ?? null, via: 'env_token' };
  }
  throw callingForbidden('Invalid agent token', 'AGENT_TOKEN_INVALID');
}

async function touchAgent(
  auth: AgentAuthResult,
  input: any,
  now: Date
): Promise<SophiaAgent> {
  const capabilities =
    input?.capabilities && typeof input.capabilities === 'object' && !Array.isArray(input.capabilities)
      ? input.capabilities
      : undefined;
  const patch: Partial<SophiaAgent> = {
    status: 'online',
    lastHeartbeatAt: now,
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(input?.agentVersion ? { agentVersion: String(input.agentVersion).slice(0, 64) } : {}),
  };
  if (auth.agent?.id != null) {
    const updated = await updateSophiaAgent(auth.organizationId, auth.agent.id, {
      ...patch,
      registeredAt: auth.agent.registeredAt ?? now,
    });
    return updated ?? auth.agent;
  }
  // Env-token bootstrap with no registry row yet: create it so the UI
  // can show honest online/offline state.
  const agentKey = String(input?.agentKey || 'home-pc').trim().toLowerCase() || 'home-pc';
  const created = await insertSophiaAgent({
    id: null, organizationId: auth.organizationId,
    name: String(input?.name || 'Sophia (home PC)').slice(0, 120),
    agentKey, tokenHash: null, status: 'online',
    capabilities: capabilities ?? {},
    agentVersion: input?.agentVersion ? String(input.agentVersion).slice(0, 64) : null,
    lastHeartbeatAt: now, registeredAt: now, revokedAt: null,
    createdByUserId: null, createdAt: null, updatedAt: null,
  });
  if (created) return created;
  const existing = (await findSophiaAgentsByKeyServiceLookup(agentKey))
    .find((a) => a.organizationId === auth.organizationId);
  if (!existing) throw callingUnavailable('Agent registry unavailable', 'AGENT_REGISTRY_UNAVAILABLE');
  const updated = await updateSophiaAgent(auth.organizationId, existing.id!, patch);
  return updated ?? existing;
}

export async function agentRegisterOrHeartbeat(
  auth: AgentAuthResult, input: any, kind: 'register' | 'heartbeat'
) {
  const now = new Date();
  const agent = await touchAgent(auth, input, now);
  const config = callingConfigFromEnv();
  // Pending work for the PC: inbound calls routed to Sophia that have
  // not ended. This is the outbound-poll bridge to the home PC.
  // MCA-041: the PC agent runs the active published Sophia config;
  // poll/heartbeat is how it learns the current version + disclosure
  // script (outbound-only, no inbound PC connection).
  const activeConfig = await activeSophiaConfig(auth.organizationId).catch(() => null);
  const pending = (await listInboundCalls(auth.organizationId).catch(() => [] as InboundCall[]))
    .filter(
      (c) =>
        c.routingDecision === 'sophia' &&
        ['ringing', 'offered_to_sophia'].includes(c.status)
    )
    .map(publicInboundCall);
  return {
    ok: true,
    kind,
    organizationId: auth.organizationId,
    agent: publicAgent(agent, now, config.heartbeatFreshSeconds),
    heartbeatFreshSeconds: config.heartbeatFreshSeconds,
    recommendedHeartbeatSeconds: Math.max(10, Math.floor(config.heartbeatFreshSeconds / 3)),
    pendingInboundCalls: pending,
    sophiaConfig: agentConfigPayload(activeConfig),
    serverTime: now.toISOString(),
  };
}

export async function agentPoll(auth: AgentAuthResult) {
  return agentRegisterOrHeartbeat(auth, {}, 'heartbeat');
}

// ---------------------------------------------------------------------------
// Routing configs (per org / per called number)
// ---------------------------------------------------------------------------

const MENU_ACTIONS = ['sophia', 'voicemail', 'sales', 'support', 'repeat'] as const;

export const DEFAULT_MENU: IvrMenuOption[] = [
  { digit: '1', label: 'Sales', action: 'sales' },
  { digit: '2', label: 'Support', action: 'support' },
  { digit: '0', label: 'Leave a message', action: 'voicemail' },
];

function parseMenuOptions(input: any, existing?: IvrMenuOption[]): IvrMenuOption[] {
  if (input === undefined) return existing ?? DEFAULT_MENU;
  if (!Array.isArray(input)) throw callingBad('menuOptions must be a list');
  if (input.length > 10) throw callingBad('menuOptions may have at most 10 entries');
  const seen = new Set<string>();
  return input.map((raw: any, i: number) => {
    const digit = String(raw?.digit ?? '').trim();
    if (!/^[0-9*#]$/.test(digit)) throw callingBad(`menuOptions[${i}].digit must be a single DTMF digit`);
    if (seen.has(digit)) throw callingBad(`menuOptions digit "${digit}" is duplicated`);
    seen.add(digit);
    const action = String(raw?.action || '').trim();
    if (!(MENU_ACTIONS as readonly string[]).includes(action)) {
      throw callingBad(`menuOptions[${i}].action must be one of: ${MENU_ACTIONS.join(', ')}`);
    }
    const label = String(raw?.label || action).trim().slice(0, 80);
    return { digit, label, action: action as IvrMenuOption['action'] };
  });
}

function parseRoutingConfigInput(input: any, existing?: InboundRoutingConfig) {
  // SIP credentials/passwords are never accepted or stored in this
  // app (Telnyx + home PC only) — refused before anything is parsed.
  assertNoSipCredentials(input);
  const name = String(input?.name ?? existing?.name ?? 'Inbound routing').trim();
  if (!name || name.length > 120) throw callingBad('Routing config name is required (max 120 characters)');
  const greeting = String(
    input?.greeting ??
      existing?.greeting ??
      'Thanks for calling. Please hold while we connect you.'
  ).trim();
  if (!greeting || greeting.length > 1000) throw callingBad('greeting is required (max 1000 characters)');
  let calledNumberE164: string | null = existing?.calledNumberE164 ?? null;
  if (input?.calledNumberE164 !== undefined || input?.calledNumber !== undefined) {
    const raw = input.calledNumberE164 ?? input.calledNumber;
    if (raw === null || raw === '') calledNumberE164 = null;
    else {
      calledNumberE164 = normalizeE164(String(raw));
      if (!calledNumberE164) throw callingBad('calledNumberE164 is not a valid E.164 number');
    }
  }
  return {
    calledNumberE164,
    name,
    greeting,
    menuOptions: parseMenuOptions(input?.menuOptions, existing?.menuOptions),
    businessHours:
      input?.businessHours !== undefined
        ? validateBusinessHours(input.businessHours)
        : existing?.businessHours ?? {},
    timezone: validateTimezone(String(input?.timezone ?? existing?.timezone ?? 'America/New_York')),
    routeToSophia:
      input?.routeToSophia !== undefined ? Boolean(input.routeToSophia) : existing?.routeToSophia ?? true,
    voicemailEnabled:
      input?.voicemailEnabled !== undefined
        ? Boolean(input.voicemailEnabled)
        : existing?.voicemailEnabled ?? true,
    voicemailPrompt:
      input?.voicemailPrompt !== undefined
        ? String(input.voicemailPrompt || '').trim().slice(0, 1000) || null
        : existing?.voicemailPrompt ?? null,
    afterHoursPrompt:
      input?.afterHoursPrompt !== undefined
        ? String(input.afterHoursPrompt || '').trim().slice(0, 1000) || null
        : existing?.afterHoursPrompt ?? null,
    isActive:
      input?.isActive !== undefined ? Boolean(input.isActive) : existing?.isActive ?? true,
    // Batch D SIP-trunk config (destination/trunk reference only —
    // never credentials). Blank clears the field.
    sipDestination:
      input?.sipDestination !== undefined
        ? validateSipDestination(input.sipDestination)
        : existing?.sipDestination ?? null,
    sipTrunkId:
      input?.sipTrunkId !== undefined
        ? String(input.sipTrunkId || '').trim().slice(0, 128) || null
        : existing?.sipTrunkId ?? null,
    sipTrunkName:
      input?.sipTrunkName !== undefined
        ? String(input.sipTrunkName || '').trim().slice(0, 128) || null
        : existing?.sipTrunkName ?? null,
    sipRingTimeoutSeconds:
      input?.sipRingTimeoutSeconds !== undefined
        ? input.sipRingTimeoutSeconds === null || input.sipRingTimeoutSeconds === ''
          ? null
          : validateSipRingTimeoutSeconds(input.sipRingTimeoutSeconds)
        : existing?.sipRingTimeoutSeconds ?? null,
    sipFallbackMode:
      input?.sipFallbackMode !== undefined
        ? input.sipFallbackMode === null || input.sipFallbackMode === ''
          ? null
          : validateSipFallbackMode(input.sipFallbackMode)
        : existing?.sipFallbackMode ?? null,
    sipNoAnswerAction:
      input?.sipNoAnswerAction !== undefined
        ? input.sipNoAnswerAction === null || input.sipNoAnswerAction === ''
          ? null
          : validateSipNoAnswerAction(input.sipNoAnswerAction)
        : existing?.sipNoAnswerAction ?? null,
  };
}

function publicRoutingConfig(c: InboundRoutingConfig) {
  return {
    id: c.id, calledNumberE164: c.calledNumberE164, name: c.name,
    greeting: c.greeting, menuOptions: c.menuOptions ?? [],
    businessHours: c.businessHours ?? {}, timezone: c.timezone,
    routeToSophia: c.routeToSophia, voicemailEnabled: c.voicemailEnabled,
    voicemailPrompt: c.voicemailPrompt, afterHoursPrompt: c.afterHoursPrompt,
    isActive: c.isActive, archived: Boolean(c.archivedAt),
    sipDestination: c.sipDestination ?? null,
    sipTrunkId: c.sipTrunkId ?? null,
    sipTrunkName: c.sipTrunkName ?? null,
    sipRingTimeoutSeconds: c.sipRingTimeoutSeconds ?? null,
    sipFallbackMode: c.sipFallbackMode ?? null,
    sipNoAnswerAction: c.sipNoAnswerAction ?? null,
    // Honest label for the UI: destination configured in MCA is a
    // record of the trunk routing, not proof Telnyx/PC are set up.
    sipDestinationConfigured: Boolean(c.sipDestination),
    createdAt: c.createdAt?.toISOString() ?? null,
    updatedAt: c.updatedAt?.toISOString() ?? null,
  };
}

export async function listRoutingConfigsView(
  organizationId: number, env: NodeJS.ProcessEnv = process.env
) {
  const { data, storeAvailable } = await readDegradingCalling(
    () => listInboundRoutingConfigs(organizationId), [] as InboundRoutingConfig[]
  );
  const configs = data.filter((c) => !c.archivedAt);
  // Batch D SIP-trunk status for the Calling tab: heartbeat state,
  // whether a destination is recorded, and the last inbound leg that
  // arrived via SIP. All read from recorded rows — nothing inferred
  // about Telnyx/PC registration beyond what webhooks reported.
  const now = new Date();
  const freshSeconds = callingConfigFromEnv(env).heartbeatFreshSeconds;
  const agents = await listSophiaAgents(organizationId).catch(() => [] as SophiaAgent[]);
  const calls = await listInboundCalls(organizationId).catch(() => [] as InboundCall[]);
  const lastSipCall = [...calls]
    .filter((c) => c.transport === 'sip_trunk')
    .sort(
      (a, b) =>
        (b.startedAt?.getTime() ?? b.createdAt?.getTime() ?? 0) -
        (a.startedAt?.getTime() ?? a.createdAt?.getTime() ?? 0)
    )[0] ?? null;
  return {
    storeAvailable,
    configs: configs.map(publicRoutingConfig),
    sipTrunkStatus: {
      agentOnline: agents.some((a) => isAgentOnline(a, now, freshSeconds)),
      heartbeatFreshSeconds: freshSeconds,
      destinationConfigured: configs.some((c) => c.isActive && c.sipDestination),
      destinations: configs
        .filter((c) => c.isActive && c.sipDestination)
        .map((c) => ({
          configId: c.id, calledNumberE164: c.calledNumberE164,
          sipDestination: c.sipDestination, sipTrunkId: c.sipTrunkId ?? null,
          sipTrunkName: c.sipTrunkName ?? null,
        })),
      lastInboundViaSip: lastSipCall
        ? {
            inboundCallId: lastSipCall.id,
            fromNumber: lastSipCall.fromNumber,
            toNumber: lastSipCall.toNumber,
            sipDestination: lastSipCall.sipDestination ?? null,
            routingDecision: lastSipCall.routingDecision,
            status: lastSipCall.status,
            startedAt: lastSipCall.startedAt?.toISOString() ?? null,
          }
        : null,
      note:
        'Inbound media arrives over the Telnyx SIP trunk direct to the home PC. ' +
        'Agent online = fresh heartbeat to this app, not proof of SIP registration. ' +
        'MCA cannot reroute a SIP leg already delivered to the PC; IVR/voicemail ' +
        'media fallback needs a Telnyx failover leg to the Voice API application.',
    },
  };
}

export async function createRoutingConfig(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const parsed = parseRoutingConfigInput(input);
  const created = await insertInboundRoutingConfig({
    id: null, organizationId, ...parsed,
    createdByUserId: actor.userId, archivedAt: null,
    createdAt: null, updatedAt: null,
  });
  if (!created) throw callingConflict('Routing config could not be created', 'ROUTING_CREATE_FAILED');
  await auditCalling(organizationId, actor, ctx, 'inbound_routing.create',
    'inbound_routing_config', String(created.id), 'success', null,
    { calledNumberE164: parsed.calledNumberE164, name: parsed.name,
      sipDestination: parsed.sipDestination, sipTrunkId: parsed.sipTrunkId });
  return { config: publicRoutingConfig(created) };
}

export async function updateRoutingConfig(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number, input: any
) {
  const existing = await getInboundRoutingConfig(organizationId, id);
  if (!existing || existing.archivedAt) throw callingNotFound('Routing config');
  const parsed = parseRoutingConfigInput(input, existing);
  const updated = await updateInboundRoutingConfig(organizationId, id, parsed);
  await auditCalling(organizationId, actor, ctx, 'inbound_routing.update',
    'inbound_routing_config', String(id));
  return { config: publicRoutingConfig(updated!) };
}

export async function archiveRoutingConfig(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const existing = await getInboundRoutingConfig(organizationId, id);
  if (!existing || existing.archivedAt) throw callingNotFound('Routing config');
  await updateInboundRoutingConfig(organizationId, id, {
    archivedAt: new Date(), isActive: false,
  });
  await auditCalling(organizationId, actor, ctx, 'inbound_routing.archive',
    'inbound_routing_config', String(id));
  return { archived: true, configId: id };
}

async function resolveRoutingConfig(
  organizationId: number, calledNumberE164: string | null
): Promise<InboundRoutingConfig | null> {
  const configs = (await listInboundRoutingConfigs(organizationId).catch(
    () => [] as InboundRoutingConfig[]
  )).filter((c) => c.isActive && !c.archivedAt);
  return (
    configs.find((c) => c.calledNumberE164 && c.calledNumberE164 === calledNumberE164) ??
    configs.find((c) => !c.calledNumberE164) ??
    null
  );
}

// ---------------------------------------------------------------------------
// Routing decision (pure; exported for tests)
// ---------------------------------------------------------------------------

export interface RoutingDecision {
  decision: InboundRoutingDecision;
  reason: string;
  agentOnline: boolean;
  withinBusinessHours: boolean;
  /** SIP destination the decision was made for (batch D), if any. */
  sipDestination: string | null;
}

export function decideInboundRouting(params: {
  config: Pick<
    InboundRoutingConfig,
    'routeToSophia' | 'voicemailEnabled' | 'businessHours' | 'timezone' | 'menuOptions'
  > & Partial<Pick<
    InboundRoutingConfig,
    'sipDestination' | 'sipFallbackMode' | 'sipRingTimeoutSeconds'
  >> | null;
  agentOnline: boolean;
  now: Date;
  /** SIP destination reported by the webhook leg itself, if any. */
  sipDestination?: string | null;
}): RoutingDecision {
  const config = params.config;
  const sipDestination =
    params.sipDestination ?? config?.sipDestination ?? null;
  const sipNote = sipDestination
    ? ` SIP destination ${sipDestination}; agent heartbeat ${params.agentOnline ? 'fresh' : 'stale/absent'}.`
    : '';
  const within = config
    ? isWithinBusinessHours(config.businessHours, config.timezone, params.now)
    : true;
  if (!within) {
    return {
      decision: 'after_hours_voicemail',
      reason:
        'Outside configured business hours; after-hours prompt then voicemail.' +
        sipNote +
        (sipDestination
          ? ' On a SIP leg MCA cannot take the message itself; voicemail media needs a Telnyx failover leg to the Voice API application.'
          : ''),
      agentOnline: params.agentOnline,
      withinBusinessHours: false,
      sipDestination,
    };
  }
  const routeToSophia = config ? config.routeToSophia : true;
  if (routeToSophia && params.agentOnline) {
    return {
      decision: 'sophia',
      reason: sipDestination
        ? `Sophia home-PC agent heartbeat is fresh; expecting the PC to answer the SIP-trunk leg at ${sipDestination}` +
          (config?.sipRingTimeoutSeconds
            ? ` within the configured ${config.sipRingTimeoutSeconds}s ring timeout`
            : '') +
          '. MCA does not answer/speak on the SIP leg (PC owns the media).'
        : 'Sophia home-PC agent heartbeat is fresh; offering call to Sophia via agent poll',
      agentOnline: true,
      withinBusinessHours: true,
      sipDestination,
    };
  }
  // Batch D: with a SIP destination configured, the operator-chosen
  // fallback mode governs the offline decision (default IVR, matching
  // batch A). The decision is recorded honestly: MCA cannot reroute
  // the leg already delivered to the PC, so IVR/voicemail media runs
  // only if Telnyx failover delivers a Voice API leg.
  if (sipDestination && !params.agentOnline) {
    const fallback = config?.sipFallbackMode ?? 'ivr';
    return {
      decision: fallback,
      reason:
        `Sophia home-PC agent offline/unconfigured; SIP fallback mode is ${fallback}.` +
        sipNote +
        ' MCA cannot reroute a SIP leg already delivered to the PC and has no ' +
        'call-control transfer; fallback media requires Telnyx no-answer/failover ' +
        'routing to the Voice API application (verify in the Telnyx portal), ' +
        'otherwise the no-answer hangup is logged and a callback task is created.',
      agentOnline: false,
      withinBusinessHours: true,
      sipDestination,
    };
  }
  const hasMenu = (config?.menuOptions?.length ?? DEFAULT_MENU.length) > 0;
  if (hasMenu) {
    return {
      decision: 'ivr',
      reason: params.agentOnline
        ? 'Routing config does not route to Sophia; IVR menu'
        : 'Sophia home-PC agent offline/unconfigured; IVR fallback (caller never dead-airs)',
      agentOnline: params.agentOnline,
      withinBusinessHours: true,
      sipDestination,
    };
  }
  return {
    decision: 'voicemail',
    reason: 'No IVR menu configured; straight to voicemail/message-taking',
    agentOnline: params.agentOnline,
    withinBusinessHours: true,
    sipDestination,
  };
}

export function ivrPromptText(config: InboundRoutingConfig | null): string {
  const greeting =
    config?.greeting || 'Thanks for calling.';
  const menu = config?.menuOptions?.length ? config.menuOptions : DEFAULT_MENU;
  const options = menu.map((o) => `Press ${o.digit} for ${o.label}.`).join(' ');
  return `${greeting} ${options}`.slice(0, 3000);
}

export function voicemailPromptText(
  config: InboundRoutingConfig | null, afterHours: boolean
): string {
  if (afterHours && config?.afterHoursPrompt) return config.afterHoursPrompt;
  return (
    config?.voicemailPrompt ||
    'Please leave a message after the tone, including your name and the best number to reach you. We will call you back.'
  );
}

// ---------------------------------------------------------------------------
// Telnyx Call Control commands (documented Programmable Voice actions)
// ---------------------------------------------------------------------------

export interface CallControlResult {
  sent: boolean;
  action: string;
  status?: number;
  error?: string;
}

/**
 * POST {TELNYX_API_BASE_URL}/calls/{call_control_id}/actions/{action}.
 * Fail-closed without TELNYX_API_KEY: returns sent=false with the
 * reason instead of pretending the caller was answered.
 */
export async function sendCallControlCommand(
  callControlId: string,
  action: 'answer' | 'speak' | 'gather_using_speak' | 'record_start' | 'hangup',
  body: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<CallControlResult> {
  const config = callingConfigFromEnv(env);
  if (!config.telnyxApiKey) {
    return {
      sent: false, action,
      error: 'TELNYX_API_KEY not configured; call-control command not sent',
    };
  }
  const base = config.telnyxApiBaseUrl;
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return { sent: false, action, error: 'TELNYX_API_BASE_URL is not a valid URL' };
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    return { sent: false, action, error: 'TELNYX_API_BASE_URL must be https' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await doFetch(
      `${base}/calls/${encodeURIComponent(callControlId)}/actions/${action}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.telnyxApiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      }
    );
    if (!res.ok) {
      return { sent: false, action, status: res.status, error: `Telnyx HTTP ${res.status}` };
    }
    return { sent: true, action, status: res.status };
  } catch (err: any) {
    return { sent: false, action, error: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

async function answerAndSpeak(
  callControlId: string, text: string, env: NodeJS.ProcessEnv
): Promise<CallControlResult[]> {
  const results: CallControlResult[] = [];
  results.push(await sendCallControlCommand(callControlId, 'answer', {}, env));
  if (results[0].sent) {
    results.push(
      await sendCallControlCommand(
        callControlId, 'speak',
        { payload: text.slice(0, 3000), voice: callingConfigFromEnv(env).ivrVoice },
        env
      )
    );
  }
  return results;
}

async function startVoicemailRecording(
  callControlId: string,
  config: InboundRoutingConfig | null,
  afterHours: boolean,
  env: NodeJS.ProcessEnv
): Promise<CallControlResult[]> {
  const results = await answerAndSpeak(
    callControlId, voicemailPromptText(config, afterHours), env
  );
  if (results[0]?.sent) {
    // Recording lands back via call.recording.saved; audio stays at
    // Telnyx, we store metadata only.
    results.push(
      await sendCallControlCommand(
        callControlId, 'record_start',
        { format: 'mp3', channels: 'single' },
        env
      )
    );
  }
  return results;
}

// ---------------------------------------------------------------------------
// Lead timeline + missed-call task / notification
// ---------------------------------------------------------------------------

async function logLeadTimeline(params: {
  organizationId: number;
  leadId: number | null;
  title: string;
  description: string;
  metadata?: Record<string, unknown>;
}) {
  if (!params.leadId || !isDbConfigured || !db) return;
  try {
    await db.insert(schema.activities).values({
      organizationId: params.organizationId,
      leadId: params.leadId,
      activityType: 'inbound_call',
      title: params.title,
      description: params.description,
      metadata: params.metadata || {},
      createdAt: new Date(),
    } as any);
  } catch (err: any) {
    console.warn('[calling] timeline log skipped:', err?.message || err);
  }
}

async function createMissedCallTaskAndNotification(params: {
  organizationId: number;
  inboundCall: InboundCall;
  voicemailId?: number | null;
  kind: 'voicemail' | 'missed_call';
}): Promise<{ taskId: number | null; notificationId: number | null }> {
  const from = params.inboundCall.fromNumber || 'unknown caller';
  const title =
    params.kind === 'voicemail'
      ? `Call back ${from} — voicemail received`
      : `Call back ${from} — missed inbound call`;
  const task = await insertCallFollowupTask({
    id: null, organizationId: params.organizationId,
    leadId: params.inboundCall.leadId,
    inboundCallId: params.inboundCall.id,
    voicemailId: params.voicemailId ?? null,
    title,
    description:
      `Inbound call to ${params.inboundCall.toNumber || 'your number'} ` +
      `(${params.inboundCall.routingDecision}: ${params.inboundCall.routingReason || 'no reason recorded'}). ` +
      (params.kind === 'voicemail'
        ? 'Voicemail audio is held by Telnyx; open Calling → Voicemail to transcribe on demand.'
        : 'No voicemail was recorded.'),
    status: 'open', priority: 'high',
    dueAt: new Date(Date.now() + 4 * 3600 * 1000),
    assignedUserId: null, completedAt: null, completedByUserId: null,
    createdAt: null, updatedAt: null,
  }).catch(() => null);
  const notification = await insertCallNotification({
    id: null, organizationId: params.organizationId, userId: null,
    type: params.kind, title,
    message: task
      ? `Follow-up task #${task.id} created (due in 4 hours).`
      : 'Follow-up task could not be created; check the inbound log.',
    status: 'unread',
    relatedType: params.voicemailId ? 'voicemail' : 'inbound_call',
    relatedId: String(params.voicemailId ?? params.inboundCall.id ?? ''),
    readAt: null, createdAt: null, updatedAt: null,
  }).catch(() => null);
  return { taskId: task?.id ?? null, notificationId: notification?.id ?? null };
}

// ---------------------------------------------------------------------------
// Inbound webhook handling (called from telnyxVoiceWebhook, signature
// already verified there; service RLS context)
// ---------------------------------------------------------------------------

export interface InboundEventResult {
  handled: boolean;
  organizationId?: number;
  inboundCallId?: string | null;
  decision?: InboundRoutingDecision;
  reason?: string;
  commands?: CallControlResult[];
  voicemailId?: number | null;
  transport?: string | null;
  sipDestination?: string | null;
  agentOnline?: boolean;
  taskId?: number | null;
  notificationId?: number | null;
}

function publicInboundCall(c: InboundCall) {
  return {
    id: c.id, callControlId: c.callControlId,
    fromNumber: c.fromNumber, toNumber: c.toNumber, leadId: c.leadId,
    agentId: c.agentId, status: c.status,
    routingDecision: c.routingDecision, routingReason: c.routingReason,
    ivrChoice: c.ivrChoice, disposition: c.disposition, summary: c.summary,
    transcriptStatus: c.transcriptStatus, durationSeconds: c.durationSeconds,
    sophiaConfigVersion: c.sophiaConfigVersion ?? null,
    transport: c.transport ?? null,
    sipDestination: c.sipDestination ?? null,
    sipTrunkId: c.sipTrunkId ?? null,
    agentOnlineAtRouting: c.agentOnlineAtRouting ?? null,
    hangupCause: c.hangupCause ?? null,
    sipResponseCode: c.sipResponseCode ?? null,
    startedAt: c.startedAt?.toISOString() ?? null,
    answeredAt: c.answeredAt?.toISOString() ?? null,
    endedAt: c.endedAt?.toISOString() ?? null,
    createdAt: c.createdAt?.toISOString() ?? null,
  };
}

async function onlineAgentForOrg(
  organizationId: number, now: Date, env: NodeJS.ProcessEnv
): Promise<SophiaAgent | null> {
  const config = callingConfigFromEnv(env);
  const agents = await listSophiaAgents(organizationId).catch(() => [] as SophiaAgent[]);
  return (
    agents.find((a) => isAgentOnline(a, now, config.heartbeatFreshSeconds)) ?? null
  );
}

export async function handleInboundCallInitiated(params: {
  callControlId: string;
  callSessionId?: string | null;
  callLegId?: string | null;
  fromNumber?: string | null;
  toNumber?: string | null;
  eventId?: string | null;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  /** SIP-trunk signal extracted defensively from the webhook payload
   *  (batch D); absent = plain Voice API leg as in batch A. */
  sip?: SipSignal | null;
  /** Raw webhook payload, when the caller has it, for SIP extraction. */
  payload?: any;
}): Promise<InboundEventResult> {
  const env = params.env ?? process.env;
  const now = params.now ?? new Date();
  const sip = params.sip ?? (params.payload ? extractSipSignal(params.payload) : null);
  // A SIP URI in from/to carries the number in its user part.
  const toRaw = sipUriUserPart(params.toNumber) || params.toNumber;
  const fromRaw = sipUriUserPart(params.fromNumber) || params.fromNumber;
  const toE164 = normalizeE164(toRaw || '') || toRaw || null;
  const fromE164 = normalizeE164(fromRaw || '') || fromRaw || null;

  const [byNumber, bySipDestination] = await Promise.all([
    resolveOrganizationByCalledNumber(toE164, env).catch(() => null),
    resolveOrganizationBySipDestination(sip?.sipDestination).catch(() => null),
  ]);
  if (byNumber && bySipDestination &&
      byNumber.organizationId !== bySipDestination.organizationId) {
    // Called number and SIP destination point at different tenants:
    // never guess which one owns the call.
    return {
      handled: false,
      reason:
        'Called number and SIP destination resolve to different organisations; ' +
        'no routing applied (check the routing config / trunk assignment)',
      transport: 'sip_trunk',
      sipDestination: sip?.sipDestination ?? null,
    };
  }
  const resolved = byNumber ?? bySipDestination;
  if (!resolved) {
    // Never guess a tenant. The durable webhook event (recorded by the
    // caller) remains the replayable record; no routing commands are
    // sent for a number we cannot attribute.
    return {
      handled: false,
      reason: `Called number ${toE164 || 'unknown'} is not assigned to any organisation; no routing applied`,
      transport: sip?.viaSipTrunk ? 'sip_trunk' : 'call_control',
      sipDestination: sip?.sipDestination ?? null,
    };
  }
  const organizationId = resolved.organizationId;
  const [config, agent, lead, sophiaConfig] = await Promise.all([
    resolveRoutingConfig(organizationId, toE164),
    onlineAgentForOrg(organizationId, now, env),
    fromE164
      ? findLeadByPhone(fromE164, organizationId).catch(() => null)
      : Promise.resolve(null),
    // MCA-041: stamp the active published config version on the call.
    activeSophiaConfig(organizationId).catch(() => null),
  ]);
  const leadId =
    lead && !(lead as any).deletedAt && Number((lead as any).organizationId ?? organizationId) === organizationId
      ? Number((lead as any).id)
      : null;

  const sipDestination = sip?.sipDestination ?? config?.sipDestination ?? null;
  const viaSipTrunk = Boolean(sip?.viaSipTrunk || config?.sipDestination);
  const transport = viaSipTrunk ? 'sip_trunk' : 'call_control';
  // Media ownership: a SIP leg belongs to the home PC — MCA sends no
  // answer/speak/gather/record on it. Call Control media actions run
  // only on a Voice API leg: explicitly indicated failover/Voice-API
  // payload, or a config with no SIP destination (batch A behaviour).
  const mediaControl: 'sip_pc' | 'call_control' =
    sip?.mediaControl === 'call_control'
      ? 'call_control'
      : viaSipTrunk
        ? 'sip_pc'
        : 'call_control';

  const routing = decideInboundRouting({
    config, agentOnline: Boolean(agent), now, sipDestination,
  });
  const initialStatus =
    routing.decision === 'sophia'
      ? 'offered_to_sophia'
      : mediaControl === 'sip_pc'
        ? 'sip_fallback_expected'
        : 'ringing';

  let inboundCall: InboundCall | null = null;
  try {
    inboundCall = await insertInboundCall({
      id: null, organizationId,
      callControlId: params.callControlId,
      callSessionId: params.callSessionId ?? null,
      callLegId: params.callLegId ?? null,
      fromNumber: fromE164, toNumber: toE164,
      leadId, agentId: agent?.id ?? null,
      status: initialStatus,
      routingDecision: routing.decision,
      routingReason:
        `${routing.reason} (org via ${resolved.source}; transport ${transport}` +
        `${sip?.evidence?.length ? `; sip evidence: ${sip.evidence.join(', ')}` : ''})`,
      ivrChoice: null, disposition: null, summary: null,
      transcriptStatus: 'none', durationSeconds: null,
      sophiaConfigVersion: sophiaConfig?.version ?? null,
      transport,
      sipDestination,
      sipTrunkId: sip?.sipTrunkId ?? config?.sipTrunkId ?? null,
      agentOnlineAtRouting: Boolean(agent),
      hangupCause: null, sipResponseCode: null,
      startedAt: now, answeredAt: null, endedAt: null,
      sourceEventId: params.eventId ?? null,
      createdAt: null, updatedAt: null,
    });
    if (!inboundCall) {
      // Duplicate webhook for the same call: return the existing row.
      inboundCall =
        (await findInboundCallsByCallControlIdServiceLookup(params.callControlId))
          .find((c) => c.organizationId === organizationId) ?? null;
      return {
        handled: true, organizationId,
        inboundCallId: inboundCall?.id ?? null,
        decision: inboundCall?.routingDecision ?? routing.decision,
        reason: 'Duplicate inbound webhook; existing routing kept',
        commands: [],
        transport: inboundCall?.transport ?? transport,
        sipDestination: inboundCall?.sipDestination ?? sipDestination,
        agentOnline: Boolean(agent),
      };
    }
  } catch (err: any) {
    if (!(err instanceof CallingStoreUnavailableError)) throw err;
    // Pre-migration: routing decision still computed + commands still
    // attempted so the caller is answered; only persistence is missing.
    console.warn('[calling] inbound store unavailable (0013 not applied); routing without persistence');
  }

  await logLeadTimeline({
    organizationId, leadId,
    title: `Inbound call from ${fromE164 || 'unknown caller'}`,
    description: `Routed: ${routing.decision}. ${routing.reason}`,
    metadata: {
      callControlId: params.callControlId, decision: routing.decision,
      transport, sipDestination, agentOnline: Boolean(agent),
    },
  });

  let commands: CallControlResult[] = [];
  if (mediaControl === 'sip_pc') {
    // SIP leg delivered to the home PC: MCA cannot answer, speak,
    // gather, record or transfer it (no transfer action exists in
    // this codebase). Record the expectation only; the hangup /
    // recording / post-call-sync webhooks close the loop.
    commands = [];
  } else if (routing.decision === 'sophia') {
    // Answer + greeting while the PC agent picks the call up on poll.
    commands = await answerAndSpeak(
      params.callControlId,
      config?.greeting || 'Thanks for calling. One moment while we connect you.',
      env
    );
  } else if (routing.decision === 'ivr') {
    const menu = config?.menuOptions?.length ? config.menuOptions : DEFAULT_MENU;
    const answer = await sendCallControlCommand(params.callControlId, 'answer', {}, env);
    commands.push(answer);
    if (answer.sent) {
      commands.push(
        await sendCallControlCommand(
          params.callControlId, 'gather_using_speak',
          {
            payload: ivrPromptText(config),
            voice: callingConfigFromEnv(env).ivrVoice,
            valid_digits: menu.map((o) => o.digit).join(''),
            maximum_digits: 1,
            timeout_millis: 8000,
          },
          env
        )
      );
    }
  } else {
    // voicemail / after_hours_voicemail
    if (config && !config.voicemailEnabled) {
      commands = await answerAndSpeak(
        params.callControlId,
        voicemailPromptText(config, routing.decision === 'after_hours_voicemail'),
        env
      );
    } else {
      commands = await startVoicemailRecording(
        params.callControlId, config,
        routing.decision === 'after_hours_voicemail', env
      );
    }
  }

  if (inboundCall?.id != null && commands.some((c) => c.sent)) {
    await updateInboundCall(organizationId, inboundCall.id, {
      answeredAt: now,
      status: routing.decision === 'sophia' ? 'offered_to_sophia' : 'answered',
    }).catch(() => null);
  }
  await auditCalling(organizationId,
    { userId: null, email: null, role: 'system' }, { ip: null, userAgent: null },
    'inbound_call.route', 'inbound_call', String(inboundCall?.id ?? params.callControlId),
    commands.every((c) => c.sent) ? 'success' : 'failed',
    `${routing.decision}: ${routing.reason}` +
      (commands.some((c) => !c.sent)
        ? ` | commands not sent: ${commands.filter((c) => !c.sent).map((c) => `${c.action} (${c.error})`).join('; ')}`
        : ''),
    { fromNumber: fromE164, toNumber: toE164, leadId, transport,
      sipDestination, agentOnline: Boolean(agent),
      sipEvidence: sip?.evidence ?? [] });

  return {
    handled: true, organizationId,
    inboundCallId: inboundCall?.id ?? null,
    decision: routing.decision, reason: routing.reason, commands,
    transport, sipDestination, agentOnline: Boolean(agent),
  };
}

export async function handleInboundGatherEnded(params: {
  callControlId: string;
  digits?: string | null;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<InboundEventResult> {
  const env = params.env ?? process.env;
  const now = params.now ?? new Date();
  const call = (await findInboundCallsByCallControlIdServiceLookup(params.callControlId)
    .catch(() => [] as InboundCall[]))[0];
  if (!call) return { handled: false, reason: 'No inbound call record for gather event' };
  const organizationId = call.organizationId;
  const config = await resolveRoutingConfig(organizationId, call.toNumber);
  const menu = config?.menuOptions?.length ? config.menuOptions : DEFAULT_MENU;
  const digit = String(params.digits || '').trim().slice(0, 1);
  const option = menu.find((o) => o.digit === digit) ?? null;

  await updateInboundCall(organizationId, call.id!, {
    ivrChoice: digit || null,
    status: option ? `ivr_${option.action}` : 'ivr_no_choice',
  }).catch(() => null);
  await logLeadTimeline({
    organizationId, leadId: call.leadId,
    title: 'Inbound IVR choice',
    description: option
      ? `Caller pressed ${digit} (${option.label} → ${option.action}).`
      : 'Caller made no IVR choice; taking a message.',
    metadata: { callControlId: params.callControlId, digit: digit || null },
  });

  let commands: CallControlResult[] = [];
  if (option?.action === 'repeat') {
    commands = [
      await sendCallControlCommand(
        params.callControlId, 'gather_using_speak',
        {
          payload: ivrPromptText(config),
          voice: callingConfigFromEnv(env).ivrVoice,
          valid_digits: menu.map((o) => o.digit).join(''),
          maximum_digits: 1, timeout_millis: 8000,
        },
        env
      ),
    ];
  } else if (option?.action === 'sophia' || option?.action === 'sales' || option?.action === 'support') {
    const agent = await onlineAgentForOrg(organizationId, now, env);
    if (agent && (config?.routeToSophia ?? true)) {
      await updateInboundCall(organizationId, call.id!, {
        routingDecision: 'sophia', agentId: agent.id, status: 'offered_to_sophia',
        routingReason: `IVR ${option.label} routed to online Sophia agent`,
      }).catch(() => null);
      commands = [
        await sendCallControlCommand(
          params.callControlId, 'speak',
          { payload: 'One moment while we connect you.', voice: callingConfigFromEnv(env).ivrVoice },
          env
        ),
      ];
      return {
        handled: true, organizationId, inboundCallId: call.id,
        decision: 'sophia', reason: `IVR choice ${digit} → Sophia`, commands,
      };
    }
    // Sophia offline: sales/support choices fall through to voicemail
    // with a task, never dead air.
    commands = await startVoicemailRecording(params.callControlId, config, false, env);
    await updateInboundCall(organizationId, call.id!, {
      routingDecision: 'voicemail',
      routingReason: `IVR ${option.label} chosen but Sophia offline; voicemail + callback task`,
    }).catch(() => null);
  } else {
    commands = await startVoicemailRecording(params.callControlId, config, false, env);
    await updateInboundCall(organizationId, call.id!, {
      routingDecision: 'voicemail',
      routingReason: option
        ? `IVR ${option.label} → voicemail`
        : 'No IVR choice → voicemail',
    }).catch(() => null);
  }
  return {
    handled: true, organizationId, inboundCallId: call.id,
    decision: 'voicemail',
    reason: option ? `IVR choice ${digit} (${option.action})` : 'No IVR choice',
    commands,
  };
}

export async function handleInboundHangup(params: {
  callControlId: string;
  durationSeconds?: number | null;
  hangupCause?: string | null;
  now?: Date;
  /** SIP response code read defensively from the payload (batch D). */
  sipResponseCode?: number | string | null;
  sip?: SipSignal | null;
  payload?: any;
}): Promise<InboundEventResult> {
  const now = params.now ?? new Date();
  const call = (await findInboundCallsByCallControlIdServiceLookup(params.callControlId)
    .catch(() => [] as InboundCall[]))[0];
  if (!call) return { handled: false, reason: 'No inbound call record for hangup' };
  const alreadyEnded = Boolean(call.endedAt);
  const sip = params.sip ?? (params.payload ? extractSipSignal(params.payload) : null);
  const classification = classifySipHangup({
    hangupCause: params.hangupCause,
    sipResponseCode: params.sipResponseCode ?? call.sipResponseCode ?? null,
  });
  const transport =
    sip?.viaSipTrunk || call.transport === 'sip_trunk' ? 'sip_trunk' : call.transport ?? 'call_control';
  const sipDestination = sip?.sipDestination ?? call.sipDestination ?? null;
  const config = await resolveRoutingConfig(call.organizationId, call.toNumber)
    .catch(() => null);
  const noAnswerAction = config?.sipNoAnswerAction ?? 'voicemail';
  // A no-answer-like hangup on a leg Sophia never answered is a
  // missed call even when the routing decision was 'sophia' (the PC
  // was expected to answer over the SIP trunk and did not).
  const missedNoAnswer =
    classification.isNoAnswerLike && !call.answeredAt &&
    call.disposition == null;
  const status = missedNoAnswer
    ? classification.kind === 'unreachable'
      ? 'sip_unreachable'
      : classification.kind === 'busy'
        ? 'missed_busy'
        : 'missed_no_answer'
    : 'ended';
  const noAnswerNote = missedNoAnswer
    ? ` SIP ${classification.kind} hangup` +
      `${classification.sipResponseCode ? ` (SIP ${classification.sipResponseCode})` : ''}` +
      `${params.hangupCause ? ` cause ${params.hangupCause}` : ''}; ` +
      `agent heartbeat at routing was ${call.agentOnlineAtRouting ? 'fresh' : 'stale/absent'}.` +
      (noAnswerAction === 'task_only'
        ? ' No-answer action is task_only: callback task + notification created, no voicemail attempted.'
        : ` No-answer action is ${noAnswerAction}, but this leg has already ended, so MCA cannot ` +
          'speak/record on it and has no call-control transfer; voicemail/IVR media can only run ' +
          'on a Telnyx failover leg to the Voice API application, or from a recording webhook ' +
          'if Telnyx/the PC recorded a message. Callback task + notification created either way.')
    : '';
  const updated = alreadyEnded
    ? call
    : await updateInboundCall(call.organizationId, call.id!, {
        status,
        endedAt: now,
        durationSeconds: params.durationSeconds ?? call.durationSeconds,
        transport,
        sipDestination,
        sipTrunkId: sip?.sipTrunkId ?? call.sipTrunkId ?? null,
        hangupCause: params.hangupCause ?? call.hangupCause ?? null,
        sipResponseCode: classification.sipResponseCode,
        disposition: missedNoAnswer
          ? classification.disposition ?? call.disposition
          : call.disposition,
        routingReason: missedNoAnswer
          ? `${call.routingReason || ''}${noAnswerNote}`.trim()
          : call.routingReason,
      }).catch(() => null);
  const effective = updated ?? call;
  // Missed = no-answer-like hangup, or a non-Sophia leg that ended
  // with no voicemail. Idempotent: an existing voicemail or task for
  // this call (or a duplicate hangup webhook) creates nothing new.
  // The recording webhook, if one later arrives, reuses the task.
  let taskId: number | null = null;
  let notificationId: number | null = null;
  if (missedNoAnswer || effective.routingDecision !== 'sophia') {
    const voicemails = await listVoicemailMessages(call.organizationId).catch(
      () => [] as VoicemailMessage[]
    );
    const hasVoicemail = voicemails.some((v) => v.inboundCallId === call.id);
    const tasks = await listCallFollowupTasks(call.organizationId).catch(() => []);
    const existingTask = tasks.find((t) => t.inboundCallId === call.id);
    taskId = existingTask?.id ?? null;
    if (!hasVoicemail && !existingTask) {
      const created = await createMissedCallTaskAndNotification({
        organizationId: call.organizationId, inboundCall: effective, kind: 'missed_call',
      });
      taskId = created.taskId;
      notificationId = created.notificationId;
    }
  }
  if (!alreadyEnded) {
    await logLeadTimeline({
      organizationId: call.organizationId, leadId: call.leadId,
      title: missedNoAnswer ? 'Inbound call missed (no answer)' : 'Inbound call ended',
      description:
        `Duration ${effective.durationSeconds ?? 0}s. ` +
        `Hangup cause: ${params.hangupCause || 'unknown'}` +
        `${classification.sipResponseCode ? ` (SIP ${classification.sipResponseCode})` : ''}. ` +
        `Decision: ${effective.routingDecision}. Transport: ${transport}.` +
        (missedNoAnswer ? ' Callback task created.' : ''),
      metadata: {
        callControlId: params.callControlId, transport, sipDestination,
        sipResponseCode: classification.sipResponseCode,
        hangupKind: classification.kind, taskId,
      },
    });
    if (missedNoAnswer) {
      await auditCalling(call.organizationId,
        { userId: null, email: null, role: 'system' }, { ip: null, userAgent: null },
        'inbound_call.sip_no_answer', 'inbound_call', String(call.id),
        'failed', noAnswerNote.trim(),
        { transport, sipDestination, sipResponseCode: classification.sipResponseCode,
          hangupCause: params.hangupCause ?? null, noAnswerAction, taskId, notificationId });
    }
  }
  return {
    handled: true, organizationId: call.organizationId,
    inboundCallId: call.id, decision: effective.routingDecision,
    reason: missedNoAnswer
      ? `SIP ${classification.kind} no-answer recorded; callback task ${taskId ? `#${taskId}` : 'already existed'}`
      : 'Inbound call ended',
    transport, sipDestination,
    agentOnline: call.agentOnlineAtRouting ?? undefined,
    taskId, notificationId,
  };
}

/**
 * call.recording.saved for an inbound call that took a message:
 * create the voicemail metadata row + callback task + notification.
 * Idempotent per callControlId. Audio URLs from the payload are
 * deliberately NOT stored (Telnyx holds the audio).
 */
export async function handleInboundRecordingSaved(params: {
  callControlId: string;
  telnyxRecordingId?: string | null;
  durationSeconds?: number | null;
  now?: Date;
}): Promise<InboundEventResult> {
  const now = params.now ?? new Date();
  const call = (await findInboundCallsByCallControlIdServiceLookup(params.callControlId)
    .catch(() => [] as InboundCall[]))[0];
  if (!call) return { handled: false, reason: 'No inbound call record for recording' };
  // Batch D: a recording for a SIP no-answer leg (decision was
  // 'sophia', PC never answered, Telnyx/the PC recorded a message)
  // is a voicemail too. A normally-answered Sophia call recording
  // still belongs to call_recordings, not voicemail.
  const sipNoAnswerRecording =
    call.transport === 'sip_trunk' &&
    (['missed_no_answer', 'missed_busy', 'sip_unreachable', 'sip_fallback_expected']
      .includes(call.status) ||
      ['no_answer', 'busy', 'failed'].includes(String(call.disposition || '')));
  if (!['voicemail', 'after_hours_voicemail', 'ivr'].includes(call.routingDecision) &&
      !sipNoAnswerRecording) {
    return {
      handled: false, organizationId: call.organizationId, inboundCallId: call.id,
      reason: `Recording for a ${call.routingDecision} call is handled by call_recordings, not voicemail`,
    };
  }
  const existing = (await listVoicemailMessages(call.organizationId).catch(
    () => [] as VoicemailMessage[]
  )).find((v) => v.callControlId === params.callControlId);
  if (existing) {
    return {
      handled: true, organizationId: call.organizationId, inboundCallId: call.id,
      voicemailId: existing.id, reason: 'Voicemail already recorded (duplicate webhook)',
    };
  }
  const voicemail = await insertVoicemailMessage({
    id: null, organizationId: call.organizationId,
    inboundCallId: call.id, leadId: call.leadId,
    fromNumber: call.fromNumber, toNumber: call.toNumber,
    telnyxRecordingId: params.telnyxRecordingId ?? null,
    callControlId: params.callControlId,
    durationSeconds: params.durationSeconds ?? null,
    status: 'new', transcriptStatus: 'none',
    transcriptText: null, transcriptProvider: null,
    taskId: null, notificationId: null,
    receivedAt: now, listenedAt: null, listenedByUserId: null,
    createdAt: null, updatedAt: null,
  });
  if (!voicemail) return { handled: false, reason: 'Voicemail could not be recorded' };
  // Reuse the missed-call task when the no-answer hangup already
  // created one — one callback task per call, never two.
  const existingTasks = await listCallFollowupTasks(call.organizationId).catch(() => []);
  const existingTask = existingTasks.find((t) => t.inboundCallId === call.id);
  let taskId: number | null;
  let notificationId: number | null;
  if (existingTask) {
    taskId = existingTask.id;
    const notification = await insertCallNotification({
      id: null, organizationId: call.organizationId, userId: null,
      type: 'voicemail',
      title: `Call back ${call.fromNumber || 'unknown caller'} — voicemail received`,
      message: `Voicemail recorded for the missed SIP call; existing follow-up task #${existingTask.id} kept.`,
      status: 'unread', relatedType: 'voicemail', relatedId: String(voicemail.id),
      readAt: null, createdAt: null, updatedAt: null,
    }).catch(() => null);
    notificationId = notification?.id ?? null;
  } else {
    ({ taskId, notificationId } = await createMissedCallTaskAndNotification({
      organizationId: call.organizationId, inboundCall: call,
      voicemailId: voicemail.id, kind: 'voicemail',
    }));
  }
  await updateVoicemailMessage(call.organizationId, voicemail.id!, {
    taskId, notificationId,
  }).catch(() => null);
  await logLeadTimeline({
    organizationId: call.organizationId, leadId: call.leadId,
    title: 'Voicemail received',
    description:
      `Voicemail from ${call.fromNumber || 'unknown caller'} ` +
      `(${params.durationSeconds ?? 0}s). Audio held by Telnyx; callback task created.`,
    metadata: { callControlId: params.callControlId, voicemailId: voicemail.id },
  });
  await auditCalling(call.organizationId,
    { userId: null, email: null, role: 'system' }, { ip: null, userAgent: null },
    'voicemail.received', 'voicemail', String(voicemail.id), 'success', null,
    { fromNumber: call.fromNumber, taskId, notificationId });
  return {
    handled: true, organizationId: call.organizationId, inboundCallId: call.id,
    voicemailId: voicemail.id, decision: call.routingDecision,
    reason: 'Voicemail recorded; callback task + notification created',
  };
}

// ---------------------------------------------------------------------------
// Post-call sync from the home-PC agent (authenticated, org-scoped,
// idempotent) -> lead timeline
// ---------------------------------------------------------------------------

function disclosureViolationNote(disclosed: boolean, required: boolean): string | null {
  if (disclosed) return null;
  return required
    ? 'Disclosure required by active Sophia config; agent did not report it as given.'
    : 'Disclosure not required by active Sophia config; agent did not report it as given.';
}

export async function syncAgentCallResult(auth: AgentAuthResult, input: any) {
  const organizationId = auth.organizationId;
  // SIP credentials are never accepted here either (PC/Telnyx only).
  assertNoSipCredentials(input);
  const idempotencyKey = String(input?.idempotencyKey || '').trim();
  if (!idempotencyKey) {
    throw callingBad('idempotencyKey is required', 'SYNC_IDEMPOTENCY_KEY_REQUIRED');
  }
  const disposition = input?.disposition
    ? validateDisposition(input.disposition)
    : null;
  const outcome = String(input?.outcome || '').trim().slice(0, 200) || null;
  const summary = String(input?.summary || '').trim().slice(0, 10000) || null;
  const transcript = String(input?.transcript || '').trim().slice(0, 100000) || null;
  const durationSeconds =
    input?.durationSeconds != null && Number.isFinite(Number(input.durationSeconds))
      ? Math.max(0, Math.round(Number(input.durationSeconds)))
      : null;

  // Resolve lead + inbound call inside the agent's org only.
  let leadId: number | null = null;
  if (input?.leadId != null) {
    const lead: any = await getDbLeadById(input.leadId).catch(() => null);
    if (!lead || lead.deletedAt || Number(lead.organizationId ?? organizationId) !== organizationId) {
      throw callingNotFound('Lead');
    }
    leadId = Number(lead.id);
  }
  let inboundCall: InboundCall | null = null;
  const externalCallId =
    String(input?.callControlId || input?.externalCallId || '').trim() || null;
  if (input?.inboundCallId != null) {
    if (!isUuidString(input.inboundCallId)) {
      throw callingBad('inboundCallId must be a UUID', 'INBOUND_CALL_ID_INVALID');
    }
    inboundCall = await getInboundCall(organizationId, input.inboundCallId.trim());
    if (!inboundCall) throw callingNotFound('Inbound call');
  } else if (externalCallId) {
    inboundCall =
      (await findInboundCallsByCallControlIdServiceLookup(externalCallId).catch(
        () => [] as InboundCall[]
      )).find((c) => c.organizationId === organizationId) ?? null;
  }
  if (inboundCall && !leadId) leadId = inboundCall.leadId;
  if (!leadId && !inboundCall) {
    throw callingBad('leadId or inboundCallId/callControlId is required so the sync lands on a timeline');
  }

  // MCA-041: stamp the active published Sophia config version; the
  // agent may also report the version it actually ran — the stamp is
  // the server-side active version, the reported one is audited.
  const activeConfig = await activeSophiaConfig(organizationId).catch(() => null);
  const reportedConfigVersion =
    input?.sophiaConfigVersion != null && Number.isFinite(Number(input.sophiaConfigVersion))
      ? Math.round(Number(input.sophiaConfigVersion)) : null;
  // Provider/agent-reported metrics only; absent = NULL, never invented.
  const latencyMs =
    input?.latencyMs != null && Number.isFinite(Number(input.latencyMs)) && Number(input.latencyMs) >= 0
      ? Math.round(Number(input.latencyMs)) : null;
  const bargeInCount =
    input?.bargeInCount != null && Number.isFinite(Number(input.bargeInCount)) && Number(input.bargeInCount) >= 0
      ? Math.round(Number(input.bargeInCount)) : null;

  // Batch D transport stamp: what the PC agent reports wins, then
  // the inbound leg's recorded transport/destination, then the
  // routing config for the called number. Unknown stays NULL.
  const reportedTransport = String(input?.transport || '').trim().toLowerCase();
  if (reportedTransport && !['sip_trunk', 'call_control'].includes(reportedTransport)) {
    throw callingBad(
      'transport must be sip_trunk or call_control',
      'TRANSPORT_INVALID'
    );
  }
  const reportedSipDestination =
    input?.sipDestination !== undefined
      ? validateSipDestination(input.sipDestination)
      : null;
  let syncTransport: string | null =
    reportedTransport || inboundCall?.transport || null;
  let syncSipDestination: string | null =
    reportedSipDestination ?? inboundCall?.sipDestination ?? null;
  if (!syncTransport || (syncTransport === 'sip_trunk' && !syncSipDestination)) {
    const syncConfig = await resolveRoutingConfig(
      organizationId, inboundCall?.toNumber ?? null
    ).catch(() => null);
    if (syncConfig?.sipDestination) {
      syncTransport = syncTransport || 'sip_trunk';
      syncSipDestination = syncSipDestination ?? syncConfig.sipDestination;
    }
  }
  if (syncTransport !== 'sip_trunk') syncSipDestination = reportedSipDestination;

  const payloadHash = createHash('sha256')
    .update(JSON.stringify({ outcome, disposition, summary, transcript, durationSeconds }))
    .digest('hex');
  const inserted = await insertAgentCallSync({
    id: null, organizationId,
    agentId: auth.agent?.id ?? null,
    leadId, inboundCallId: inboundCall?.id ?? null,
    idempotencyKey, externalCallId, outcome, disposition, summary,
    transcript, durationSeconds,
    recordingTelnyxId: String(input?.recordingTelnyxId || '').trim() || null,
    recordingCallControlId:
      String(input?.recordingCallControlId || externalCallId || '').trim() || null,
    payloadHash,
    sophiaConfigVersionId: activeConfig?.id ?? null,
    sophiaConfigVersion: activeConfig?.version ?? reportedConfigVersion,
    latencyMs, bargeInCount,
    transport: syncTransport as any,
    sipDestination: syncSipDestination,
    createdAt: null, updatedAt: null,
  });
  if (!inserted) {
    const existing = (await listAgentCallSyncs(organizationId))
      .find((s) => s.idempotencyKey === idempotencyKey);
    return {
      duplicate: true,
      syncId: existing?.id ?? null,
      transport: existing?.transport ?? syncTransport,
      sipDestination: existing?.sipDestination ?? syncSipDestination,
      note: 'Same idempotencyKey already synced; timeline not duplicated.',
    };
  }

  if (inboundCall?.id != null) {
    await updateInboundCall(organizationId, inboundCall.id, {
      status: 'ended',
      endedAt: inboundCall.endedAt ?? new Date(),
      disposition: disposition ?? inboundCall.disposition,
      summary: summary ?? inboundCall.summary,
      transcriptStatus: transcript ? 'stored' : inboundCall.transcriptStatus,
      durationSeconds: durationSeconds ?? inboundCall.durationSeconds,
      agentId: auth.agent?.id ?? inboundCall.agentId,
      sophiaConfigVersion:
        inboundCall.sophiaConfigVersion ?? activeConfig?.version ?? reportedConfigVersion,
      transport: inboundCall.transport ?? (syncTransport as any),
      sipDestination: inboundCall.sipDestination ?? syncSipDestination,
    }).catch(() => null);
  }
  if (disposition) {
    const dispositionRecord = await insertCallDispositionRecord({
      id: null, organizationId, leadId,
      inboundCallId: inboundCall?.id ?? null, dialerItemId: null,
      disposition, note: summary,
      recordedByUserId: null,
      recordedByLabel: `Sophia agent (${auth.agent?.agentKey || 'home-pc'})`,
      createdAt: null, updatedAt: null,
    }).catch(() => null);
    // MCA-050: appointment_booked queues calendar/connector sync +
    // meeting.booked webhook; never throws into the sync path.
    if (disposition === 'appointment_booked') {
      try {
        const { onMeetingBooked } = await import('./connectorService.js');
        await onMeetingBooked({
          organizationId, leadId,
          dispositionRecordId: dispositionRecord?.id ?? null,
          sourceRef: `agent-sync-${inserted.id}`,
          note: summary,
          startsAt: input?.meetingStartsAt ? new Date(input.meetingStartsAt) : undefined,
        });
      } catch (err: any) {
        console.error('[connectors] meeting-booked hook failed', err?.message || err);
      }
    }
  }
  await logLeadTimeline({
    organizationId, leadId,
    title: `Sophia call outcome: ${outcome || disposition || 'completed'}`,
    description:
      [summary, disposition ? `Disposition: ${disposition}.` : null,
       durationSeconds != null ? `Duration: ${durationSeconds}s.` : null]
        .filter(Boolean).join(' ') || 'Post-call sync received from the home-PC agent.',
    metadata: {
      syncId: inserted.id, externalCallId,
      transcriptStored: Boolean(transcript),
      recordingTelnyxId: inserted.recordingTelnyxId,
      transport: syncTransport, sipDestination: syncSipDestination,
    },
  });
  // MCA-042 disclosure enforcement record: the agent reports whether
  // the disclosure script was actually given. Required-but-not-
  // disclosed is logged as a violation and audited denied — never
  // assumed disclosed.
  const disclosureInput = input?.disclosure ?? {};
  const disclosed = disclosureInput.disclosed === true || input?.disclosed === true;
  const disclosureRequired = activeConfig?.disclosureRequired ?? true;
  const { violation: disclosureViolation } = await recordDisclosure({
    organizationId,
    callRefType: 'agent_sync',
    callRefId: String(inserted.id),
    leadId,
    disclosed,
    disclosedAt: disclosureInput.disclosedAt ? new Date(disclosureInput.disclosedAt) : null,
    scriptVersion:
      disclosureInput.scriptVersion != null
        ? Number(disclosureInput.scriptVersion)
        : (activeConfig?.version ?? reportedConfigVersion),
    scriptText: activeConfig?.disclosureScript ?? null,
    required: disclosureRequired,
    source: 'sophia_sync',
    notes: disclosureViolationNote(disclosed, disclosureRequired),
  }).catch(() => ({ violation: disclosureRequired && !disclosed }));
  if (disclosureViolation) {
    await auditCalling(organizationId,
      { userId: null, email: null, role: 'sophia_agent' }, { ip: null, userAgent: null },
      'sophia_agent.disclosure_violation', 'agent_call_sync', String(inserted.id),
      'denied', 'AI disclosure required by active Sophia config but not reported as given',
      { leadId, sophiaConfigVersion: activeConfig?.version ?? null });
  }

  // MCA-042 human handoff requested during the call.
  let handoffId: number | null = null;
  if (input?.handoff?.requested === true || input?.handoffRequested === true) {
    const handoff = await insertHumanHandoffRequest({
      id: null, organizationId, leadId,
      inboundCallId: inboundCall?.id ?? null, dialerItemId: null,
      conversationKey: null,
      reason: String(input?.handoff?.reason || input?.handoffReason || 'Sophia requested human handoff').slice(0, 1000),
      priority: ['low', 'normal', 'high', 'urgent'].includes(String(input?.handoff?.priority))
        ? input.handoff.priority : 'normal',
      status: 'queued',
      requestedByLabel: `Sophia agent (${auth.agent?.agentKey || 'home-pc'})`,
      assignedUserId: null, acceptedByUserId: null, acceptedAt: null,
      outcome: null, completedAt: null, createdAt: null, updatedAt: null,
    }).catch(() => null);
    handoffId = handoff?.id ?? null;
  }

  await auditCalling(organizationId,
    { userId: null, email: null, role: 'sophia_agent' }, { ip: null, userAgent: null },
    'sophia_agent.call_sync', 'agent_call_sync', String(inserted.id), 'success', null,
    { leadId, inboundCallId: inboundCall?.id ?? null, disposition, outcome,
      sophiaConfigVersion: activeConfig?.version ?? reportedConfigVersion,
      reportedConfigVersion, disclosed, disclosureViolation, handoffId,
      transport: syncTransport, sipDestination: syncSipDestination });
  return {
    duplicate: false, syncId: inserted.id, leadId,
    inboundCallId: inboundCall?.id ?? null,
    sophiaConfigVersion: activeConfig?.version ?? reportedConfigVersion,
    disclosed, disclosureRequired, disclosureViolation, handoffId,
    transport: syncTransport, sipDestination: syncSipDestination,
  };
}

// ---------------------------------------------------------------------------
// CRM views + voicemail / task / notification actions
// ---------------------------------------------------------------------------

export async function listInboundCallsView(organizationId: number, limit = 100) {
  const { data, storeAvailable } = await readDegradingCalling(
    () => listInboundCalls(organizationId), [] as InboundCall[]
  );
  const sorted = [...data].sort(
    (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0)
  );
  return {
    storeAvailable,
    total: sorted.length,
    calls: sorted.slice(0, Math.min(Math.max(limit, 1), 500)).map(publicInboundCall),
  };
}

function publicVoicemail(v: VoicemailMessage) {
  return {
    id: v.id, inboundCallId: v.inboundCallId, leadId: v.leadId,
    fromNumber: v.fromNumber, toNumber: v.toNumber,
    // Metadata only: audio stays at Telnyx, no download URL is stored
    // or returned. Playback/transcription fetch on demand.
    telnyxRecordingId: v.telnyxRecordingId,
    callControlId: v.callControlId,
    durationSeconds: v.durationSeconds, status: v.status,
    transcriptStatus: v.transcriptStatus,
    transcriptText: v.transcriptText,
    transcriptProvider: v.transcriptProvider,
    taskId: v.taskId, notificationId: v.notificationId,
    receivedAt: v.receivedAt?.toISOString() ?? null,
    listenedAt: v.listenedAt?.toISOString() ?? null,
  };
}

export async function listVoicemailsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(
    () => listVoicemailMessages(organizationId), [] as VoicemailMessage[]
  );
  return {
    storeAvailable,
    transcriptionConfigured: transcriptionProviderConfigured(),
    voicemails: [...data]
      .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
      .map(publicVoicemail),
    note: 'Voicemail audio is stored by Telnyx, not in this app. Transcription is on demand.',
  };
}

export async function updateVoicemailStatus(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  id: number, input: any
) {
  const voicemail = await getVoicemailMessage(organizationId, id);
  if (!voicemail) throw callingNotFound('Voicemail');
  const status = String(input?.status || '').trim();
  if (!['new', 'listened', 'archived'].includes(status)) {
    throw callingBad('status must be new, listened or archived');
  }
  const updated = await updateVoicemailMessage(organizationId, id, {
    status: status as VoicemailMessage['status'],
    listenedAt: status === 'listened' ? new Date() : voicemail.listenedAt,
    listenedByUserId: status === 'listened' ? actor.userId : voicemail.listenedByUserId,
  });
  await auditCalling(organizationId, actor, ctx, 'voicemail.status',
    'voicemail', String(id), 'success', null, { status });
  return { voicemail: publicVoicemail(updated!) };
}

/**
 * On-demand voicemail transcription, reusing the MCA-035 contract:
 * fetch the recording from Telnyx on demand (one-time download URL,
 * never stored), POST it to the env-configured transcription
 * provider. Unconfigured = fail closed 503, nothing invented.
 */
export async function transcribeVoicemail(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  id: number, opts: { storeTranscript?: boolean } = {}
) {
  const voicemail = await getVoicemailMessage(organizationId, id);
  if (!voicemail) throw callingNotFound('Voicemail');
  const env = process.env;
  const url = String(env.TRANSCRIPTION_PROVIDER_URL || '').trim();
  const apiKey = String(env.TRANSCRIPTION_PROVIDER_API_KEY || '').trim();
  const providerName = String(env.TRANSCRIPTION_PROVIDER_NAME || 'env-configured').trim();
  if (!url || !apiKey) {
    await auditCalling(organizationId, actor, ctx, 'voicemail.transcribe',
      'voicemail', String(id), 'denied', 'TRANSCRIPTION_PROVIDER_NOT_CONFIGURED');
    throw callingUnavailable(
      'Transcription provider is not configured (TRANSCRIPTION_PROVIDER_URL + TRANSCRIPTION_PROVIDER_API_KEY); no transcript was created',
      'TRANSCRIPTION_PROVIDER_NOT_CONFIGURED'
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw callingUnavailable('TRANSCRIPTION_PROVIDER_URL is not a valid URL', 'TRANSCRIPTION_PROVIDER_MISCONFIGURED');
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(parsedUrl.hostname);
  if (parsedUrl.protocol !== 'https:' && !(local && parsedUrl.protocol === 'http:')) {
    throw callingUnavailable('TRANSCRIPTION_PROVIDER_URL must be https', 'TRANSCRIPTION_PROVIDER_MISCONFIGURED');
  }
  const lookup = await fetchTelnyxRecordingOnDemand(
    {
      telnyxRecordingId: voicemail.telnyxRecordingId,
      callControlId: voicemail.callControlId,
      callSessionId: null, callLegId: null,
    },
    { format: 'mp3' }
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  let transcript = '';
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        recordingId: lookup.telnyxRecordingId,
        callControlId: voicemail.callControlId,
        format: lookup.format,
        downloadUrl: lookup.downloadUrl,
      }),
      signal: controller.signal,
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw callingUnavailable(
        `Transcription provider failed (HTTP ${res.status}); no transcript was stored`,
        'TRANSCRIPTION_PROVIDER_ERROR'
      );
    }
    transcript = String(json?.transcript || json?.text || '').trim();
    if (!transcript) {
      throw callingUnavailable(
        'Transcription provider returned no transcript text; nothing was stored',
        'TRANSCRIPTION_EMPTY'
      );
    }
  } catch (err: any) {
    await auditCalling(organizationId, actor, ctx, 'voicemail.transcribe',
      'voicemail', String(id), 'failed', err?.code || 'TRANSCRIPTION_FAILED');
    if (err?.code && err?.httpStatus) throw err;
    throw callingUnavailable(
      'Could not reach the transcription provider; no transcript was stored',
      'TRANSCRIPTION_PROVIDER_UNREACHABLE'
    );
  } finally {
    clearTimeout(timer);
  }
  const store = opts.storeTranscript === true;
  let updated = voicemail;
  if (store) {
    updated =
      (await updateVoicemailMessage(organizationId, id, {
        telnyxRecordingId: voicemail.telnyxRecordingId ?? lookup.telnyxRecordingId,
        transcriptStatus: 'stored',
        transcriptText: transcript.slice(0, 100_000),
        transcriptProvider: providerName,
      })) ?? voicemail;
  }
  await auditCalling(organizationId, actor, ctx, 'voicemail.transcribe',
    'voicemail', String(id), 'success', null,
    { provider: providerName, stored: store, transcriptChars: transcript.length });
  return {
    voicemail: publicVoicemail(updated),
    transcript, provider: providerName, stored: store,
    note: store
      ? 'Transcript stored at your request.'
      : 'Transcript returned once and NOT stored. Re-run with storeTranscript to keep it.',
  };
}

export async function listCallTasksView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(
    () => listCallFollowupTasks(organizationId), [] as any[]
  );
  return {
    storeAvailable,
    tasks: [...data].sort((a, b) => (b.id ?? 0) - (a.id ?? 0)).map((t: any) => ({
      id: t.id, leadId: t.leadId, inboundCallId: t.inboundCallId,
      voicemailId: t.voicemailId, title: t.title, description: t.description,
      status: t.status, priority: t.priority,
      dueAt: t.dueAt?.toISOString?.() ?? null,
      completedAt: t.completedAt?.toISOString?.() ?? null,
    })),
  };
}

export async function updateCallTaskStatus(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  id: number, input: any
) {
  const task = await getCallFollowupTask(organizationId, id);
  if (!task) throw callingNotFound('Call task');
  const status = String(input?.status || '').trim();
  if (!['open', 'done', 'cancelled'].includes(status)) {
    throw callingBad('status must be open, done or cancelled');
  }
  const updated = await updateCallFollowupTask(organizationId, id, {
    status: status as any,
    completedAt: status === 'done' ? new Date() : null,
    completedByUserId: status === 'done' ? actor.userId : null,
  });
  await auditCalling(organizationId, actor, ctx, 'call_task.status',
    'call_followup_task', String(id), 'success', null, { status });
  return { task: { id: updated!.id, status: updated!.status, title: updated!.title } };
}

export async function listCallNotificationsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(
    () => listCallNotifications(organizationId), [] as any[]
  );
  return {
    storeAvailable,
    notifications: [...data].sort((a, b) => (b.id ?? 0) - (a.id ?? 0)).map((n: any) => ({
      id: n.id, type: n.type, title: n.title, message: n.message,
      status: n.status, relatedType: n.relatedType, relatedId: n.relatedId,
      createdAt: n.createdAt?.toISOString?.() ?? null,
    })),
  };
}

export async function markCallNotificationRead(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const all = await listCallNotifications(organizationId);
  const notification = all.find((n) => n.id === id);
  if (!notification) throw callingNotFound('Notification');
  const updated = await updateCallNotification(organizationId, id, {
    status: 'read', readAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'call_notification.read',
    'call_notification', String(id));
  return { notification: { id: updated!.id, status: updated!.status } };
}

export { publicInboundCall };
