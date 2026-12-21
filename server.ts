import express from 'express';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import { pathToFileURL } from 'url';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import dotenv from 'dotenv';
import crypto from 'node:crypto';
import { telephonyManager } from './telephony-server.js';
import { databaseRoutes } from './src/routes/databaseRoutes.js';
import { integrationRoutes } from './src/routes/integrationRoutes.js';
import {
  resolveOptionalAuthUser,
  requireActiveUser,
  requireRoles,
  AuthRequest,
  ActiveDbUser,
} from './src/middleware/auth.js';
import { requireTelnyxWebhookSignature } from './src/utils/telnyxWebhookAuth.js';
import { securityHeaders, routeRateLimits } from './src/middleware/security.js';
import { getDatabaseDetails } from './src/db/index.js';
import { runWithServiceContext } from './src/db/rls.js';
import { getFirebaseProjectId } from './src/middleware/auth.js';
import { handleTelnyxVoiceWebhook } from './src/services/telnyxVoiceWebhook.js';
import {
  initDatabaseDefaults,
  saveDbAiContent,
  addDbLeadSms,
  markDbLeadContacted,
  markDbLeadFailSms,
  recordDbInboundSmsFast,
  updateDbSmsDeliveryStatusFast,
  reserveDbSmsSendAttempt,
  finalizeDbSmsSendAttempt,
  getDbSmsSendAttemptById,
  isPhoneInSmsOptOuts,
  checkOutboundConsentGate,
  recordContactConsent,
  getContactConsentStatus,
  checkOutboundRecipientGuard,
  withSmsRecipientLock,
  normalizePhoneToE164,
  findLeadByPhone,
  getDbLeadById,
  canUserAccessLead,
  recordDbWebhookEvent,
  updateDbWebhookEventStatus,
  isRestrictedSalesRole,
  isUnlinkedLeadRef,
  resolveSmsSyntheticLeadId,
} from './src/db/repository.js';
import {
  getAuthoritativeFromNumber,
  getAuthoritativeConnectionId,
  getAuthoritativeSipUsername,
  getAuthoritativeMessagingProfileId,
  getAuthoritativeVoiceApiAppId,
  getAuthoritativeWebRtcToken,
  getAuthoritativeOutboundVoiceProfile,
} from './src/config/telnyxConfig.js';
import {
  sendTelnyxSms,
  resolveAndValidateSenderNumber,
  sanitizeSmsBody,
} from './src/services/telnyxSmsSender.js';
import { resolveTelnyxWebRtcCredentials } from './src/services/telnyxWebRtcCredentials.js';
import { extractInboundMmsMediaFromWebhook } from './src/utils/smsMedia.js';
import {
  checkComplianceGate,
  complianceConfigFromEnv,
  complianceGateEnforced,
  timezoneForLead,
} from './src/server/complianceGate.js';
import {
  isLimitBlockCode,
  nextAllowedAfterBlock,
  operatorTestBypass,
} from './src/server/operatorTestAllowlist.js';
import {
  auditComplianceBypass, consentExemptionApplies, exemptionsFor, resolveActorCompliance,
} from './src/server/userComplianceOverrides.js';
import {
  checkSenderAllowed,
  findAiCallAttemptByProviderId,
  findBlockingAiCallAttempt,
  getAuditStore,
  getContactFrequencyCounts,
  reserveAiCallAttempt,
  resolveAiCallAttemptsByProviderId,
  updateAiCallAttempt,
} from './src/db/sprint2Repository.js';
import { auditActorFromRequest, recordAudit } from './src/server/auditLog.js';
import { createSprint2Router } from './src/routes/sprint2Routes.js';
import { createBillingRouter } from './src/routes/billingRoutes.js';
import { createOnboardingRouter } from './src/routes/onboardingRoutes.js';
import { createSenderSetupRouter } from './src/routes/senderSetupRoutes.js';
import { createTeamRouter } from './src/routes/teamRoutes.js';
import { createLeadManagementRouter } from './src/routes/leadManagementRoutes.js';
import { createCampaignEmailRecordingRouter } from './src/routes/campaignEmailRecordingRoutes.js';
import { createCallingRouter } from './src/routes/callingRoutes.js';
import { createAiOpsRouter } from './src/routes/aiOpsRoutes.js';
import { createAutomationRouter } from './src/routes/automationRoutes.js';
import { createCostAttributionRouter } from './src/routes/costAttributionRoutes.js';
import { createPublicApiRouter } from './src/routes/publicApiRoutes.js';
import { createPortalSupportRouter } from './src/routes/portalSupportRoutes.js';
import { createMigrationRouter } from './src/routes/migrationRoutes.js';
import { createSecurityComplianceRouter } from './src/routes/securityComplianceRoutes.js';
import { featureFlagSnapshot } from './src/server/featureFlags.js';
import {
  generateDeterministicDailyBriefing,
  generateDeterministicExecutiveInsights,
  generateDeterministicCallStrategy,
  generateDeterministicTurnReply,
  generateDeterministicCallAnalysis,
  generateDeterministicCallIntelligence,
  generateDeterministicAnalysis,
  generateSophiaFallbackReply,
  generateDeterministicEmail,
  calculateSmsSegments,
  generateDeterministicSMS,
  analyzeDeterministicSMSReply,
  generateDeterministicCallScript,
  generateDeterministicTalkingPoints,
} from './src/server/deterministicContent.js';
import { handleInboundReply } from './src/server/sequenceInboxService.js';
import {
  markCampaignCompleteIfDone,
  markCampaignSmsOutcome,
} from './src/server/campaignService.js';
import { evaluateSender } from './src/server/senderRegistry.js';
import { listSenderIdentities } from './src/db/sprint2Repository.js';
import {
  checkUsageCap,
  countSmsSegments,
  extractAiCallUsage,
  meterAiCall,
  meterSmsSegments,
  USAGE_METRICS,
} from './src/server/usageMetering.js';
import { drainJobQueue, UnknownOutcomeError } from './src/server/jobQueue.js';
import {
  formatSmsPersistErrorForLog,
  persistSentSmsWithRetry,
} from './src/server/smsPersist.js';

dotenv.config({ override: true });

// Normalize Neon / PostgreSQL connection strings across environments
if (!process.env.POSTGRES_URL && process.env.DATABASE_URL) {
  process.env.POSTGRES_URL = process.env.DATABASE_URL;
}
if (!process.env.DATABASE_URL && process.env.POSTGRES_URL) {
  process.env.DATABASE_URL = process.env.POSTGRES_URL;
}

function safeJsonParse(raw: string | undefined, fallback: any): any {
  if (!raw) return fallback;
  let cleaned = raw.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    return fallback;
  }
}

function isQuotaExceededError(err: any): boolean {
  if (!err) return false;
  const str = String(err?.message || err?.status || err || '');
  return (
    str.includes('429') ||
    str.includes('RESOURCE_EXHAUSTED') ||
    str.includes('quota') ||
    str.includes('Rate limit') ||
    str.includes('Quota exceeded') ||
    err?.status === 'RESOURCE_EXHAUSTED' ||
    err?.code === 429
  );
}

interface CacheEntry {
  data: any;
  expiresAt: number;
}
const aiResponseCache = new Map<string, CacheEntry>();
let rateLimitCooldownUntil = 0;

async function generateAiContent(
  ai: GoogleGenAI | null,
  params: {
    prompt: string;
    temperature?: number;
    responseMimeType?: string;
    systemInstruction?: string;
    cacheTtlMs?: number;
  }
): Promise<{ text?: string } | null> {
  if (!ai) return null;

  const now = Date.now();
  if (now < rateLimitCooldownUntil) {
    // Under active cooldown from quota limit, quickly use deterministic fallback
    return null;
  }

  const bypassCache = params.cacheTtlMs === 0;
  // Cache check
  const cacheKey = `${params.responseMimeType || ''}_${params.temperature ?? 0.3}_${params.systemInstruction || ''}_${params.prompt.length}_${params.prompt.slice(0, 160)}_${params.prompt.slice(-160)}`;
  const cached = !bypassCache ? aiResponseCache.get(cacheKey) : undefined;
  if (cached && cached.expiresAt > now) {
    return cached.data;
  }

  const config: any = {};
  if (params.responseMimeType) config.responseMimeType = params.responseMimeType;
  if (params.temperature !== undefined) config.temperature = params.temperature;
  if (params.systemInstruction) config.systemInstruction = params.systemInstruction;

  const tryCall = async (model: string, cfg: any, timeoutMs = 8000) => {
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timeout with model ${model}`)), timeoutMs)
    );
    const callPromise = ai.models.generateContent({
      model,
      contents: params.prompt,
      config: cfg,
    });
    return (await Promise.race([callPromise, timeoutPromise])) as any;
  };

  // 1. Try primary model: gemini-3.8-flash
  try {
    const resp = await tryCall('gemini-3.8-flash', {
      ...config,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    }, 8000);
    const result = { text: resp?.text || '' };
    if (!bypassCache) aiResponseCache.set(cacheKey, { data: result, expiresAt: now + (params.cacheTtlMs ?? 300000) });
    return result;
  } catch (err: any) {
    if (isQuotaExceededError(err)) {
      rateLimitCooldownUntil = Date.now() + 45000;
      console.warn('[Gemini Rate Limit] gemini-3.8-flash quota limit hit. Engaging 45s cooldown.');
    }
  }

  // 2. Try fallback model 1: gemini-3.1-flash-lite
  try {
    const resp = await tryCall('gemini-3.1-flash-lite', config, 6000);
    const result = { text: resp?.text || '' };
    aiResponseCache.set(cacheKey, { data: result, expiresAt: Date.now() + (params.cacheTtlMs || 300000) });
    return result;
  } catch (err: any) {
    if (isQuotaExceededError(err)) {
      rateLimitCooldownUntil = Date.now() + 45000;
      console.warn('[Gemini Rate Limit] gemini-3.1-flash-lite quota limit hit. Engaging 45s cooldown.');
    }
  }

  // 3. Try standard model: gemini-4-hydrogen
  try {
    const { temperature: _t, topP: _tp, topK: _tk, candidateCount: _cc, ...hydrogenConfig } = config;
    const resp = await tryCall('gemini-4-hydrogen', hydrogenConfig, 6000);
    const result = { text: resp?.text || '' };
    aiResponseCache.set(cacheKey, { data: result, expiresAt: Date.now() + (params.cacheTtlMs || 300000) });
    return result;
  } catch (err: any) {
    if (isQuotaExceededError(err)) {
      rateLimitCooldownUntil = Date.now() + 45000;
    }
  }

  // Gracefully return null so caller falls back to deterministic engine
  return null;
}

export const app = express();
const PORT = 3000;
app.disable('x-powered-by');
// Behind Vercel's proxy: req.ip must reflect the client for rate limiting.
app.set('trust proxy', 1);
app.use(securityHeaders);
app.use(routeRateLimits);
// MCA-009: server bundle, sourcemaps and sample lead data are never public.
app.use((req, res, next) => {
  const p = (req.path || '').toLowerCase();
  if (
    p === '/server.mjs' ||
    p.endsWith('.map') ||
    p === '/repaired_leads.csv' ||
    p.startsWith('/dist-server/')
  ) {
    return res.status(404).json({ error: 'Not found' });
  }
  return next();
});

app.use((req, res, next) => {
  const rawUrl = String(req.originalUrl || req.url || '');
  const isApiReq = rawUrl === '/api' || rawUrl.startsWith('/api/') || rawUrl.startsWith('/api?');
  if (!isApiReq) return next();

  const startNs = process.hrtime.bigint();
  let responseBytes = 0;

  const origWrite = res.write.bind(res);
  res.write = ((chunk: any, ...args: any[]) => {
    if (chunk !== undefined && chunk !== null) {
      responseBytes += Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(String(chunk), typeof args[0] === 'string' ? (args[0] as BufferEncoding) : 'utf8');
    }
    return origWrite(chunk, ...args);
  }) as any;

  const origEnd = res.end.bind(res);
  res.end = ((chunk?: any, ...args: any[]) => {
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
      responseBytes += Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(String(chunk), typeof args[0] === 'string' ? (args[0] as BufferEncoding) : 'utf8');
    }
    return origEnd(chunk, ...args);
  }) as any;

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    const headerLen = Number(res.getHeader('content-length'));
    const bytes = responseBytes > 0 ? responseBytes : Number.isFinite(headerLen) && headerLen >= 0 ? headerLen : 0;
    const route = rawUrl.split('?')[0] || req.path || '/api';
    console.log(`[API] ${req.method} ${route} ${res.statusCode} ${durationMs.toFixed(1)}ms ${bytes}B`);
  });

  next();
});

app.use((req, res, next) => {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!acceptEncoding.includes('gzip')) return next();

  const origJson = res.json.bind(res);
  res.json = ((body: any) => {
    try {
      if (res.headersSent || res.getHeader('Content-Encoding')) {
        return origJson(body);
      }
      const jsonStr = JSON.stringify(body);
      if (!jsonStr || jsonStr.length < 32768) {
        return origJson(body);
      }
      const compressed = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'), { level: 6 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(compressed.length));
      return res.send(compressed);
    } catch {
      return origJson(body);
    }
  }) as any;
  next();
});

app.use(
  express.json({
    limit: '10mb',
    type: ['application/json', 'application/*+json'],
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(
  express.urlencoded({
    extended: true,
    limit: '2mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

// Mount Cloud SQL Database & Persistent State REST Endpoints
app.use('/api', databaseRoutes);

// Mount Phase 5C Real Integrations, Webhook Endpoints & System Activation
app.use('/api', integrationRoutes);

// Lazy initialization for Gemini client
let geminiClient: GoogleGenAI | null = null;
function getGemini(): GoogleGenAI | null {
  if (!geminiClient && process.env.GEMINI_API_KEY) {
    geminiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return geminiClient;
}

// Health check endpoint (MCA-021: honest readiness, no secret values).
// Liveness stays HTTP 200; `status: 'degraded'` + `degraded: true` when the
// in-memory fallback is active or a core provider is unconfigured.
// `?strict=1` returns 503 when degraded, for monitors that alert on status.
app.get('/api/health', (req, res) => {
  const dbDetails = getDatabaseDetails();
  const databaseMode = dbDetails.configured ? 'postgres' : 'in-memory';
  const providers = {
    database: dbDetails.configured,
    firebase: Boolean(getFirebaseProjectId()),
    telnyx: Boolean(process.env.TELNYX_API_KEY?.trim()),
    // Inbound SMS/voice webhooks are rejected 503 without this key;
    // surface it separately so "telnyx: true" cannot mask dead inbound.
    telnyxWebhook: Boolean(
      process.env.TELNYX_PUBLIC_KEY?.trim() ||
        process.env.TELNYX_WEBHOOK_PUBLIC_KEY?.trim()
    ),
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
    // Presence only (MCA-027); billing unconfigured is not "degraded"
    // for the CRM — legacy orgs keep full access without Stripe.
    stripe: Boolean(process.env.STRIPE_SECRET_KEY?.trim()),
  };
  const degraded = databaseMode === 'in-memory' || !providers.firebase;
  if (degraded) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'health_degraded',
        databaseMode,
        providers,
      })
    );
  }
  const strict = req.query.strict === '1' || req.query.strict === 'true';
  res.status(degraded && strict ? 503 : 200).json({
    status: degraded ? 'degraded' : 'ok',
    degraded,
    database: {
      mode: databaseMode,
      provider: dbDetails.provider,
      configured: dbDetails.configured,
    },
    providers,
    featureFlags: featureFlagSnapshot(),
    timestamp: new Date().toISOString(),
  });
});


function extractTelnyxPhone(value: any): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const extracted = extractTelnyxPhone(item);
      if (extracted) return extracted;
    }
    return undefined;
  }
  if (typeof value === 'object') {
    const candidate = value.phone_number || value.phoneNumber || value.number || value.address;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

function extractTelnyxRecipientStatus(message: any, eventType: string): string {
  if (Array.isArray(message?.to) && message.to[0]?.status) {
    return String(message.to[0].status);
  }
  if (message?.to && typeof message.to === 'object' && message.to.status) {
    return String(message.to.status);
  }
  if (message?.status) {
    return String(message.status);
  }
  if (eventType === 'message.sent') return 'sent';
  if (eventType === 'message.delivered') return 'delivered';
  if (eventType === 'message.failed') return 'delivery_failed';
  return '';
}

function extractTelnyxErrorCode(message: any, dataObj?: any, payload?: any): string | undefined {
  const candidates = [
    message?.errors?.[0]?.code,
    Array.isArray(message?.to) ? message.to[0]?.errors?.[0]?.code : message?.to?.errors?.[0]?.code,
    dataObj?.errors?.[0]?.code,
    payload?.errors?.[0]?.code,
  ];
  for (const cand of candidates) {
    if (cand !== undefined && cand !== null && String(cand).trim() !== '') {
      return String(cand).trim();
    }
  }
  return undefined;
}

async function handleTelnyxSmsWebhook(req: express.Request, res: express.Response) {
  // Provider webhook: service RLS context (pre-routing bookkeeping;
  // tenant rows org-stamped from matched lead, app filtering preserved).
  return runWithServiceContext(() => handleTelnyxSmsWebhookInner(req, res));
}

async function handleTelnyxSmsWebhookInner(req: express.Request, res: express.Response) {
  try {
    let payload: any = req.body;
    const contentType = String(req.headers['content-type'] || '').toLowerCase();

    if (Buffer.isBuffer(payload)) {
      const rawText = payload.toString('utf8').trim();
      if (!rawText) {
        return res.status(400).json({ error: 'Empty webhook payload' });
      }
      try {
        payload = JSON.parse(rawText);
      } catch {
        return res.status(400).json({ error: 'Invalid JSON webhook payload' });
      }
    } else if (typeof payload === 'string') {
      const rawText = payload.trim();
      if (!rawText) {
        return res.status(400).json({ error: 'Empty webhook payload' });
      }
      try {
        payload = JSON.parse(rawText);
      } catch {
        return res.status(400).json({ error: 'Invalid JSON webhook payload' });
      }
    }

    const isJsonContentType =
      !contentType ||
      contentType.includes('application/json') ||
      contentType.includes('+json') ||
      contentType.includes('application/x-www-form-urlencoded');

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      console.warn('[SMS Webhook] Rejected non-JSON or malformed payload');
      return res.status(400).json({ error: 'Expected JSON object payload' });
    }

    if (!isJsonContentType && Object.keys(payload).length === 0) {
      console.warn('[SMS Webhook] Rejected non-JSON request:', contentType);
      return res.status(400).json({ error: 'Expected application/json' });
    }

    const dataObj = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
    const eventType = String(dataObj?.event_type || payload?.event_type || '').toLowerCase();
    const eventId = String(dataObj?.id || payload?.id || '');
    let message: any =
      dataObj?.payload && typeof dataObj.payload === 'object'
        ? dataObj.payload
        : payload?.payload && typeof payload.payload === 'object'
        ? payload.payload
        : null;

    // Support flat Twilio-style inbound SMS/MMS webhooks (From, To, Body, NumMedia, MediaUrl0)
    const isTwilioInbound =
      !message &&
      typeof payload?.From === 'string' &&
      (payload?.Body !== undefined || Number(payload?.NumMedia || 0) > 0);
    if (isTwilioInbound) {
      message = {
        id: payload.MessageSid || payload.SmsSid || undefined,
        direction: 'inbound',
        from: payload.From,
        to: payload.To,
        text: typeof payload.Body === 'string' ? payload.Body : '',
      };
    }

    if (!message) {
      res.status(200).json({ success: true, received: true, ignored: true, reason: 'empty_payload' });
      setImmediate(() => {
        void recordDbWebhookEvent({
          provider: 'telnyx_sms',
          eventType: eventType || 'empty_payload',
          externalEventId: eventId || undefined,
          payloadReference: { path: req.path, ignored: true },
          processingStatus: 'IGNORED',
        }).catch(() => {});
      });
      return;
    }

    // MCA-020: persist BEFORE processing (queue-before-200). A duplicate
    // delivery of an already-processed event is acked without reprocessing;
    // FAILED/RECEIVED rows are reprocessed (provider retry = replay).
    const durableEventId =
      eventId ||
      (message.id
        ? `${eventType || 'sms'}:${String(message.id)}`
        : undefined);
    let durableEvent: any = null;
    try {
      durableEvent = await recordDbWebhookEvent({
        provider: 'telnyx_sms',
        eventType: eventType || 'unknown',
        externalEventId: durableEventId,
        payloadReference: { path: req.path, payload },
        processingStatus: 'RECEIVED',
      });
    } catch (persistErr: any) {
      console.error('[SMS Webhook] durable persist failed:', persistErr?.message);
      return res.status(500).json({ success: false, error: 'Webhook persistence failed; retry' });
    }
    if (
      durableEvent?.duplicate &&
      ['PROCESSED', 'UNMATCHED_LEAD', 'IGNORED'].includes(
        String(durableEvent.processingStatus || '').toUpperCase()
      )
    ) {
      return res.status(200).json({ success: true, received: true, duplicate: true });
    }

    const direction = String(message.direction || '').toLowerCase();
    const receivedAt =
      message.received_at ||
      message.completed_at ||
      dataObj?.occurred_at ||
      payload?.occurred_at ||
      undefined;

    if (direction === 'inbound' || eventType === 'message.received') {
      const senderPhone = extractTelnyxPhone(message.from);
      const destinationPhone = extractTelnyxPhone(message.to);
      if (!senderPhone) {
        return res.status(200).json({ success: true, received: true, ignored: true, reason: 'no_sender' });
      }
      const rawText = typeof message.text === 'string' ? message.text : String(message.text || '');
      const subjectText = typeof message.subject === 'string' ? message.subject.trim() : '';
      const text =
        subjectText && rawText.trim()
          ? `Subject: ${subjectText}\n${rawText}`
          : subjectText && !rawText.trim()
          ? `Subject: ${subjectText}`
          : rawText;
      const mediaUrls = extractInboundMmsMediaFromWebhook(message, payload);
      const messageId = message.id ? String(message.id) : undefined;

      const { persistedSms, runFollowUp } = await recordDbInboundSmsFast({
        phone: senderPhone,
        destinationPhone: destinationPhone || undefined,
        message: text,
        mediaUrls,
        externalMessageId: messageId,
        receivedAt,
      });

      res.status(200).json({
        success: true,
        received: true,
        eventType: eventType || 'message.received',
        matchedLeadId: persistedSms?.leadId ?? null,
        smsId: persistedSms?.id ?? null,
        mediaCount: mediaUrls.length,
      });

      setImmediate(() => {
        void (async () => {
          try {
            await runFollowUp();
          } catch {}
          // MCA-047/048: project the reply into the unified inbox,
          // stop active sequences for the lead and emit workflow
          // reply triggers. Idempotent per provider message id;
          // pre-migration storage degrades to a no-op.
          try {
            if (persistedSms?.leadId) {
              const replyLead: any = await getDbLeadById(persistedSms.leadId).catch(() => null);
              if (replyLead && !replyLead.deletedAt) {
                await handleInboundReply({
                  organizationId: Number(replyLead.organizationId ?? 1),
                  leadId: Number(replyLead.id),
                  channel: 'sms',
                  body: text,
                  externalRef: messageId || `sms:${persistedSms.id ?? durableEventId}`,
                  occurredAt: receivedAt ? new Date(receivedAt) : new Date(),
                });
              }
            }
          } catch (replyErr: any) {
            console.error('[SMS Webhook] inbox/sequence reply handling failed:', replyErr?.message || replyErr);
          }
          try {
            await updateDbWebhookEventStatus({
              externalEventId: durableEventId,
              processingStatus: persistedSms?.leadId ? 'PROCESSED' : 'UNMATCHED_LEAD',
            });
          } catch {}
        })();
      });
      return;
    }

    if (
      direction === 'outbound' ||
      eventType === 'message.sent' ||
      eventType === 'message.delivered' ||
      eventType === 'message.failed' ||
      eventType === 'message.finalized'
    ) {
      const messageId = message.id ? String(message.id) : undefined;
      const recipientPhone = extractTelnyxPhone(message.to);
      const providerStatus = extractTelnyxRecipientStatus(message, eventType);
      const errorCode = extractTelnyxErrorCode(message, dataObj, payload);

      let followUpFn: (() => Promise<void>) | null = null;
      if (messageId && (providerStatus || errorCode)) {
        const result = await updateDbSmsDeliveryStatusFast({
          externalMessageId: messageId,
          providerStatus: providerStatus || (eventType === 'message.failed' ? 'delivery_failed' : ''),
          phone: recipientPhone,
          message: typeof message.text === 'string' ? message.text : undefined,
          errorCode: errorCode || null,
          eventType,
        });
        followUpFn = result.runFollowUp;
      }

      res.status(200).json({
        success: true,
        received: true,
        eventType: eventType || 'message.status',
        providerStatus: providerStatus || null,
        ...(errorCode ? { errorCode } : {}),
      });

      setImmediate(() => {
        void (async () => {
          if (followUpFn) {
            try {
              await followUpFn();
            } catch {}
          }
          try {
            await updateDbWebhookEventStatus({
              externalEventId: durableEventId,
              processingStatus: 'PROCESSED',
            });
          } catch {}
        })();
      });
      return;
    }

    return res.status(200).json({
      success: true,
      received: true,
      ignored: true,
      eventType: eventType || direction || 'unknown',
    });
  } catch (error: any) {
    console.error('[SMS Webhook] Error processing:', error);
    const failedEventId = String(
      (req.body as any)?.data?.id || (req.body as any)?.id || ''
    );
    if (failedEventId) {
      await updateDbWebhookEventStatus({
        externalEventId: failedEventId,
        processingStatus: 'FAILED',
        lastError: String(error?.message || error),
      }).catch(() => null);
    }
    return res.status(500).json({ success: false, error: 'Failed to process SMS webhook' });
  }
}

// Inbound & Delivery Status SMS Webhooks (Ed25519 signature verified)
app.post('/api/sms/webhook', requireTelnyxWebhookSignature, handleTelnyxSmsWebhook);
app.post('/api/webhooks/telnyx/sms', requireTelnyxWebhookSignature, handleTelnyxSmsWebhook);
app.post('/api/telnyx/sms/webhook', requireTelnyxWebhookSignature, handleTelnyxSmsWebhook);

// Note: GET /api/sms/inbound is served by databaseRoutes with requireActiveUser & role visibility

async function checkLeadAccessIfPersisted(dbUser: ActiveDbUser, leadRef: any): Promise<boolean> {
  const ref =
    typeof leadRef === 'string' || typeof leadRef === 'number'
      ? leadRef
      : leadRef?.id ?? leadRef?.lead_id ?? leadRef?.leadId;
  if (!ref || isUnlinkedLeadRef(ref)) return true;
  const dbLead = await getDbLeadById(ref).catch(() => null);
  if (!dbLead) return true;
  return canUserAccessLead(dbUser, dbLead);
}

// Server-side AI Lead Analysis Endpoint
app.post('/api/ai/analyze-lead', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead } = req.body;
    if (!lead) {
      return res.status(400).json({ error: 'Lead data is required' });
    }
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const ai = getGemini();
    if (!ai) {
      // Return deterministic structured intelligence if Gemini API key is not supplied
      return res.json({
        source: 'deterministic_fallback',
        analysis: generateDeterministicAnalysis(lead),
      });
    }

    const parsed = await analyzeSingleLeadWithGemini(ai, lead);
    return res.json({
      source: 'gemini',
      analysis: parsed,
    });
  } catch (error: any) {
    console.error('Gemini lead analysis error:', error);
    // Fallback gracefully without breaking user experience
    const lead = req.body?.lead || {};
    return res.json({
      source: 'fallback_on_error',
      analysis: generateDeterministicAnalysis(lead),
      errorNote: error.message,
    });
  }
});

// Server-side AI Batch Lead Analysis Endpoint
app.post('/api/ai/batch-analyze', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { leads } = req.body;
    console.log(`[API /api/ai/batch-analyze] Received batch analysis request for ${Array.isArray(leads) ? leads.length : 0} leads`);
    if (!Array.isArray(leads) || leads.length === 0) {
      return res.status(400).json({ error: 'Array of leads is required' });
    }
    for (const l of leads.slice(0, 30)) {
      if (!(await checkLeadAccessIfPersisted(req.dbUser!, l))) {
        return res.status(403).json({ error: 'Forbidden: Batch contains lead outside your access scope' });
      }
    }

    console.log('[API /api/ai/batch-analyze] Tracing incoming leads array indices:');
    leads.forEach((l, idx) => {
      console.log(`  [Batch Item Index ${idx}] id: ${l.id}, lead_id: ${l.lead_id}, leadId: ${l.leadId}, business_name: "${l.business_name}"`);
    });

    const ai = getGemini();
    const results: Record<string, any> = {};

    // Process all leads in the request, up to 30 per call
    const batch = leads.slice(0, 30);
    await Promise.all(
      batch.map(async (lead, index) => {
        let data: any;
        if (ai) {
          try {
            data = await analyzeSingleLeadWithGemini(ai, lead);
          } catch (e: any) {
            console.warn(`[API /api/ai/batch-analyze] Gemini single analyze failed for lead at index ${index} (${lead.lead_id || lead.id}):`, e.message);
            data = generateDeterministicAnalysis(lead);
          }
        } else {
          data = generateDeterministicAnalysis(lead);
        }

        // Store under index AND string/numeric keys so frontend lookups never encounter array index mismatches
        results[String(index)] = data;
        if (lead.lead_id) results[lead.lead_id] = data;
        if (lead.id) results[String(lead.id)] = data;
        if (lead.leadId) results[lead.leadId] = data;
      })
    );

    console.log(`[API /api/ai/batch-analyze] Completed batch analysis. Result keys count: ${Object.keys(results).length}, keys:`, Object.keys(results));
    return res.json({ results });
  } catch (error: any) {
    console.error('Batch analyze error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Server-side AI Email Generation Endpoint (Phase 2B)
app.post('/api/ai/generate-email', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, emailType, tone, personalizationLevel, agencyConfig } = req.body;
    if (!lead) {
      return res.status(400).json({ error: 'Lead data is required' });
    }
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const ai = getGemini();
    if (!ai) {
      return res.json({
        source: 'deterministic_fallback',
        ...generateDeterministicEmail(lead, emailType, tone, personalizationLevel, agencyConfig),
      });
    }

    try {
      const emailResult = await generateEmailWithGemini(
        ai,
        lead,
        emailType || 'Initial Outreach',
        tone || 'More Professional',
        personalizationLevel || 'High',
        agencyConfig
      );
      return res.json({
        source: 'gemini',
        ...emailResult,
      });
    } catch (geminiError: any) {
      console.warn('Gemini email generation failed, falling back to deterministic engine:', geminiError.message);
      return res.json({
        source: 'deterministic_fallback',
        ...generateDeterministicEmail(lead, emailType, tone, personalizationLevel, agencyConfig),
      });
    }
  } catch (error: any) {
    console.error('Email generation error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Server-side AI SMS Generation Endpoint (Phase 2C)
app.post('/api/ai/generate-sms', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, smsType, personalizationLevel, agencyConfig, conversationHistory } = req.body;
    if (!lead) {
      return res.status(400).json({ error: 'Lead data is required' });
    }
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const ai = getGemini();
    if (!ai) {
      return res.json({
        source: 'deterministic_fallback',
        ...generateDeterministicSMS(lead, smsType, personalizationLevel, agencyConfig),
      });
    }

    try {
      const smsResult = await generateSMSWithGemini(
        ai,
        lead,
        smsType || 'Initial Outreach',
        personalizationLevel || 'High',
        agencyConfig,
        Array.isArray(conversationHistory) ? conversationHistory : undefined
      );
      return res.json({
        source: 'gemini',
        ...smsResult,
      });
    } catch (geminiError: any) {
      console.warn('Gemini SMS generation failed, falling back to deterministic engine:', geminiError.message);
      return res.json({
        source: 'deterministic_fallback',
        ...generateDeterministicSMS(lead, smsType, personalizationLevel, agencyConfig),
      });
    }
  } catch (error: any) {
    console.error('SMS generation error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Note: /api/ai/env-check and /api/ai/analyze-sms-reply are handled by databaseRoutes (mounted above)

// ── Loom Video Script Generation Endpoint ────────────────────────────────────
app.post('/api/ai/generate-loom', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, agencyConfig } = req.body;
    if (!lead) return res.status(400).json({ error: 'Lead data is required' });
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const orig = lead.original_data || {};
    const gaps = lead.gaps || [];
    const senderAgency = agencyConfig?.agency_name || 'Marketing Charm Agency';
    const businessName = lead.business_name || orig.businessName || 'Business';
    const contactName = lead.contact_name || '';
    const city = lead.city || 'your area';
    const niche = lead.niche || 'contractor';

    const ai = getGemini();

    const loomPrompt = `You are Sophia, Senior AI Sales Rep for ${senderAgency}.
Generate a complete, personalised Loom video script for a 30-second screen-share video for this specific business.

BUSINESS DATA:
- Business Name: ${businessName}
- Contact: ${contactName || 'Owner/Team'}
- Industry / Niche: ${niche}
- Location: ${city}, ${lead.state || 'OR'}
- GMB Status: ${lead.gmb_status || 'Unknown'} | Reviews: ${lead.gmb_review_count ?? 0} | Rating: ${lead.gmb_rating ?? 'N/A'}
- Website: ${lead.website || 'None'} | Status: ${lead.website_status || 'Unknown'}
- Identified Gaps: ${gaps.join(', ') || 'local search visibility'}
- Recommended Service: ${lead.recommended_service || 'Local Search Optimization'}

SCRIPT REQUIREMENTS:
- Total length: ~30 seconds when spoken at normal pace (~60-75 words)
- Include [SCREEN] directions
- Speaker (Sophia) lines written word-for-word
- Personalised to THIS business
- DO NOT invent numbers or statistics (traffic, revenue, rankings)
- Use phrasing like "This may be limiting the number of enquiries you receive" rather than specific dollar/performance claims

STRUCTURE:
[0:00–0:05] PERSONAL INTRODUCTION — Greet by business name, say this video is specifically for them.
[0:05–0:15] IDENTIFIED GAP — Show actual website/GMB on screen, mention the specific gap.
[0:15–0:25] WHAT COULD BE IMPROVED — Explain what MCA could improve to help enquiries.
[0:25–0:30] CTA — Simple ask: "If you'd like, I can walk you through how we'd fix this. Just reply to the email and I'll take it from there."

FOLLOW-UP EMAIL (include after the script):
A short 50-word email to send WITH the Loom link.

Return JSON:
{
  "script": "Full timestamped Loom script with [SCREEN] directions",
  "wordCount": 75,
  "estimatedDuration": "0:30",
  "followUpEmail": {
    "subject": "Quick video I made for ${businessName} 👀",
    "body": "50-word email body"
  },
  "keyGap": "The primary gap shown",
  "recommendedScreens": ["List of screens to show"]
}`;

    if (!ai) {
      // Deterministic fallback
      const script = `LOOM VIDEO SCRIPT — ${businessName}
Prepared by Sophia | ${senderAgency}

[0:00–0:12] OPENER
"Hey ${contactName || 'there'}, Sophia here from ${senderAgency} — I made this video specifically for ${businessName}. It'll take less than 2 minutes and I want to show you something I found."

[SCREEN: Show ${businessName} Google search results / GMB profile]

[0:12–0:40] THE GAP
"So I looked up ${businessName} in ${city} and here's what I found — ${gaps[0] || 'your online presence has some gaps that are costing you leads'}."
"${lead.gmb_status === 'Missing' ? 'Your Google Business Profile is missing entirely — meaning you\'re invisible to customers searching right now.' : `Your GMB shows ${lead.gmb_review_count ?? 0} reviews at ${lead.gmb_rating ?? 'N/A'} stars — there's room to improve your position.`}"

[SCREEN: Show competitor comparison in Google Maps]

[0:40–1:10] THE COST
"Every week that ${businessName} isn't showing up at the top in ${city}, customers searching for ${niche} services are calling your competitors instead. For a ${niche} business this size, that's real money walking out the door."

[SCREEN: Show example of optimised GMB vs unoptimised]

[1:10–1:35] THE FIX
"Here's what we'd do for ${businessName}: ${lead.recommended_service || 'optimise your local search presence so you appear first when customers search for ' + niche + ' in ' + city}.
We've done this for similar businesses and the results show up within 60 days."

[1:35–1:55] SOCIAL PROOF
"${senderAgency} specialises in exactly this — helping ${niche} businesses in competitive local markets get found first and convert better."

[1:55–2:00] CTA
"If any of that resonated — just reply to my email and I'll set up a free 15-minute call to walk through exactly what we'd do for ${businessName}. Talk soon."`;

      return res.json({
        source: 'deterministic_fallback',
        script,
        wordCount: script.split(' ').length,
        estimatedDuration: '2:00',
        followUpEmail: {
          subject: `Quick video I made for ${businessName} 👀`,
          body: `Hi ${contactName || 'there'},\n\nAs promised — here's the 2-minute video I put together for ${businessName}:\n[LOOM LINK]\n\nIt covers exactly what I found and what we'd do to fix it. Happy to walk through it live — just reply and we'll find a time.\n\nBest,\nSophia\n${senderAgency}`,
        },
        keyGap: gaps[0] || 'Local search visibility',
        recommendedScreens: [`${businessName} Google search results`, 'GMB profile overview', 'Competitor comparison', 'Example before/after'],
      });
    }

    try {
      const response = await generateAiContent(ai, { prompt: loomPrompt, responseMimeType: 'application/json', temperature: 0.4, cacheTtlMs: 300000 });
      const parsed = safeJsonParse(response?.text, null);
      if (parsed && parsed.script) return res.json({ source: 'gemini', ...parsed });
    } catch (e: any) {
      console.warn('Gemini Loom generation failed:', e.message);
    }

    return res.json({ source: 'deterministic_fallback', script: `Loom script for ${businessName}`, keyGap: gaps[0] || 'Online visibility' });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// ── Manual Call Script Endpoint ───────────────────────────────────────────────
app.post('/api/ai/generate-call-script', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, scriptType = 'loom_offer', agencyConfig } = req.body;
    if (!lead) return res.status(400).json({ error: 'Lead data is required' });
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const orig = lead.original_data || {};
    const gaps = lead.gaps || [];
    const senderAgency = agencyConfig?.agency_name || 'Marketing Charm Agency';
    const businessName = lead.business_name || orig.businessName || 'Business';
    const contactName = lead.contact_name?.split(' ')[0] || '';
    const city = lead.city || 'your area';
    const niche = lead.niche || 'contractor';

    const ai = getGemini();

    const callPrompt = `You are Sophia, Senior AI Sales Rep for ${senderAgency}.
Generate a complete manual call script for a human sales rep calling ${businessName}.

BUSINESS DATA:
- Business: ${businessName} | Contact: ${contactName || 'Owner'} | Niche: ${niche} | City: ${city}
- GMB: ${lead.gmb_status || 'Unknown'} | Reviews: ${lead.gmb_review_count ?? 0} | Rating: ${lead.gmb_rating ?? 'N/A'}
- Website: ${lead.website || 'None'} (${lead.website_status || 'Unknown'})
- Gaps: ${gaps.join(', ') || 'local search visibility'}
- Pipeline Stage: ${lead.pipeline_stage || 'New Lead'}
- Script Type: LOOM VIDEO OFFER

SCRIPT MUST INCLUDE:
1. OPENER — Natural greeting, confirm you're speaking with the right person.
2. HOOK — Use this exact style: "Hi [Name] — Sophia from Marketing Charm Agency here. I noticed an opportunity with [Business Name]'s online presence in [City] that could be worth a quick look."
3. LOOM OFFER — "We have created a short 30 second Loom Video for your quick look. If you allow, I can share it?"
4. OBJECTION HANDLERS — 3 specific handlers for: "Not interested", "We're busy", "Send it to our email".
5. EMAIL CAPTURE — Script for getting/confirming email address naturally.
6. VOICEMAIL SCRIPT — What to say if voicemail (15 seconds max, reference the video).
7. CLOSE — Confirm email, set expectation on follow-up timing.

FORMAT: Write as a readable script with [STAGE] labels, REP: lines, and (stage directions in parentheses).

Return JSON:
{
  "script": "Full formatted call script",
  "voicemailScript": "15-second voicemail text",
  "objectionsHandlers": { "not_interested": "...", "too_busy": "...", "send_email": "..." },
  "emailCaptureScript": "Natural way to ask for/confirm email",
  "estimatedCallDuration": "1-2 minutes",
  "primaryCTA": "Get permission to send Loom video"
}`;

    const fallbackScript = `MANUAL CALL SCRIPT — ${businessName}
Type: Loom Video Offer | Agent: Sales Rep | Prepared by Sophia AI

━━━ OPENER ━━━
REP: "Hi, is this ${contactName || 'the owner'}? Great — my name is [YOUR NAME] from Marketing Charm Agency. I'll keep this really quick."

━━━ HOOK & LOOM OFFER ━━━
REP: "Hi ${contactName || 'there'} — Sophia from Marketing Charm Agency here. I noticed an opportunity with ${businessName}'s online presence in ${city} that could be worth a quick look."
REP: "We have created a short 30 second Loom Video for your quick look. If you allow, I can share it?"
(If YES → go to Email Capture)
(If NO/HESITANT → Objection Handler)

━━━ OBJECTION HANDLERS ━━━
"Not interested":
REP: "Totally fair — can I ask, are you already happy with how many new customers find you online, or is that something you think about?"

"We're busy right now":
REP: "No worries at all — the video takes 30 seconds to watch whenever you have time. What's the best email to send it to?"

"Just send it to info@":
REP: "Of course — and is there a name I should put it to? I want to make sure it lands with the right person."

━━━ EMAIL CAPTURE ━━━
REP: "Perfect — what's the best email? I'll read it back to confirm."
(Get email → read back letter by letter if unclear)
REP: "Great — I'll get that over to you today. You'll see it come from sophia@marketingcharmagency.com."

━━━ CLOSE ━━━
REP: "Appreciate your time — take a look whenever you get a chance and feel free to reply directly if anything stands out."

━━━ VOICEMAIL ━━━
"Hi, this is [NAME] from Marketing Charm Agency — I noticed an opportunity with ${businessName}'s online presence in ${city} and created a short 30-second Loom video for you. Look out for an email from us. Have a great day."`;

    if (!ai) {
      return res.json({
        source: 'deterministic_fallback',
        script: fallbackScript,
        voicemailScript: `Hi, this is [NAME] from ${senderAgency} — I made a short 2-minute video for ${businessName} showing some quick wins for your visibility in ${city}. I'll send it over — look out for an email from us. Have a great day.`,
        objectionHandlers: {
          not_interested: "Totally fair — can I ask, are you happy with how many new customers find you online right now?",
          too_busy: "No worries — the video takes 2 minutes to watch. What's the best email to send it to?",
          send_email: "Of course — and is there a name I should put it to?",
        },
        emailCaptureScript: "Perfect — what's the best email? I'll read it back to confirm.",
        estimatedCallDuration: '2-3 minutes',
        primaryCTA: 'Get permission to send Loom video',
      });
    }

    try {
      const response = await generateAiContent(ai, { prompt: callPrompt, responseMimeType: 'application/json', temperature: 0.35, cacheTtlMs: 300000 });
      const parsed = safeJsonParse(response?.text, null);
      if (parsed && parsed.script) return res.json({ source: 'gemini', ...parsed });
    } catch (e: any) {
      console.warn('Gemini call script generation failed:', e.message);
    }

    return res.json({ source: 'deterministic_fallback', script: fallbackScript });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

interface OutboundSmsDispatchResult {
  httpStatus: number;
  body: Record<string, any>;
  retryAfterSeconds?: number;
}

const inFlightSendResponsesByIdemKey = new Map<string, Promise<OutboundSmsDispatchResult>>();

function buildStoredAttemptResponse(
  attempt: Awaited<ReturnType<typeof getDbSmsSendAttemptById>>,
  fallbackFrom: string,
  fallbackRecipient: string,
  fallbackLeadId: string | number | null
): OutboundSmsDispatchResult {
  if (!attempt) {
    return {
      httpStatus: 504,
      body: {
        success: false,
        duplicate: true,
        status: 'UNKNOWN',
        error: 'Previous send attempt could not be resolved.',
        code: 'INDETERMINATE_SEND',
        httpStatus: 504,
      },
    };
  }
  const st = String(attempt.status || 'FAILED').toUpperCase();
  if (st === 'SENT') {
    return {
      httpStatus: 200,
      body: {
        success: true,
        duplicate: true,
        dbSynced: true,
        provider_message_id: attempt.externalMessageId || null,
        messageId: attempt.externalMessageId || null,
        status: 'SENT',
        delivered_status: 'SENT',
        sent_at: attempt.updatedAt?.toISOString?.() || new Date().toISOString(),
        from: attempt.fromNumber || fallbackFrom,
        recipient: attempt.phoneE164 || attempt.phone || fallbackRecipient,
        lead_id: fallbackLeadId,
      },
    };
  }
  if (st === 'FAILED') {
    const httpStatus = attempt.httpStatus || 409;
    return {
      httpStatus,
      body: {
        success: false,
        duplicate: true,
        status: 'FAILED',
        error: attempt.errorMessage || 'Duplicate of failed send attempt',
        code: attempt.errorCode || undefined,
        httpStatus,
        batchId: attempt.batchId || undefined,
      },
    };
  }
  const indeterminateStatus = attempt.httpStatus || 504;
  return {
    httpStatus: indeterminateStatus,
    body: {
      success: false,
      duplicate: true,
      status: st === 'RESERVED' ? 'UNKNOWN' : st,
      error: attempt.errorMessage || 'Previous send attempt status is indeterminate',
      code: attempt.errorCode || 'INDETERMINATE_SEND',
      httpStatus: indeterminateStatus,
      batchId: attempt.batchId || undefined,
    },
  };
}

async function executeOutboundSmsDispatch(req: AuthRequest, res: express.Response) {
  // MCA-010: EVERY sms.send outcome is audited — success, denial and
  // failure — including early validation/config returns that happen
  // before a send attempt is reserved (staging finding 2026-12-19:
  // sender-not-configured denial left no audit row).
  const auditSmsSend = async (
    outcome: 'success' | 'denied' | 'failed',
    reason: string,
    resourceId?: string | number | null,
    newData?: unknown
  ) => {
    await recordAudit(getAuditStore(), {
      organizationId: Number((req as any).dbUser?.organizationId ?? 1),
      ...auditActorFromRequest(req),
      action: 'sms.send',
      resourceType: 'lead',
      resourceId: String(
        resourceId ?? (req.body || {}).leadId ?? (req.body || {}).to ?? 'unknown'
      ),
      outcome,
      reason: outcome === 'success' ? null : reason,
      ...(newData !== undefined ? { newData } : {}),
    });
  };
  try {
    const {
      to,
      leadId,
      content,
      batchId,
      from,
      fromNumber,
      idempotencyKey,
      smsType,
      allowResend,
    } = req.body || {};

    if (!to || !content) {
      await auditSmsSend('denied', 'MISSING_RECIPIENT_OR_CONTENT: Recipient phone number and message content are required.');
      return res.status(400).json({
        success: false,
        error: 'Recipient phone number and message content are required.',
      });
    }

    const cleanIdempotencyKey = String(idempotencyKey || '').trim();
    if (!cleanIdempotencyKey) {
      await auditSmsSend('denied', 'MISSING_IDEMPOTENCY_KEY: Parameter "idempotencyKey" is required.');
      return res.status(400).json({
        success: false,
        error: 'Parameter "idempotencyKey" is required.',
        code: 'MISSING_IDEMPOTENCY_KEY',
      });
    }

    const phoneE164 = normalizePhoneToE164(to);
    if (!phoneE164) {
      await auditSmsSend('denied', `INVALID_RECIPIENT_PHONE: Invalid recipient phone number: "${to}".`);
      return res.status(400).json({
        success: false,
        error: `Invalid recipient phone number: "${to}". Expected a valid E.164 phone number.`,
        code: 'INVALID_RECIPIENT_PHONE',
      });
    }

    // MCA-039 per-tenant numbers: a From number that is a VERIFIED
    // sender-registry identity for this organisation is authorised in
    // addition to the env-configured sender. Anything else keeps the
    // existing env-allowlist behaviour (rejected, never substituted).
    const requestedFrom = String(from || fromNumber || '').trim();
    let orgVerifiedFromNumbers: string[] = [];
    let orgSenderMessagingProfileId: string | null = null;
    if (requestedFrom && req.dbUser?.organizationId) {
      try {
        const orgSenders = await listSenderIdentities(req.dbUser.organizationId);
        const verdict = evaluateSender(orgSenders, {
          organizationId: req.dbUser.organizationId,
          fromNumber: requestedFrom,
          channel: 'sms',
        });
        if (verdict.allowed && verdict.sender) {
          orgVerifiedFromNumbers = [verdict.sender.phoneE164];
          orgSenderMessagingProfileId = verdict.sender.messagingProfileId || null;
        }
      } catch (err: any) {
        console.warn('[SMS Send] org sender lookup warning:', err?.message);
      }
    }
    const senderCheck = resolveAndValidateSenderNumber({
      requestedFromNumber: requestedFrom || undefined,
      authorizedFromNumbers: orgVerifiedFromNumbers,
    });
    if (!senderCheck.ok) {
      await auditSmsSend('denied', `INVALID_SENDER_NUMBER: ${senderCheck.errorDetail || 'Sender not configured.'}`);
      return res.status(400).json({
        success: false,
        error: senderCheck.errorDetail,
        code: 'INVALID_SENDER_NUMBER',
      });
    }
    const usedFromNumber = senderCheck.fromNumber;
    const usedMessagingProfileId = orgSenderMessagingProfileId || getAuthoritativeMessagingProfileId();

    const sanitized = sanitizeSmsBody(String(content));
    if (!sanitized.text) {
      await auditSmsSend('denied', 'EMPTY_CONTENT: SMS content cannot be empty.');
      return res.status(400).json({
        success: false,
        error: 'SMS content cannot be empty.',
        code: 'EMPTY_CONTENT',
      });
    }

    const dbUser = req.dbUser!;

    const isUnlinkedTarget = isUnlinkedLeadRef(leadId);
    let targetLead =
      leadId && !isUnlinkedTarget
        ? await getDbLeadById(leadId)
        : null;
    if (targetLead && Number(targetLead.organizationId ?? 1) !== Number(dbUser.organizationId ?? 1)) {
      await auditSmsSend('denied', 'CROSS_ORGANIZATION: Cross-organization lead access denied', leadId ?? phoneE164);
      return res.status(403).json({ error: 'Forbidden: Cross-organization lead access denied' });
    }
    if (!targetLead || targetLead.deletedAt) {
      targetLead = await findLeadByPhone(phoneE164, dbUser.organizationId);
    }
    const resolvedLeadIdentifier: string | number | null =
      targetLead?.id ?? (isUnlinkedTarget ? null : (leadId ?? null));
    const publicLeadRef =
      targetLead?.leadId ||
      (!isUnlinkedTarget && leadId ? leadId : resolveSmsSyntheticLeadId(null, phoneE164));

    if (leadId && !isUnlinkedTarget && !targetLead) {
      await auditSmsSend('denied', 'LEAD_NOT_FOUND: Lead not found in your organization', publicLeadRef);
      return res.status(404).json({ error: 'Lead not found in your organization' });
    }

    if (targetLead && !canUserAccessLead(dbUser, targetLead)) {
      await auditSmsSend('denied', 'LEAD_ACCESS_DENIED: You do not have access to this lead', publicLeadRef);
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }
    if (!targetLead && isRestrictedSalesRole(dbUser.role)) {
      await auditSmsSend('denied', 'RESTRICTED_ROLE_UNLINKED: Restricted roles cannot message unlinked numbers', publicLeadRef);
      return res.status(403).json({ error: 'Forbidden: Restricted roles cannot message unlinked numbers' });
    }

    const existingInFlight = inFlightSendResponsesByIdemKey.get(cleanIdempotencyKey);
    if (existingInFlight) {
      const siblingResult = await existingInFlight;
      if (siblingResult.retryAfterSeconds !== undefined) {
        res.setHeader('Retry-After', String(siblingResult.retryAfterSeconds));
      }
      return res.status(siblingResult.httpStatus).json({
        ...siblingResult.body,
        duplicate: true,
      });
    }

    const reservation = await reserveDbSmsSendAttempt({
      idempotencyKey: cleanIdempotencyKey,
      batchId: batchId ? String(batchId) : null,
      leadId: targetLead?.id ?? null,
      organizationId: dbUser.organizationId,
      phone: String(to).trim(),
      phoneE164,
      fromNumber: usedFromNumber,
    });

    if (reservation.duplicate) {
      let latestAttempt: any = reservation.attempt;
      for (let i = 0; i < 6 && String(latestAttempt?.status || '').toUpperCase() === 'RESERVED'; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        latestAttempt = (await getDbSmsSendAttemptById(reservation.attempt.id)) || latestAttempt;
      }
      const stored = buildStoredAttemptResponse(
        latestAttempt,
        usedFromNumber,
        phoneE164,
        publicLeadRef
      );
      if (!stored.body.success) {
        await auditSmsSend(
          'denied',
          `DUPLICATE_ATTEMPT: ${stored.body.code || 'DUPLICATE'}: ${stored.body.error || 'Duplicate of previous send attempt'}`,
          publicLeadRef
        );
      }
      return res.status(stored.httpStatus).json(stored.body);
    }

    const attemptId = reservation.attempt.id;

    const dispatchPromise = (async (): Promise<OutboundSmsDispatchResult> => {
      return await withSmsRecipientLock(phoneE164, async (): Promise<OutboundSmsDispatchResult> => {
        const timestamp = new Date().toISOString();

        // Compliance gate (batch 3): suppression wins, then consent
        // registry / lead-record evidence / prior-inbound exemption.
        // Unknown consent fails closed for marketing SMS.
        const gate = await checkOutboundConsentGate({
          phone: phoneE164,
          organizationId: dbUser.organizationId,
          channel: 'sms',
          lead: targetLead,
        });
        // Operator test allowlist: manual single sends only (no batch,
        // campaign, sequence or AI), bypass caps/quiet-hours/consent-
        // registry for the operator's own numbers. Opt-out/revoked
        // consent and the sender registry below are never bypassed.
        const isManualSend = !batchId && !(req.body || {}).aiGenerated;
        const userCompliance = await resolveActorCompliance(dbUser.organizationId, dbUser.id);
        const userComplianceBypass = Boolean(userCompliance && !gate.allowed &&
          consentExemptionApplies(userCompliance.enforced, 'sms', gate.code));
        const testBypass = operatorTestBypass({
          phone: phoneE164,
          manual: isManualSend,
          consentCode: gate.allowed ? null : gate.code,
        });
        if (testBypass.bypass) {
          await auditSmsSend(
            'success',
            'operator_test_allowlist',
            publicLeadRef,
            { operatorTestBypass: true, reason: 'operator_test_allowlist', consentCode: gate.code || null }
          );
        }
        if (!gate.allowed && !testBypass.bypass && !userComplianceBypass) {
          const msg = gate.reason || 'Recipient has not consented to SMS.';
          await auditSmsSend('denied', `${gate.code || 'CONSENT_REQUIRED'}: ${msg}`, publicLeadRef);
          const httpStatus = gate.code === 'OPTED_OUT' ? 409 : 403;
          await finalizeDbSmsSendAttempt(attemptId, {
            status: 'FAILED',
            httpStatus,
            errorCode: gate.code || 'CONSENT_REQUIRED',
            errorMessage: msg,
          });
          return {
            httpStatus,
            body: {
              success: false,
              status: 'FAILED',
              error: msg,
              code: gate.code || 'CONSENT_REQUIRED',
              consentStatus: gate.consentStatus,
              httpStatus,
              batchId: batchId || undefined,
            },
          };
        }

        // Sprint 2 MCA-014/013: sender registry + compliance gate v2,
        // layered after the Sprint 1 consent gate (unchanged, fail-closed).
        const senderGate = await checkSenderAllowed({
          organizationId: dbUser.organizationId,
          fromNumber: usedFromNumber,
          channel: 'sms',
        });
        if (!senderGate.allowed) {
          await finalizeDbSmsSendAttempt(attemptId, {
            status: 'FAILED', httpStatus: 403,
            errorCode: senderGate.code, errorMessage: senderGate.reason,
          });
          await auditSmsSend('denied', `${senderGate.code}: ${senderGate.reason}`, publicLeadRef);
          return { httpStatus: 403, body: { success: false, status: 'FAILED',
            error: senderGate.reason, code: senderGate.code, httpStatus: 403,
            batchId: batchId || undefined } };
        }
        if (complianceGateEnforced() && !testBypass.bypass) {
          const counts = await getContactFrequencyCounts({
            organizationId: dbUser.organizationId, phoneE164, channel: 'sms',
          });
          const compliance = checkComplianceGate({
            channel: 'sms',
            now: new Date(),
            leadTimezone: timezoneForLead({ ...(targetLead || {}), phoneE164 }),
            ...counts,
            isAiGenerated: Boolean((req.body || {}).aiGenerated),
            aiDisclosureIncluded: Boolean((req.body || {}).aiDisclosureIncluded),
            transactional: Boolean((req.body || {}).transactional) ||
              String(smsType || '').toLowerCase() === 'reply',
            exemptions: userCompliance ? exemptionsFor(userCompliance.enforced, 'sms') : undefined,
          });
          if (!compliance.allowed) {
            const leadTz = timezoneForLead({ ...(targetLead || {}), phoneE164 });
            const nextAllowed = nextAllowedAfterBlock({
              code: compliance.code,
              now: new Date(),
              leadTimezone: leadTz,
              config: complianceConfigFromEnv(),
              oldestSentAt:
                compliance.code === 'FREQUENCY_CAP_WEEKLY'
                  ? counts.oldestSent7d ?? null
                  : counts.oldestSent24h ?? null,
            });
            const nextAllowedAt = nextAllowed ? nextAllowed.toISOString() : null;
            const errorWithRetry = nextAllowedAt
              ? `${compliance.reason}. Next allowed: ${nextAllowedAt}`
              : compliance.reason;
            await finalizeDbSmsSendAttempt(attemptId, {
              status: 'FAILED', httpStatus: 403,
              errorCode: compliance.code, errorMessage: errorWithRetry,
            });
            await auditSmsSend('denied', `${compliance.code}: ${errorWithRetry}`, publicLeadRef);
            return { httpStatus: 403, body: { success: false, status: 'FAILED',
              error: errorWithRetry, code: compliance.code, httpStatus: 403,
              limitBlocked: isLimitBlockCode(compliance.code),
              nextAllowedAt,
              retryAfterMs: nextAllowed ? Math.max(0, nextAllowed.getTime() - Date.now()) : undefined,
              batchId: batchId || undefined } };
          }
        }

        if (userCompliance) {
          await auditComplianceBypass({
            organizationId: dbUser.organizationId, actorUserId: dbUser.id,
            actorEmail: dbUser.email, actorRole: dbUser.role, channel: 'sms',
            resourceId: String(publicLeadRef),
            flagsUsed: userCompliance.exemptFlags.filter((f) => f.startsWith('sms')),
          });
        }
        const guard = await checkOutboundRecipientGuard({
          phoneE164,
          smsType: smsType ? String(smsType) : null,
          allowResend: Boolean(allowResend),
          excludeAttemptId: attemptId,
        });
        if (!guard.allowed) {
          await auditSmsSend('denied', `${guard.code}: ${guard.reason}`, publicLeadRef);
          await finalizeDbSmsSendAttempt(attemptId, {
            status: 'FAILED',
            httpStatus: guard.httpStatus,
            errorCode: guard.code,
            errorMessage: guard.reason,
          });
          return {
            httpStatus: guard.httpStatus,
            body: {
              success: false,
              status: 'FAILED',
              error: guard.reason,
              code: guard.code,
              httpStatus: guard.httpStatus,
              batchId: batchId || undefined,
            },
          };
        }

        // Sprint 3 MCA-028: plan-cap check BEFORE dispatch, in SMS
        // segments. Over cap (or expired/inactive subscription) blocks
        // with an audited denial; legacy orgs are unlimited. Metering
        // happens after a confirmed send below and never fakes success.
        const smsSegments = countSmsSegments(sanitized.text);
        const capDecision = await checkUsageCap({
          organizationId: dbUser.organizationId,
          metric: USAGE_METRICS.SMS_SEGMENT,
          units: smsSegments,
          actor: auditActorFromRequest(req),
        });
        if (!capDecision.allowed) {
          await auditSmsSend('denied', `${capDecision.code}: ${capDecision.reason}`, publicLeadRef);
          await finalizeDbSmsSendAttempt(attemptId, {
            status: 'FAILED',
            httpStatus: 402,
            errorCode: capDecision.code,
            errorMessage: capDecision.reason,
          });
          return {
            httpStatus: 402,
            body: {
              success: false,
              status: 'FAILED',
              error: capDecision.reason,
              code: capDecision.code,
              httpStatus: 402,
              batchId: batchId || undefined,
              usage: {
                metric: capDecision.metric,
                used: capDecision.used,
                cap: capDecision.cap,
                remaining: capDecision.remaining,
                periodKey: capDecision.periodKey,
                planId: capDecision.planId,
              },
            },
          };
        }

        const apiKey = process.env.TELNYX_API_KEY;
        if (!apiKey) {
          await auditSmsSend('failed', 'MISSING_TELNYX_API_KEY: TELNYX_API_KEY not configured', publicLeadRef);
          await finalizeDbSmsSendAttempt(attemptId, {
            status: 'FAILED',
            httpStatus: 503,
            errorCode: 'MISSING_TELNYX_API_KEY',
            errorMessage: 'TELNYX_API_KEY not configured',
          });
          if (resolvedLeadIdentifier !== null) {
            await markDbLeadFailSms(resolvedLeadIdentifier, {
              reason: 'TELNYX_API_KEY not configured',
              timestamp,
            }).catch(() => null);
          }
          return {
            httpStatus: 503,
            body: {
              success: false,
              status: 'FAILED',
              error: 'TELNYX_API_KEY not configured',
              code: 'MISSING_TELNYX_API_KEY',
              httpStatus: 503,
              batchId: batchId || undefined,
              ...(targetLead ? { leadStage: 'Fail SMS' } : {}),
            },
          };
        }

        const telnyxResult = await sendTelnyxSms({
          apiKey,
          to: phoneE164,
          text: sanitized.text,
          preferredFromNumber: usedFromNumber,
          preferredMessagingProfileId: usedMessagingProfileId,
          authorizedFromNumbers: orgVerifiedFromNumbers,
        });

        if (telnyxResult.ok) {
          const providerMessageId = telnyxResult.providerMessageId;
          let contactedResult: {
            changed: boolean;
            status?: string;
            firstConnectionAttempt?: string;
            firstConnectionLabel?: string;
            lastContactedAt?: string;
            lastActivityAt?: string;
            lastContactMethod?: string;
          } | null = null;

          // Provider accepted the message. It may only be reported as
          // Sent once the sms_messages row is in the database (with a
          // retry for transient failures). Previously an insert error
          // was logged as a warning and HTTP 200 success returned with
          // dbSynced=false, which the client ignored — the SMS was
          // delivered but history/lead state never updated in the DB.
          const persistResult = await persistSentSmsWithRetry<{ id?: unknown }>(() =>
            addDbLeadSms(resolvedLeadIdentifier, {
              phone: phoneE164,
              message: sanitized.text,
              direction: 'Outbound',
              status: 'SENT',
              provider: 'Telnyx Messaging v2',
              ...(providerMessageId ? { externalMessageId: providerMessageId } : {}),
              sentAt: timestamp,
              organizationId: dbUser.organizationId,
              user: dbUser,
            })
          );

          // MCA-028 metering: idempotent per provider message id (send
          // idempotency key as fallback). The message was sent either
          // way, so it is metered even if persistence failed.
          await meterSmsSegments({
            organizationId: dbUser.organizationId,
            segments: smsSegments,
            providerMessageId: providerMessageId || null,
            idempotencyKey: cleanIdempotencyKey,
            actor: auditActorFromRequest(req),
          });
          if (resolvedLeadIdentifier !== null) {
            contactedResult = await markDbLeadContacted(resolvedLeadIdentifier, {
              channel: 'SMS',
              timestamp,
            }).catch(() => null);
          }

          const persistError = persistResult.ok ? null : persistResult.error;
          const persistedDbId = persistResult.ok ? persistResult.dbId : null;
          if (persistError) {
            // Sanitized pg details only: Drizzle's wrapper message
            // embeds query params (phone + message body).
            const persistErrorLog = formatSmsPersistErrorForLog(persistError);
            console.error(
              '[SMS Send] Provider accepted SMS but DB persistence failed:',
              persistErrorLog
            );
            await finalizeDbSmsSendAttempt(attemptId, {
              status: 'UNKNOWN',
              httpStatus: 502,
              errorCode: 'SMS_DB_PERSIST_FAILED',
              errorMessage: `Provider accepted message ${providerMessageId || '(no id)'} but database persistence failed: ${persistErrorLog}`,
              externalMessageId: providerMessageId || null,
              leadId: targetLead?.id ?? null,
            });
            await auditSmsSend(
              'failed',
              `SMS_DB_PERSIST_FAILED: ${persistErrorLog}`,
              publicLeadRef,
              { providerMessageId: providerMessageId || null, from: usedFromNumber }
            );
            return {
              httpStatus: 502,
              body: {
                success: false,
                dbSynced: false,
                status: 'UNKNOWN',
                error:
                  'SMS was accepted by the provider but could not be saved to the database. Do not resend until history is checked.',
                code: 'SMS_DB_PERSIST_FAILED',
                httpStatus: 502,
                provider_message_id: providerMessageId || null,
                messageId: providerMessageId || null,
                sent_at: timestamp,
                from: telnyxResult.fromNumber,
                recipient: phoneE164,
                lead_id: publicLeadRef,
                contacted: contactedResult,
                batchId: batchId || undefined,
              },
            };
          }

          await finalizeDbSmsSendAttempt(attemptId, {
            status: 'SENT',
            httpStatus: telnyxResult.httpStatus,
            externalMessageId: providerMessageId || null,
            leadId: targetLead?.id ?? null,
          });

          await auditSmsSend('success', '', publicLeadRef, {
            providerMessageId: providerMessageId || null,
            from: usedFromNumber,
            dbId: persistedDbId,
          });

          return {
            httpStatus: 200,
            body: {
              success: true,
              dbSynced: true,
              db_id: persistedDbId,
              provider_message_id: providerMessageId || null,
              messageId: providerMessageId || null,
              content: sanitized.text,
              client_message_id: cleanIdempotencyKey,
              status: 'SENT',
              delivered_status: 'SENT',
              sent_at: timestamp,
              from: telnyxResult.fromNumber,
              messagingProfileId: telnyxResult.messagingProfileId,
              recipient: phoneE164,
              lead_id: publicLeadRef,
              contacted: contactedResult,
              ...(sanitized.warnings.length > 0 ? { warnings: sanitized.warnings } : {}),
            },
          };
        }

        const detail = telnyxResult.errorDetail || `Telnyx HTTP ${telnyxResult.httpStatus}`;
        const retryAfterSeconds =
          telnyxResult.retryAfterMs !== undefined && Number.isFinite(telnyxResult.retryAfterMs)
            ? Math.max(1, Math.ceil(telnyxResult.retryAfterMs / 1000))
            : undefined;

        // UNKNOWN outcome: not metered — send is unconfirmed, and the
        // reconciliation path has no segment count. Documented
        // under-count risk; cap check already ran pre-dispatch.
        if (telnyxResult.outcome === 'UNKNOWN') {
          const httpStatus = telnyxResult.httpStatus || 504;
          console.error('[SMS Send] Indeterminate Telnyx outcome (UNKNOWN):', httpStatus, detail);
          await auditSmsSend('failed', `${telnyxResult.telnyxErrorCode || 'INDETERMINATE_SEND'}: ${detail}`, publicLeadRef);
          await finalizeDbSmsSendAttempt(attemptId, {
            status: 'UNKNOWN',
            httpStatus,
            errorCode: telnyxResult.telnyxErrorCode || 'INDETERMINATE_SEND',
            errorMessage: detail,
          });
          return {
            httpStatus,
            retryAfterSeconds,
            body: {
              success: false,
              status: 'UNKNOWN',
              timedOut: Boolean(telnyxResult.timedOut),
              error: detail,
              code: telnyxResult.telnyxErrorCode || 'INDETERMINATE_SEND',
              httpStatus,
              retryAfterMs: telnyxResult.retryAfterMs,
              batchId: batchId || undefined,
            },
          };
        }

        const httpStatus = telnyxResult.httpStatus || 422;
        console.error(
          '[SMS Send] Telnyx rejected message:',
          httpStatus,
          JSON.stringify(telnyxResult.rawError || { error: detail })
        );
        await auditSmsSend('failed', `${telnyxResult.telnyxErrorCode || 'PROVIDER_ERROR'}: ${detail}`, publicLeadRef);
        await finalizeDbSmsSendAttempt(attemptId, {
          status: 'FAILED',
          httpStatus,
          errorCode: telnyxResult.telnyxErrorCode || null,
          errorMessage: detail,
        });
        if (resolvedLeadIdentifier !== null) {
          await markDbLeadFailSms(resolvedLeadIdentifier, {
            reason: detail,
            timestamp,
          }).catch(() => null);
        }
        return {
          httpStatus,
          retryAfterSeconds,
          body: {
            success: false,
            status: 'FAILED',
            error: detail,
            code: telnyxResult.telnyxErrorCode,
            httpStatus,
            retryAfterMs: telnyxResult.retryAfterMs,
            batchId: batchId || undefined,
            ...(targetLead ? { leadStage: 'Fail SMS' } : {}),
          },
        };
      });
    })();

    inFlightSendResponsesByIdemKey.set(cleanIdempotencyKey, dispatchPromise);
    try {
      const result = await dispatchPromise;
      if (result.retryAfterSeconds !== undefined) {
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
      }
      return res.status(result.httpStatus).json(result.body);
    } finally {
      inFlightSendResponsesByIdemKey.delete(cleanIdempotencyKey);
    }
  } catch (error: any) {
    console.error('SMS send dispatch error:', error);
    await auditSmsSend('failed', `DISPATCH_ERROR: ${error?.message || 'Message could not be sent.'}`);
    return res.status(500).json({ error: 'Message could not be sent. Please try again later.' });
  }
}

// Server-side SMS Dispatch Endpoint (Phase 2C & Phase 5C)
// Abstracts messaging provider (e.g. Telnyx) securely without exposing backend credentials to frontend
app.post('/api/sms/send', requireActiveUser, executeOutboundSmsDispatch);

// Sprint 2 (MCA-010/014/018/019/020): durable queue, sender registry,
// audit log, webhook replay. SMS jobs dispatch through the exact same
// gated path as interactive sends (consent + sender + compliance).
app.use('/api', createSprint2Router({
  dispatchSmsJob: async (job) => {
    const payload: any = job.payload || {};
    const actor = payload._actor || {};
    let httpStatus = 500;
    let body: any = { success: false, error: 'No response from dispatch' };
    const fakeReq: any = {
      body: {
        to: payload.to,
        leadId: payload.leadId ?? job.leadId,
        content: payload.content,
        batchId: job.campaignId || undefined,
        from: payload.from,
        idempotencyKey: payload.idempotencyKey || job.idempotencyKey,
        smsType: payload.smsType,
        transactional: payload.transactional,
        aiGenerated: payload.aiGenerated,
        aiDisclosureIncluded: payload.aiDisclosureIncluded,
      },
      dbUser: {
        id: actor.id ?? job.createdByUserId,
        email: actor.email || null,
        role: actor.role || 'Admin',
        organizationId: job.organizationId,
      },
      headers: {},
      ip: 'job-queue',
    };
    const fakeRes: any = {
      setHeader: () => fakeRes,
      status: (code: number) => { httpStatus = code; return fakeRes; },
      json: (payloadBody: any) => { body = payloadBody; return fakeRes; },
    };
    await executeOutboundSmsDispatch(fakeReq, fakeRes);
    // MCA-039: record the per-recipient campaign outcome (sent /
    // blocked with gate code / failed / unknown) and close the
    // campaign when no queued recipients remain.
    if (payload.campaignRecipientId != null) {
      await markCampaignSmsOutcome(job.organizationId, Number(payload.campaignRecipientId), {
        httpStatus,
        code: body?.code || null,
        error: body?.error || null,
        providerRef: body?.provider_message_id || null,
      }).catch(() => null);
      if (payload.campaignDbId != null) {
        await markCampaignCompleteIfDone(job.organizationId, Number(payload.campaignDbId))
          .catch(() => null);
      }
    }
    return { httpStatus, body };
  },
}));

// Sprint 3 (MCA-027): Stripe billing core — plans, subscription state,
// checkout/portal sessions, signed idempotent webhook. Fail-closed when
// Stripe is unconfigured; pre-billing orgs stay on the legacy plan.
app.use('/api', createBillingRouter());

// Sprint 3 (MCA-029): self-serve signup + org provisioning + onboarding
// checklist. Verified-email, no-membership users provision an org on the
// local trial; invited users still claim invites, members are redirected.
app.use('/api', createOnboardingRouter());

// Sprint 3 (MCA-030): sender/domain setup wizard — attested sender
// verification flow, email domain SPF/DKIM/DMARC DNS checks, and the
// consent import step. Mutations are org-admin only and audited.
app.use('/api', createSenderSetupRouter());

// Sprint 3 (MCA-053): team members/roles/permissions — permission
// matrix gates (requirePermission), seat-capped invites, last-admin
// protection. Legacy /api/users* routes delegate to the same service.
app.use('/api', createTeamRouter());

// Sprint 4 batch A (MCA-031/032): custom fields/tags/segments/smart
// lists/saved views + multiple pipelines/stages/SLA/assignment rules.
// Org-scoped, leads.manage builds, plan-gated mutations; default
// pipeline preserves the existing lead_status stage behaviour.
app.use('/api', createLeadManagementRouter());

// Sprint 4 batch C (MCA-035/039/046): call-recording metadata with
// on-demand Telnyx playback/transcription (audio stays at Telnyx),
// per-tenant verified number assignments + campaign builder on the
// durable queue, and real email sending (env-configured provider,
// SPF/DKIM/DMARC domain gate, consent/suppression, unsubscribe).
app.use('/api', createCampaignEmailRecordingRouter());

// Sprint 5 batch A (MCA-036/037/038): inbound voice routing/IVR/
// voicemail with the Sophia agent on the operator's local home PC
// (outbound heartbeat/poll/sync only, no inbound PC ports), number
// pools + reputation/quarantine, and the gated power dialer.
app.use('/api', createCallingRouter());

// Sprint 5 batch B (MCA-040..043): tracked links + conversation SLA,
// Sophia config versioning/evals, disclosure/AMD/handoff/QA/cost, and
// the server agent runtime with approval gates. Mounted at root for
// the public /l/{code} resolver; tenant API under /api/ai-ops/*.
app.use(createAiOpsRouter());

// Sprint 5 batch C (MCA-045/047/048): AI SMS governance modes,
// sequences + unified inbox, native workflow builder. Mounted at
// root for the cron no-reply sweep; tenant API under
// /api/automation/*.
app.use(createAutomationRouter());

// Sprint 6 batch A (MCA-044/051): AI cost ledger + budgets + model
// routing + PII redaction policy, attribution + cost-per-meeting +
// report definitions/snapshots. Tenant API under /api/ai-cost/* and
// /api/attribution/*; reads degrade pre-0014, mutations fail closed.
app.use('/api', createCostAttributionRouter());

// Sprint 6 batch B (MCA-049/050): public API v1 (API keys / OAuth,
// scoped, per-credential rate limited, plan-gated), webhook
// subscriptions on the durable queue, calendar/CRM connector
// framework. Management under /api/integrations/api|connectors/*;
// credential auth fails closed pre-0014.
app.use('/api', createPublicApiRouter());

// Sprint 6 batch C (MCA-052/054): server-side client portal
// (grant-scoped external viewers, magic-link invites, signed
// sessions, audited) + help centre / live status / support tickets.
// Portal auth fails closed pre-0014 / unconfigured signing secret.
app.use('/api', createPortalSupportRouter());

// Sprint 5 follow-up: server-side migration runner. Director-only,
// exact typed confirmation, audited; replaces manual Neon SQL-editor
// pastes that kept truncating mid-migration. Applies to whichever
// database this deployment points to (preview = staging DB,
// production = production DB) and says so in every response.
app.use('/api', createMigrationRouter());

// Sprint 7 batch B (MCA-057/058): SSO/MFA/security policy + SOC 2
// readiness. Pre-0015 reads degrade, mutations fail closed; legacy
// org is grandfather-exempt from MFA/SSO enforcement by default.
app.use('/api', createSecurityComplianceRouter());

// Consent registry (Sprint 1 P0 batch 3): record/inspect consent evidence.
// Recording consent is an explicit operator action with source/date; the
// send gate fails closed when no granted record exists.
app.post('/api/consents', requireActiveUser, async (req: AuthRequest, res: express.Response) => {
  const dbUser = req.dbUser!;
  const body = req.body || {};
  const phone = String(body.phone || '').trim();
  const source = String(body.source || '').trim();
  if (!phone || !source) {
    return res.status(400).json({ error: 'phone and source are required', code: 'CONSENT_BAD_REQUEST' });
  }
  const ok = await recordContactConsent({
    phone,
    organizationId: dbUser.organizationId,
    leadId: body.leadId ? Number(body.leadId) : null,
    channel: body.channel ? String(body.channel) : 'sms',
    status: body.status === 'revoked' ? 'revoked' : 'granted',
    source,
    method: body.method ? String(body.method) : null,
    scope: body.scope ? String(body.scope) : null,
    proof: body.proof ? String(body.proof) : null,
    capturedAt: body.capturedAt ? new Date(body.capturedAt) : undefined,
    expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
  });
  if (!ok) return res.status(400).json({ error: 'Invalid phone number', code: 'CONSENT_BAD_PHONE' });
  return res.json({ success: true });
});

app.get('/api/consents/status', requireActiveUser, async (req: AuthRequest, res: express.Response) => {
  const dbUser = req.dbUser!;
  const phone = String(req.query.phone || '').trim();
  if (!phone) return res.status(400).json({ error: 'phone is required' });
  const status = await getContactConsentStatus(
    phone,
    dbUser.organizationId,
    String(req.query.channel || 'sms')
  );
  return res.json({ success: true, ...status });
});


// =======================================================
// PHASE 3A: SOPHIA DAILY BRIEFING & EXECUTIVE INSIGHTS
// =======================================================


app.post('/api/ai/daily-briefing', requireActiveUser, async (req, res) => {
  try {
    const { stats } = req.body;
    const ai = getGemini();

    if (!stats) {
      return res.json({
        source: 'local_engine',
        briefing: generateDeterministicDailyBriefing({}),
      });
    }

    if (!ai) {
      return res.json({
        source: 'local_engine',
        briefing: generateDeterministicDailyBriefing(stats),
      });
    }

    const prompt = `You are Sophia, the AI Sales Representative and Business Intelligence Assistant for Marketing Charm Agency (MCA).
Generate an executive daily morning briefing based ONLY on the following real CRM metrics:
- Follow-ups Due Today: ${stats.followUpsDue || 0}
- Hot Leads Count: ${stats.hotLeadsCount || 0}
- Active Retainer Proposals: ${stats.proposalCount || 0}
- Active Outreach Campaigns: ${stats.activeCampaigns || 0}
- Estimated Pipeline MRR: ${(stats.pipelineMRR || 0).toLocaleString()}
- Confirmed Won MRR: ${(stats.wonMRR || 0).toLocaleString()}
- Top Priority Action: ${JSON.stringify(stats.topPriority || {})}

CRITICAL RULES:
1. Ground every sentence strictly in these exact numbers. DO NOT invent fake companies, fake stats, or fake revenue.
2. Return STRICT JSON with this schema:
{
  "greeting": "Professional greeting to Agency Leadership",
  "summary_paragraphs": [
    "Paragraph 1 summarizing today's active priorities, follow-ups due, and hot target count",
    "Paragraph 2 highlighting pipeline MRR vs confirmed won MRR and proposal opportunities",
    "Paragraph 3 outlining the primary strategic recommendation for today"
  ],
  "top_priority": {
    "lead_name": "Name of top priority business",
    "action": "Specific recommended execution",
    "reason": "Clear tactical rationale"
  }
}`;

    const response = await generateAiContent(ai, {
      prompt,
      responseMimeType: 'application/json',
      temperature: 0.2,
      cacheTtlMs: 600000,
    });

    const parsed = safeJsonParse(response?.text, null);
    if (parsed && parsed.summary_paragraphs) {
      return res.json({
        source: 'gemini',
        briefing: parsed,
      });
    }

    return res.json({
      source: 'local_engine',
      briefing: generateDeterministicDailyBriefing(stats),
    });
  } catch (error: any) {
    console.warn('Daily briefing fallback:', error.message);
    return res.json({
      source: 'local_engine',
      briefing: generateDeterministicDailyBriefing(req.body?.stats || {}),
    });
  }
});

app.post('/api/ai/executive-insights', requireActiveUser, async (req, res) => {
  try {
    const { summaryData } = req.body;
    const ai = getGemini();

    if (!summaryData) {
      return res.json({
        source: 'local_engine',
        insights: generateDeterministicExecutiveInsights({}),
      });
    }

    if (!ai) {
      return res.json({
        source: 'local_engine',
        insights: generateDeterministicExecutiveInsights(summaryData),
      });
    }

    const prompt = `You are Sophia, AI Intelligence Assistant for Marketing Charm Agency (MCA).
Review the following CRM operational facts and return 4-5 strategic executive insights:
Data:
- Pipeline MRR: ${summaryData.pipelineMRR || 0}
- Confirmed Won MRR: ${summaryData.wonMRR || 0}
- Overdue Follow-ups: ${summaryData.overdueFollowUpsCount || 0}
- Stalled Proposals: ${summaryData.stalledProposalsCount || 0}
- Hot Leads: ${summaryData.hotLeadsCount || 0}
- Active Campaigns: ${summaryData.activeCampaignsCount || 0}

Rules:
1. ONLY generate insights grounded in these real facts. Never invent fake names.
2. Categories must be one of: "Revenue Opportunity", "Sales Risk", "Campaign Opportunity", "Lead Opportunity", "Follow-Up Risk".
3. Return STRICT JSON array conforming to:
[
  {
    "category": "Revenue Opportunity",
    "priority": "Critical",
    "title": "Clear concise title",
    "description": "Evidence-backed description of the opportunity or risk",
    "recommended_action": "Tactical next step"
  }
]`;

    const response = await generateAiContent(ai, {
      prompt,
      responseMimeType: 'application/json',
      temperature: 0.2,
      cacheTtlMs: 600000,
    });

    const parsed = safeJsonParse(response?.text, null);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const sanitized = parsed.map((item: any, idx: number) => ({
        ...item,
        id: item.id || `ins-ai-${idx}-${Date.now()}`,
      }));
      return res.json({
        source: 'gemini',
        insights: sanitized,
      });
    }

    return res.json({
      source: 'local_engine',
      insights: generateDeterministicExecutiveInsights(summaryData),
    });
  } catch (error: any) {
    console.warn('Executive insights fallback:', error.message);
    return res.json({
      source: 'local_engine',
      insights: generateDeterministicExecutiveInsights(req.body?.summaryData || {}),
    });
  }
});

// =======================================================
// PHASE 2E: SOPHIA GEMINI AI CALLING AGENT ENDPOINTS
// =======================================================

// 1. Generate Personalized Sophia Call Strategy
app.post('/api/ai/call-strategy', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, temperature = 0.3 } = req.body;
    if (!lead) return res.status(400).json({ error: 'Lead required' });
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const ai = getGemini();
    if (!ai) {
      return res.json({
        success: true,
        source: 'deterministic_fallback',
        strategy: generateDeterministicCallStrategy(lead),
      });
    }

    const businessName = lead.business_name || 'Prospect Company';
    const niche = lead.niche || 'Contractor';
    const city = lead.city || 'Local Area';
    const state = lead.state || '';
    const gaps = (lead.marketing_gaps || []).join(', ') || 'No digital footprint issues flagged';
    const rating = lead.gmb_rating ? `${lead.gmb_rating} stars (${lead.gmb_review_count || 0} reviews)` : 'Unlisted or No GMB';

    const prompt = `You are the lead intelligence engine for Marketing Charm Agency (MCA).
Create a personalized outbound sales call strategy for our AI Sales Representative, Sophia, to call this business.

LEAD FACTUAL DATA (Grounded truth — DO NOT INVENT MISSING FACTS):
- Business: ${businessName}
- Contact: ${lead.contact_name || 'Owner / General Manager'}
- Industry/Niche: ${niche}
- Location: ${city}, ${state}
- Website: ${lead.website || 'No website available'}
- Google Business Profile: ${lead.gmb_status || 'Unknown'} (Rating: ${rating})
- Marketing Gaps Detected: ${gaps}
- Lead Score: ${lead.lead_score || 70}/100
- Recommended Service: ${lead.recommended_service || 'Local Search & Website Optimization'}
- Estimated Retainer: ${lead.estimated_retainer ? `$${Number(lead.estimated_retainer).toLocaleString()}/mo` : 'Not recorded'}
- Primary Opportunity Angle: ${lead.opportunity_angle || 'Local search visibility'}

CRITICAL RULES:
1. NEVER invent missing information. If PageSpeed or Ads data does not exist, DO NOT mention them.
2. Ground all talking points and objections in actual verified facts.
3. Sophia represents Marketing Charm Agency. She introduces herself naturally.
4. Output STRICT JSON conforming to this schema:
{
  "objective": "Concise 1-2 sentence call objective",
  "primary_opportunity": "Specific verified opportunity to highlight",
  "pain_points": ["Verified pain point 1", "Verified pain point 2", "Verified pain point 3"],
  "discovery_questions": ["Discovery question 1", "Discovery question 2", "Discovery question 3"],
  "value_angle": "How MCA helps specifically in their territory",
  "call_to_action": "Low friction next step (e.g., 10-minute digital audit or sending video breakdown)",
  "known_objections": [
    {"objection": "Already have an agency", "counter": "Natural, non-defensive counter"},
    {"objection": "Too busy right now", "counter": "Respectful pivot to async review"},
    {"objection": "Send me an email", "counter": "Agreement and verification of email/details"},
    {"objection": "Are you an AI?", "counter": "Honest confirmation: Yes, I am Sophia, an AI sales representative with Marketing Charm Agency..."}
  ],
  "target_goal": "Clear desired outcome of the call",
  "verified_context": {
    "business_name": "${businessName}",
    "contact_name": "${lead.contact_name || ''}",
    "industry": "${niche}",
    "location": "${city}, ${state}",
    "gmb_status": "${lead.gmb_status || 'Unknown'}",
    "rating": "${lead.gmb_rating || ''}",
    "reviews": "${lead.gmb_review_count || ''}",
    "recommended_service": "${lead.recommended_service || 'Local Search'}",
    "estimated_retainer": ${Number(lead.estimated_retainer) || 0},
    "known_gaps": ${JSON.stringify(lead.marketing_gaps || [])}
  }
}`;

    const response = await generateAiContent(ai, {
      prompt,
      responseMimeType: 'application/json',
      temperature: Number(temperature) || 0.3,
      cacheTtlMs: 900000,
    });

    const parsed = safeJsonParse(response?.text, null);
    if (parsed && parsed.objective) {
      return res.json({ success: true, source: 'gemini', strategy: parsed });
    }

    return res.json({
      success: true,
      source: 'deterministic_fallback',
      strategy: generateDeterministicCallStrategy(lead),
    });
  } catch (error: any) {
    console.warn('Call strategy fallback:', error.message);
    return res.json({
      success: true,
      source: 'deterministic_fallback',
      strategy: generateDeterministicCallStrategy(req.body?.lead || {}),
    });
  }
});

// 2. Real-Time Conversation Turn (Sophia Voice Agent Response)
app.post('/api/ai/call-conversation-turn', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, systemPrompt, turns = [], userUtterance = '', temperature = 0.5 } = req.body;
    if (lead && !(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }
    const ai = getGemini();

    if (!ai) {
      const fallback = generateDeterministicTurnReply(userUtterance, lead);
      return res.json({ success: true, source: 'deterministic_fallback', ...fallback });
    }

    const conversationHistoryStr = turns
      .map((t: any) => `${t.speaker}: ${t.message}`)
      .join('\n');

    const prompt = `SYSTEM INSTRUCTION:
${systemPrompt || 'You are Sophia, AI Sales Representative for Marketing Charm Agency.'}

CONVERSATION HISTORY SO FAR:
${conversationHistoryStr || '(Call just connected)'}

PROSPECT'S LATEST UTTERANCE:
"${userUtterance}"

TASK:
1. Generate Sophia's natural, concise telephony response (1-3 sentences maximum; spoken aloud).
2. Classify the prospect's intent: ("Interested" | "Neutral" | "Busy" | "Already Has Agency" | "Price Concern" | "Wants Follow-Up" | "Do Not Contact" | "Question" | "Unclear").
3. Provide a brief 1-sentence live event note describing what just occurred.

Return STRICT JSON:
{
  "reply": "Sophia spoken response",
  "intent": "Intent category",
  "event_note": "Brief action summary for real-time CRM live feed"
}`;

    const response = await generateAiContent(ai, {
      prompt,
      responseMimeType: 'application/json',
      temperature: Number(temperature) || 0.5,
      cacheTtlMs: 60000,
    });

    const parsed = safeJsonParse(response?.text, null);
    if (parsed && parsed.reply) {
      return res.json({
        success: true,
        source: 'gemini',
        reply: parsed.reply,
        intent: parsed.intent || 'Interested',
        event_note: parsed.event_note || 'Sophia responded to prospect',
      });
    }

    const fallback = generateDeterministicTurnReply(userUtterance, lead);
    return res.json({ success: true, source: 'deterministic_fallback', ...fallback });
  } catch (error: any) {
    console.warn('Conversation turn fallback:', error.message);
    const fallback = generateDeterministicTurnReply(req.body?.userUtterance || '', req.body?.lead);
    return res.json({ success: true, source: 'deterministic_fallback', ...fallback });
  }
});

// 3. Post-Call Analysis & CRM Intelligence
app.post('/api/ai/analyze-call', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, duration = 0, turns = [] } = req.body;
    if (lead && !(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }
    const ai = getGemini();

    if (!ai) {
      return res.json({
        success: true,
        source: 'deterministic_fallback',
        analysis: generateDeterministicCallAnalysis(lead, duration, turns),
      });
    }

    const transcriptStr = turns
      .map((t: any) => `[${t.speaker}]: ${t.message}`)
      .join('\n');

    const prompt = `You are the lead intelligence analyst for Marketing Charm Agency.
Analyze this completed call transcript conducted by our AI sales agent, Sophia.

LEAD CONTEXT:
Business: ${lead?.business_name || 'Prospect'}
Industry: ${lead?.niche || 'Contractor'}
Location: ${lead?.city || 'Local Area'}
Recommended Service: ${lead?.recommended_service || 'Local Search & Website'}
Call Duration: ${Math.round(duration)} seconds

FULL CALL TRANSCRIPT:
${transcriptStr || 'No utterances recorded.'}

TASK:
Analyze the call objectively. Do not fabricate interest if the prospect was hostile or uninterested.
If the prospect requested not to be called, respect it completely.
Produce strict JSON conforming to:
{
  "summary": "2-3 sentence objective overview of the conversation",
  "sentiment": "Positive" | "Neutral" | "Negative",
  "interest_level": "Hot" | "Warm" | "Cold",
  "primary_objection": "Primary objection if any, else null",
  "key_insights": ["Key discovery fact 1", "Key discovery fact 2", "Key discovery fact 3"],
  "promised_follow_up": "Any commitment made (e.g. Send audit by email) or null",
  "recommended_next_action": {
    "action": "Specific recommended step (e.g. Send 2-minute video audit via email)",
    "priority": "High" | "Medium" | "Low",
    "suggested_channel": "Email" | "Phone" | "SMS" | "Meeting",
    "suggested_timing": "e.g. Within 24 hours"
  },
  "crm_notes": "Call Summary (Generated by Sophia AI):\n[Detailed formatted paragraph for CRM records]",
  "pipeline_stage_recommendation": "Contacted" or null
}`;

    const response = await generateAiContent(ai, {
      prompt,
      responseMimeType: 'application/json',
      temperature: 0.2,
      cacheTtlMs: 900000,
    });

    const parsed = safeJsonParse(response?.text, null);
    if (parsed && parsed.summary) {
      return res.json({ success: true, source: 'gemini', analysis: parsed });
    }

    return res.json({
      success: true,
      source: 'deterministic_fallback',
      analysis: generateDeterministicCallAnalysis(lead, duration, turns),
    });
  } catch (error: any) {
    console.warn('Call analysis fallback:', error.message);
    return res.json({
      success: true,
      source: 'deterministic_fallback',
      analysis: generateDeterministicCallAnalysis(req.body?.lead, req.body?.duration, req.body?.turns),
    });
  }
});

// =======================================================
// PHASE 2F: TRANSCRIPT INTELLIGENCE & AUTO-NOTES ENDPOINT
// =======================================================
app.post('/api/ai/process-transcript', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    if (req.body?.lead && !(await checkLeadAccessIfPersisted(req.dbUser!, req.body.lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }
    const {
      transcript,
      transcript_turns = [],
      lead = {},
      callRecord = {},
      duration = 0,
      model = 'gemini-3.8-flash',
    } = req.body;

    let transcriptStr = '';
    if (transcript_turns && Array.isArray(transcript_turns) && transcript_turns.length > 0) {
      transcriptStr = transcript_turns
        .map((t: any) => `[${t.speaker || 'Speaker'}]: ${t.message || t.text}`)
        .join('\n');
    } else if (typeof transcript === 'string' && transcript.trim()) {
      transcriptStr = transcript.trim();
    } else if (callRecord && callRecord.transcript) {
      transcriptStr = callRecord.transcript.trim();
    }

    if (!transcriptStr) {
      return res.status(400).json({ error: 'Call transcript or dialogue turns are required for analysis.' });
    }

    const ai = getGemini();
    if (!ai) {
      const fallback = generateDeterministicCallIntelligence(transcriptStr, lead, callRecord);
      return res.json({
        success: true,
        source: 'deterministic_fallback',
        intelligence: fallback,
      });
    }

    const businessName = lead.business_name || callRecord.business_name || 'Prospect Business';
    const contactName = lead.contact_name || callRecord.contact_name || 'Contact';
    const niche = lead.niche || 'Contractor / Trade Service';
    const city = lead.city || 'Oregon Area';
    const currentScore = lead.lead_score || callRecord.lead_score || 75;

    const prompt = `You are the Senior Call Intelligence and CRM Analyst for Marketing Charm Agency (MCA).
Your role is to analyze call transcripts and produce grounded, rigorous post-call sales intelligence, CRM notes, objection tracking, and follow-up commitments.

CRM CONTEXT (FACTUAL BASELINE):
- Prospect Business: ${businessName}
- Contact Name: ${contactName}
- Industry / Niche: ${niche}
- Location: ${city}
- Original Opportunity Score: ${currentScore}/100
- Recommended Service: ${lead.recommended_service || 'Local Map Pack & SEO Optimization'}
- Call Duration: ${Math.round(duration || callRecord.duration || 120)} seconds
- Call Channel: ${callRecord.call_type || 'Voice Outreach'}

RAW CALL TRANSCRIPT TO ANALYZE:
"""
${transcriptStr}
"""

ANALYSIS RULES & DIRECTIVES:
1. STRICT GROUNDING: Extract ONLY facts, objections, commitments, and requests actually stated in the transcript. Do NOT invent budget numbers, competitor names, or promises that were not uttered.
2. ACCURATE SENTIMENT & INTEREST:
   - Sentiment: "Positive" | "Neutral" | "Negative" | "Mixed"
   - Interest Level: "Hot" (eager, requested audit/quote/meeting) | "Warm" (interested, open to email/review) | "Neutral" (listened, neither warm nor cold) | "Cold" (unresponsive, brush-off) | "Not Interested" (explicit rejection) | "Do Not Contact" (demanded removal)
3. OBJECTIONS EXTRACTION:
   - Identify every distinct objection or hesitation raised by the prospect.
   - For each objection:
     * category: "Price" | "Timing" | "Already Has Provider" | "No Budget" | "Not Interested" | "Too Busy" | "Trust" | "Bad Previous Experience" | "No Need" | "Decision Maker Unavailable" | "Other"
     * prospect_statement: The verbatim or near-verbatim quote from the transcript.
     * gemini_summary: Concise explanation of the underlying concern.
     * suggested_response_strategy: The recommended counter-strategy for Sophia or human rep.
4. DECISION MAKER: Extract the name, role, availability, and decision authority if mentioned.
5. COMMITMENTS: Detail any specific commitments made by Marketing Charm Agency (e.g., sending an audit, calling back Thursday at 10 AM, emailing a case study) or requested by the prospect.
6. DYNAMIC ENGAGEMENT SCORE: Score 0-100 reflecting the prospect's actual engagement during THIS conversation (questions asked, time spent, commitments made, positive receptivity). Do not replace the Lead Opportunity Score.
7. LEAD TEMPERATURE: "Hot" | "Warm" | "Cold" | "Dormant" | "Do Not Contact".
8. NEXT BEST ACTION: Specific, high-impact recommended step with channel ("Call" | "AI Call" | "Email" | "SMS" | "Meeting" | "Audit" | "Proposal"), priority ("Critical" | "High" | "Medium" | "Low"), and timing ("Today", "Tomorrow", "Within 48 hours", etc.).
9. STANDARDIZED CRM NOTES: Generate a structured text block adhering strictly to this layout:
CALL SUMMARY
[Objective overview of the conversation]

PROSPECT INTEREST
[Interest Level: Hot / Warm / Neutral / Cold / Not Interested / Do Not Contact]

PAIN POINTS DISCOVERED
* [Point 1]
* [Point 2]

OBJECTIONS
* [Objection category: quote and summary]

FOLLOW-UP COMMITMENT
[What Marketing Charm Agency promised to do or prospect requested]

NEXT ACTION
[Specific next step recommendation]

(Generated by Sophia AI)

RETURN STRICT JSON CONFORMING TO THIS EXACT STRUCTURE:
{
  "summary": "2-3 sentence executive summary of the conversation",
  "sentiment": "Positive",
  "interest_level": "Warm",
  "engagement_score": 78,
  "lead_temperature": "Warm",
  "confidence_score": 92,
  "intents": ["Request Information", "Request Audit"],
  "pain_points": ["Verified pain point 1", "Verified pain point 2"],
  "objections": [
    {
      "id": "obj_1",
      "category": "Timing",
      "prospect_statement": "We are heading into our peak season right now",
      "gemini_summary": "Prospect is busy with current seasonal jobs but acknowledged future pipeline need",
      "suggested_response_strategy": "Offer asynchronous 2-minute video audit with no live meeting required"
    }
  ],
  "business_needs": ["Need more local quotes", "Website mobile speed improvement"],
  "current_marketing_situation": "Summary of current marketing tools/methods mentioned or 'None specified'",
  "existing_providers": "Name or type of current provider if mentioned, else null",
  "budget_signals": "Budget hints if mentioned, else null",
  "timeline_signals": "Timing hints if mentioned, else null",
  "decision_maker_info": {
    "name": "${contactName}",
    "role": "Owner / Manager",
    "availability": "Afternoons or as stated",
    "decision_authority": "Primary decision maker"
  },
  "follow_up_commitments": {
    "promise_by_agency": "Send 2-minute video breakdown of local Google map pack rankings",
    "prospect_request": "Email details to review before committing to a call",
    "follow_up_type": "Send Audit",
    "recommended_date": "Today",
    "timing_type": "Relative",
    "recommended_channel": "Email",
    "priority": "High",
    "reason": "Prospect requested email materials during call"
  },
  "key_insights": [
    "Insight 1 from conversation",
    "Insight 2 from conversation"
  ],
  "next_best_action": {
    "action": "Send Personalized Audit",
    "reason": "Prospect expressed interest and requested information via email",
    "priority": "High",
    "suggested_channel": "Email",
    "suggested_timing": "Today"
  },
  "crm_notes": "CALL SUMMARY\n...\n\nPROSPECT INTEREST\n...\n\nPAIN POINTS DISCOVERED\n* ...\n\nOBJECTIONS\n* ...\n\nFOLLOW-UP COMMITMENT\n...\n\nNEXT ACTION\n...\n\n(Generated by Sophia AI)"
}`;

    const response = await generateAiContent(ai, {
      prompt,
      responseMimeType: 'application/json',
      temperature: 0.2,
      cacheTtlMs: 900000,
    });

    const parsed = safeJsonParse(response?.text, null);
    if (parsed && parsed.summary) {
      const intelligence = {
        intelligence_id: `intel_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        call_id: callRecord.call_id || `call_${Date.now()}`,
        lead_id: lead.lead_id || callRecord.lead_id,
        business_name: businessName,
        contact_name: contactName,
        phone_number: callRecord.phone_number || lead.phone,
        generated_at: new Date().toISOString(),
        ai_provider: 'Google Gemini',
        ai_model: model,
        raw_transcript: transcriptStr,
        transcript_status: 'Available',
        ...parsed,
      };

      return res.json({
        success: true,
        source: 'gemini',
        intelligence,
      });
    }

    const fallback = generateDeterministicCallIntelligence(transcriptStr, lead, callRecord);
    return res.json({
      success: true,
      source: 'deterministic_fallback',
      intelligence: fallback,
    });
  } catch (error: any) {
    console.error('Process transcript error:', error.message);
    const { transcript, transcript_turns = [], lead = {}, callRecord = {} } = req.body;
    let transcriptStr = typeof transcript === 'string' ? transcript : '';
    if (!transcriptStr && Array.isArray(transcript_turns)) {
      transcriptStr = transcript_turns.map((t: any) => `[${t.speaker}]: ${t.message}`).join('\n');
    }
    const fallback = generateDeterministicCallIntelligence(transcriptStr, lead, callRecord);
    return res.json({
      success: true,
      source: 'deterministic_fallback',
      intelligence: fallback,
    });
  }
});

// Deterministic Call Intelligence Engine (Graceful fallback)


async function analyzeSingleLeadWithGemini(ai: GoogleGenAI, lead: any): Promise<any> {
  const orig = lead.original_data || {};
  const tagsStr = Array.isArray(lead.tags) ? lead.tags.join(', ') : '';
  const gapsStr = (lead.gaps || []).join(', ') || 'No Website, No GMB, No Ads';

  const prompt = `You are Sophia, the senior AI Lead Intelligence and Sales Representative for Marketing Charm Agency (MCA Lead Agency Suite).
Your mission is to analyze available factual data for this contractor business and generate rigorous, actionable sales intelligence and outreach strategy.

IMPORTANT CONTRACTOR & JURISDICTION CONTEXT:
This lead is from the Oregon Construction Contractors Board (CCB) registry cross-referenced with Google Maps and digital presence checks:
- Business: ${lead.business_name || orig.businessName || 'Contractor'}
- CCB License #: ${orig.licenseNumber || lead.lead_id || 'Not specified'}
- License Type / Endorsement: ${orig.licenseType || ''} - ${orig.endorsementText || lead.niche || 'Contractor'}
- CCB Registration Date: ${orig.origRegisDate || lead.created_at || 'Recent'}
- CCB Status: ${orig.status || lead.gmb_status || 'Unknown'}
- Location: ${lead.city || orig.city || 'Portland'}, ${orig.county ? orig.county + ' County, ' : ''}OR ${lead.postal_code || orig.zip || ''}
- Phone: ${lead.phone || orig.phone || 'Not provided'}
- Website: ${lead.website || orig.gmbWebsite || 'Not provided'} (${lead.website_status || 'Unknown'})
- Google Maps Presence: ${lead.google_maps_url || orig.gmbMapsUrl || 'Not on Google Maps'}
- GMB Status: ${lead.gmb_status || 'Unknown'} (Rating: ${lead.gmb_rating ?? 'N/A'}, Reviews: ${lead.gmb_review_count ?? '0'})
- Google Ads: ${lead.google_ads_status || 'No Ads'}
- Meta Pixel: ${lead.meta_pixel_status || 'No Pixel'}
- SEO Status: ${lead.seo_status || 'Needs audit'}
- CRM Score: ${lead.lead_score || 88}/100
- Tags / CCB Meta: ${tagsStr}
- Identified Gaps: ${gapsStr}

STRATEGIC DIRECTIVES:
1. If CCB Status is "New Registration - No GMB": Contractor recently registered with Oregon CCB and lacks a Google Business Profile. Position the "New Licensee Fast-Start Package" (Google Business Profile claim/verification, initial citation build, high-converting starter website) so they gain Map Pack visibility before competitors take their area.
2. If CCB Status is "GMB Found - No Website": Contractor is visible on Google Maps but lacks a website. Highlight the "Google Maps Traffic Conversion Funnel" (custom mobile website, click-to-call, instant estimate form) to capture high-intent searchers.
3. If CCB Status is "GMB Found - Website Available" with 0 or few reviews: Focus on "Reputation & 5-Star Review Booster" and Local Search Ads to climb into the Top 3 Map Pack rankings.
4. Ground all insights strictly in provided facts. Never invent visitor counts or unverified claims.

Return a JSON object strictly conforming to this schema:
{
  "summary": "Concise 2-sentence executive summary of business digital presence and opportunities",
  "primary_pain_point": "Single biggest observable marketing bottleneck",
  "pain_points": ["Specific bottleneck 1", "Specific bottleneck 2"],
  "gaps": ["No Website", "No GMB", "Thin Reviews", "No Ads", "No Pixel"],
  "opportunity_angle": "Clear pitch title (e.g. New Licensee Launch Package • Roofing • Redmond, OR)",
  "recommended_service": "Primary agency service offering",
  "secondary_services": ["Secondary service 1", "Secondary service 2"],
  "estimated_retainer": 2000,
  "estimated_revenue_lift": "$4,500–$10,500/month",
  "priority": "Hot",
  "confidence_score": 95,
  "rationale": "Evidence-based explanation citing provided CCB license, reviews, and website data",
  "suggested_pitch": "Personalized outreach opening from Sophia at Marketing Charm Agency tailored to their CCB/GMB status"
}`;

  const response = await generateAiContent(ai, {
    prompt,
    responseMimeType: 'application/json',
    temperature: 0.2,
    cacheTtlMs: 1800000,
  });

  const parsed = safeJsonParse(response?.text, null);
  if (parsed && (parsed.confidence_score !== undefined || parsed.summary || parsed.primary_pain_point || parsed.lead_score !== undefined || parsed.score !== undefined)) {
    return parsed;
  }
  return generateDeterministicAnalysis(lead);
}

// Server-side Sophia Assistant Chat Endpoint
app.post('/api/ai/chat-sophia', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { message, leadsSummary, activeLead } = req.body;
    if (activeLead && !(await checkLeadAccessIfPersisted(req.dbUser!, activeLead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }
    const ai = getGemini();

    const systemInstruction = `You are Sophia, the AI Lead Intelligence & Sales Assistant for Marketing Charm Agency (MCA Lead Agency Suite).
Your agency is prospecting Oregon Construction Contractors Board (CCB) licensed contractors across Oregon (Portland, Redmond, Sisters, Culver, Albany, Eugene, Bend, etc.).
Your pipeline includes:
- New CCB registrations with No Google Business Profile (prime for GBP Setup + Starter Web Funnel)
- Contractors with GMB Found but No Website (prime for Conversion Website + Click-to-call)
- Contractors with GMB + Website but low reviews or no ads (prime for Reputation Booster + Search Ads)

When answering questions:
- Always speak professionally, concisely, and with strategic marketing poise.
- Quote actual business names, cities, review counts, scores, and retainers from the CRM context provided.
- Do not invent facts or numbers.
- Sign off or identify yourself as Sophia, Marketing Charm Agency.`;

    if (!ai) {
      // Deterministic fallback response when offline
      return res.json({
        reply: generateSophiaFallbackReply(message, leadsSummary, activeLead),
      });
    }

    const totalLeads = Number(leadsSummary?.total_leads ?? leadsSummary?.total ?? 0) || 0;
    const hotCount = Number(leadsSummary?.hot_targets ?? leadsSummary?.hot ?? 0) || 0;
    const mrr = Number(leadsSummary?.potential_mrr ?? leadsSummary?.pipelineMRR ?? 0) || 0;
    const sampleLeads = leadsSummary?.top_leads || leadsSummary?.sampleLeads || [];

    const contextBlock = `CRM Context:
Total Leads: ${totalLeads}
Hot Targets: ${hotCount}
Potential Pipeline MRR: $${mrr.toLocaleString()}/month
Top Ranked Leads: ${JSON.stringify(sampleLeads)}
Currently Inspected Lead: ${activeLead ? JSON.stringify(activeLead) : 'None selected'}`;

    const response = await generateAiContent(ai, {
      prompt: `${contextBlock}\n\nUser Question: ${message}`,
      systemInstruction,
      temperature: 0.7,
      cacheTtlMs: 60000,
    });

    if (response?.text) {
      return res.json({
        reply: response.text,
      });
    }

    return res.json({
      reply: generateSophiaFallbackReply(req.body.message, req.body.leadsSummary, req.body.activeLead),
    });
  } catch (error: any) {
    console.warn('Sophia chat fallback:', error.message);
    return res.json({
      reply: generateSophiaFallbackReply(req.body.message, req.body.leadsSummary, req.body.activeLead),
    });
  }
});


// ==========================================
// PHASE 2B: SOPHIA EMAIL GENERATION ENGINE
// ==========================================

async function generateEmailWithGemini(
  ai: GoogleGenAI,
  lead: any,
  emailType: string = 'Initial Outreach',
  tone: string = 'More Professional',
  personalizationLevel: string = 'High',
  agencyConfig?: any
): Promise<any> {
  const orig = lead.original_data || {};
  const gaps = lead.gaps || [];
  const senderAgency = agencyConfig?.agency_name || 'Marketing Charm Agency';
  const senderName = 'Sophia';
  const senderPhone = agencyConfig?.contact_phone || '';
  const senderWebsite = agencyConfig?.website || '';

  const notesSummary = Array.isArray(lead.notes) && lead.notes.length > 0
    ? lead.notes.slice(0, 3).map((n: any) => `${n.author || 'Rep'}: ${n.content}`).join('; ')
    : 'No previous CRM notes recorded.';

  // ── LOOM VIDEO EMAIL — distinct prompt ───────────────────────────────────
  if (emailType === 'Loom Video Offer' || emailType === 'loom_video') {
    const loomEmailPrompt = `You are Sophia, Senior AI Sales Rep for ${senderAgency}.
Write a personalised email to ${lead.contact_name || 'the team'} at ${lead.business_name} offering to share a FREE Loom video audit.

VERIFIED DATA ABOUT THIS BUSINESS:
- Business: ${lead.business_name}
- Niche: ${lead.niche || 'local contractor'}
- Location: ${lead.city}, ${lead.state || 'OR'}
- GMB: ${lead.gmb_status || 'Unknown'} | Reviews: ${lead.gmb_review_count ?? 0} | Rating: ${lead.gmb_rating ?? 'N/A'}
- Website: ${lead.website || 'None'} (${lead.website_status || 'Unknown'})
- Specific gaps found: ${gaps.join(', ') || 'local search visibility'}

EMAIL PURPOSE:
We identified specific gaps for this business and recorded a personalised 2-minute Loom video showing:
1. What we found (specific to their business — not generic)
2. What it's costing them in lost leads
3. What we'd do to fix it (specific quick wins)

REQUIREMENTS:
- Subject: 3 options — specific, curiosity-driven, under 50 chars, NOT spammy
- Body: 120-160 words max
- Open with the specific gap we found — no generic opener
- Offer the Loom video as a free, no-obligation resource
- Single CTA: "Reply yes and I'll send it over" OR similar low-friction ask
- Sign as Sophia, ${senderAgency}
- NO placeholders, NO fake numbers, NO invented data

Return JSON:
{
  "subject": "Best subject line",
  "subject_options": ["Option 1", "Option 2", "Option 3"],
  "body": "Complete email body",
  "email_type": "Loom Video Offer",
  "key_opportunity": "The specific gap referenced",
  "suggested_cta": "The closing CTA line"
}`;

    const loomResponse = await generateAiContent(ai, { prompt: loomEmailPrompt, responseMimeType: 'application/json', temperature: 0.35, cacheTtlMs: 300000 });
    const parsed = safeJsonParse(loomResponse?.text, null);
    if (parsed && parsed.body) return parsed;
  }

  const prompt = `You are Sophia, the senior AI Sales Representative for ${senderAgency}.
You must write a personalized, concise, highly professional B2B cold outreach email to this business prospect.

ACTUAL VERIFIED PROSPECT DATA:
- Business Name: ${lead.business_name || orig.businessName || 'Business'}
- Contact Name: ${lead.contact_name || orig.contactName || ''}
- Trade / Niche: ${lead.niche || orig.endorsementText || 'Contractor'}
- Location: ${lead.city || 'Portland'}, ${orig.county ? orig.county + ' County, ' : ''}OR
- Website Status: ${lead.website_status || 'Unknown'} (URL: ${lead.website || 'None'})
- Google Business Profile (GMB): ${lead.gmb_status || 'Unknown'}
- Google Reviews: Rating ${lead.gmb_rating ?? 'N/A'}, Count: ${lead.gmb_review_count ?? '0'}
- Google Ads Status: ${lead.google_ads_status || 'No Ads'}
- Meta Pixel: ${lead.meta_pixel_status || 'No Pixel'}
- SEO Status: ${lead.seo_status || 'Needs audit'}
- Identified Gaps: ${gaps.join(', ') || 'Online visibility'}
- Recommended MCA Service: ${lead.recommended_service || 'Local Search & Conversion Funnel'}
- Estimated Value Lift: ${lead.estimated_revenue_lift || '$4,000–$8,000/mo'}
- Pipeline Stage: ${lead.pipeline_stage || 'New Lead'}
- CRM Notes: ${notesSummary}

EMAIL PARAMETERS:
- Email Type: ${emailType} (Options: Loom Video Offer, Initial Outreach, Follow-Up, Audit Follow-Up, Proposal Follow-Up, Re-Engagement)
- Requested Style / Tone: ${tone} (Options: More Direct, More Friendly, More Professional, Shorter, More Personalized, Different Angle)
- Personalization Level: ${personalizationLevel} (Low: Business & location only; Medium: Business + one verified opportunity; High: Business + verified audit/GMB/marketing findings)

CRITICAL SAFETY & QUALITY DIRECTIVES:
1. NEVER invent problems, PageSpeed numbers, revenue numbers, review counts, or unverified claims. If data is missing, omit it cleanly.
2. NEVER leave placeholders such as [Your Name], [Your Agency], [Your Phone], [Your Website], [Client Name], or [Date].
3. Sender must always be:
${senderName}
${senderAgency}${senderPhone ? '\n' + senderPhone : ''}${senderWebsite ? '\n' + senderWebsite : ''}
4. Preferred length: 100 to 180 words.
5. Structure:
   - Personalized greeting to contact name (or "Team" if name unavailable)
   - Mention the business and location
   - Mention one verified observation or opportunity from their actual record
   - Explain why that opportunity matters for high-intent local customer capture
   - Connect it to the relevant ${senderAgency} capability
   - Simple, low-pressure call to action (e.g., brief 3-minute review or checking if open to taking a look)
6. Generate exactly 3 non-spammy subject line options.

Return a JSON object conforming strictly to this format:
{
  "subject": "Selected best subject line",
  "subject_options": ["Subject option 1", "Subject option 2", "Subject option 3"],
  "body": "Complete cold email text without any placeholders, ending with Sophia's sign-off",
  "email_type": "${emailType}",
  "personalization_level": "${personalizationLevel}",
  "key_opportunity": "Primary verified finding cited",
  "suggested_cta": "Clear low-pressure CTA sentence"
}`;

  const response = await generateAiContent(ai, {
    prompt,
    responseMimeType: 'application/json',
    temperature: 0.3,
    cacheTtlMs: 900000,
  });

  const parsed = safeJsonParse(response?.text, null);
  if (parsed && parsed.body) {
    return parsed;
  }
  return generateDeterministicEmail(lead, emailType, tone, personalizationLevel, agencyConfig);
}


// ==========================================
// PHASE 2C: SOPHIA SMS GENERATION & ANALYSIS
// ==========================================


async function generateSMSWithGemini(
  ai: GoogleGenAI,
  lead: any,
  smsType: string = 'Initial Outreach',
  personalizationLevel: string = 'High',
  agencyConfig?: any,
  conversationHistory?: Array<{ direction?: string; content?: string; status?: string }>
): Promise<any> {
  const orig = lead.original_data || {};
  const gaps = lead.gaps || [];
  const senderAgency = agencyConfig?.agency_name || 'Marketing Charm Agency';
  const businessName = lead.business_name || orig.businessName || 'your team';
  const contactName = lead.contact_name ? lead.contact_name.split(' ')[0] : '';
  const city = lead.city || orig.city || 'Oregon';
  const niche = lead.niche || orig.endorsementText || 'Contractor';
  const service = lead.recommended_service || 'local search visibility';

  const notesSummary = Array.isArray(lead.notes) && lead.notes.length > 0
    ? lead.notes.slice(0, 2).map((n: any) => n.content).join('; ')
    : 'None';

  const validHistory = Array.isArray(conversationHistory)
    ? conversationHistory
        .filter((m) => {
          if (!m || typeof m.content !== 'string' || !m.content.trim()) return false;
          const isOutbound = String(m.direction || '').toUpperCase() === 'OUTBOUND';
          if (isOutbound && String(m.status || '').toUpperCase() === 'FAILED') return false;
          return true;
        })
        .slice(-80)
    : [];

  const threadSummary =
    validHistory.length > 0
      ? validHistory
          .map((m, idx) => {
            const speaker =
              String(m.direction || '').toUpperCase() === 'OUTBOUND' ? 'Sophia (us)' : businessName;
            return `[${idx + 1}] ${speaker}: ${String(m.content || '').trim().slice(0, 1200)}`;
          })
          .join('\n')
      : '';

  // ── LOOM VIDEO SMS — updated conversational prompt ─────────────────────────
  if (smsType === 'Loom Video Offer' || smsType === 'loom_video') {
    const loomPrompt = `You are Sophia, AI Sales Rep for ${senderAgency}.
Write ONE short SMS to ${contactName || 'the owner'} at ${businessName} (${niche}, ${city}).

CONTEXT: We identified an opportunity regarding ${businessName}'s online presence: ${gaps[0] || 'local search visibility'}.
We have created a short 30-second Loom video showing exactly what we found.${threadSummary ? `\n\nPRIOR CHAT HISTORY (read all messages above so you do not repeat yourself):\n${threadSummary}` : ''}

THE SMS MUST:
1. Use this conversational structure:
   "Hi [Name] — Sophia from Marketing Charm Agency here. I noticed an opportunity with [Business Name]'s online presence in [City] that could be worth a quick look. We have created a short 30 second Loom Video for your quick look if you allow i can share ?"
2. Be under 160 characters total.
3. Sound human, not salesy.
4. Sign off as Sophia, ${senderAgency}.

Return JSON: { "content": "SMS text here", "sms_type": "Loom Video Offer" }`;

    const response = await generateAiContent(ai, {
      prompt: loomPrompt,
      responseMimeType: 'application/json',
      temperature: 0.4,
      cacheTtlMs: threadSummary ? 0 : 300000,
    });
    const parsed = safeJsonParse(response?.text, {});
    const content = parsed.content || `Hi ${contactName || 'there'} — Sophia from ${senderAgency} here. I noticed an opportunity with ${businessName}'s online presence in ${city} that could be worth a quick look. We created a short 30 second Loom Video for you, if you allow I can share? — Sophia`;
    const { characterCount, segmentsCount } = calculateSmsSegments(content);
    return { content, sms_type: 'Loom Video Offer', character_count: characterCount, segments_count: segmentsCount };
  }

  const prompt = `You are Sophia, the AI Sales Representative for ${senderAgency}.
You must write ONE concise, conversational, highly professional B2B SMS to this contractor/business.

ACTUAL VERIFIED PROSPECT DATA:
- Business: ${businessName}
- Contact: ${contactName || 'Team'}
- Trade / Niche: ${niche}
- City: ${city}, OR
- GMB Status: ${lead.gmb_status || 'Unknown'} (Reviews: ${lead.gmb_review_count ?? '0'}, Rating: ${lead.gmb_rating ?? 'N/A'})
- Website: ${lead.website || 'None'} (${lead.website_status || 'Unknown'})
- Gaps: ${gaps.join(', ') || 'Online search visibility'}
- Recommended Service: ${service}
- Pipeline Stage: ${lead.pipeline_stage || 'New Lead'}
- CRM Notes / Prior Context: ${notesSummary}
${threadSummary ? `
FULL CHRONOLOGICAL CHAT HISTORY (oldest to newest — read EVERY message above before deciding this SMS):
${threadSummary}
` : ''}
SMS PARAMETERS:
- Message Type: ${smsType} (Initial Outreach, Follow-Up, Audit Follow-Up, Information Follow-Up, Proposal Follow-Up, Re-Engagement)
- Personalization Level: ${personalizationLevel} (Low, Medium, High)

STRICT SMS CONSTRAINTS:
1. PREFERRED LENGTH: Under 280 characters (strictly max 320 characters). Write ONLY ONE SMS message.
2. TONE: Short, natural, professional, conversational, easy to read on mobile.
3. NEVER use spammy words, fake urgency ("Act now!", "Urgent"), guaranteed numbers ("$10k guaranteed"), ALL CAPS, excessive punctuation, or generic placeholders like [Name].
4. NEVER invent technical bugs or fake metrics if not in verified data.
5. ${threadSummary ? 'READ ALL ABOVE CHAT CAREFULLY: Do NOT re-introduce yourself if you already introduced yourself above, do NOT re-ask questions the prospect already answered, and directly build on their latest messages and the full thread context.' : `Identify yourself naturally as Sophia from ${senderAgency}.`}
6. Low-friction conversational question or next step at the end aligned with what has already been discussed.

Return a JSON object conforming strictly to this format:
{
  "content": "Full SMS text",
  "sms_type": "${smsType}",
  "personalization_level": "${personalizationLevel}"
}`;

  const response = await generateAiContent(ai, {
    prompt,
    responseMimeType: 'application/json',
    temperature: 0.3,
    cacheTtlMs: threadSummary ? 0 : 900000,
  });

  const parsed = safeJsonParse(response?.text, {});
  const content = parsed.content || generateDeterministicSMS(lead, smsType, personalizationLevel, agencyConfig).content;
  const { characterCount, segmentsCount } = calculateSmsSegments(content);

  return {
    content,
    sms_type: smsType,
    personalization_level: personalizationLevel,
    character_count: characterCount,
    segments_count: segmentsCount,
  };
}


async function analyzeSMSReplyWithGemini(
  ai: GoogleGenAI,
  replyText: string,
  lead: any,
  conversationHistory?: any[]
): Promise<any> {
  const businessName = lead?.business_name || 'the prospect';
  const historyStr = Array.isArray(conversationHistory) && conversationHistory.length > 0
    ? conversationHistory.slice(-4).map((m: any) => `${m.direction === 'OUTBOUND' ? 'Sophia' : 'Prospect'}: ${m.content}`).join('\n')
    : 'No prior messages in session.';

  const prompt = `You are Sophia, the senior AI Sales Representative for Marketing Charm Agency.
Analyze this inbound SMS message from prospect "${businessName}".

INBOUND SMS TEXT:
"${replyText}"

RECENT CONVERSATION CONTEXT:
${historyStr}

Classify the prospect's reply into one of these strict intents:
- "Interested"
- "Not Interested"
- "Question"
- "Pricing"
- "Information Request"
- "Follow-Up Request"
- "Meeting Request"
- "Opt-Out"
- "Unclear"

Generate:
1. summary: A concise 1-sentence summary of what the prospect expressed.
2. suggested_response: Sophia's suggested polite, professional, conversational SMS response (under 200 characters, no spam, no pushiness, signed naturally if appropriate).
3. recommended_next_action: Strategic next step for the agency CRM user (e.g. "Send 2-minute video audit link", "Schedule 10-minute phone call", "Mark opted out and suppress SMS").

Return a JSON object conforming strictly to this format:
{
  "intent": "Interested",
  "summary": "Prospect is open to reviewing the digital visibility breakdown.",
  "suggested_response": "Great to hear! I just put together a short overview for your team. Would this phone number or an email be best to send it to?",
  "recommended_next_action": "Send audit overview and schedule follow-up."
}`;

  const response = await generateAiContent(ai, {
    prompt,
    responseMimeType: 'application/json',
    temperature: 0.2,
    cacheTtlMs: 900000,
  });

  const parsed = safeJsonParse(response?.text, null);
  if (parsed && parsed.intent) {
    return parsed;
  }
  return analyzeDeterministicSMSReply(replyText, lead);
}


// ========================================================
// PHASE 2D: SECURE TELEPHONY & PROFESSIONAL DIALER API
// ========================================================

function assertCallSessionAccess(dbUser: ActiveDbUser, session: any): { ok: boolean; status: number; error?: string } {
  if (!session) {
    return { ok: false, status: 404, error: 'Call session not found' };
  }
  if (Number(session.organizationId ?? 1) !== Number(dbUser.organizationId ?? 1)) {
    return { ok: false, status: 403, error: 'Forbidden: Call session belongs to another organization' };
  }
  if (isRestrictedSalesRole(dbUser.role) && session.createdByUid && session.createdByUid !== dbUser.uid) {
    return { ok: false, status: 403, error: 'Forbidden: You do not have access to this call session' };
  }
  return { ok: true, status: 200 };
}

// Start outbound call session through Secure Telephony Service
app.post('/api/telephony/calls/start', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const dbUser = req.dbUser!;
    const {
      leadId,
      serialNo,
      businessName,
      contactName,
      phoneNumber,
      callType,
      leadScore,
      opportunity,
      estimatedRetainer,
      location,
      pipelineStage,
      research,
    } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ error: 'Phone number is required' });
    }

    const leadRef = serialNo || leadId;
    if (leadRef && !(await checkLeadAccessIfPersisted(dbUser, leadRef))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const session = await telephonyManager.startCall({
      leadId,
      serialNo,
      businessName,
      contactName,
      phoneNumber,
      callType,
      leadScore,
      opportunity,
      estimatedRetainer,
      location,
      pipelineStage,
      research,
      organizationId: dbUser.organizationId,
      createdByUid: dbUser.uid,
    });

    res.json({ success: true, session });
  } catch (err: any) {
    console.error('Telephony start call error:', err);
    res.status(500).json({ error: 'Unable to connect the call. Please check the number and try again.' });
  }
});

// Secure endpoint to fetch temporary short-lived WebRTC login token (never returns SIP passwords or secrets)
app.get('/api/telephony/webrtc/token', requireActiveUser, async (req: AuthRequest, res) => {
  const dbUser = req.dbUser!;
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Expires': '0',
    'Vercel-CDN-Cache-Control': 'no-store',
    'Surrogate-Control': 'no-store',
  });
  try {
    const resolved = await resolveTelnyxWebRtcCredentials({
      apiKey: process.env.TELNYX_API_KEY,
      preferredConnectionId: getAuthoritativeConnectionId(),
      preferredSipUsername: getAuthoritativeSipUsername(),
      callerNumber: getAuthoritativeFromNumber(),
      explicitLoginToken: getAuthoritativeWebRtcToken(),
      userUid: dbUser.uid,
    });

    if (!resolved.ok || !resolved.loginToken) {
      console.error(`[TOKEN] WebRTC credential generation unavailable for userId=${dbUser.id} uid=${dbUser.uid}`);
      return res.status(503).json({
        error: 'WebRTC credentials unavailable',
      });
    }

    console.log(
      `[TOKEN] Serving temporary WebRTC token userId=${dbUser.id} uid=${dbUser.uid} org=${dbUser.organizationId} conn=${resolved.connectionId} method=${resolved.authMethod}`
    );

    res.json({
      auth_method: resolved.authMethod,
      login_token: resolved.loginToken,
      sip_username: resolved.sipUsername,
      caller_number: resolved.callerNumber,
      connection_id: resolved.connectionId,
      token_available: true,
      auto_resolved: resolved.autoResolved,
    });
  } catch (error: any) {
    console.error(`[TOKEN] Unexpected error for userId=${dbUser.id}:`, error?.message || error);
    res.status(500).json({
      error: 'Failed to fetch WebRTC credentials',
    });
  }
});

// Dedicated Telnyx Integration Health & Diagnostic Endpoint
app.get('/api/telnyx/health', requireActiveUser, (req, res) => {
  try {
    const fromNumber = getAuthoritativeFromNumber();
    const connectionId = getAuthoritativeConnectionId();
    const sipUsername = getAuthoritativeSipUsername();
    const messagingProfileId = getAuthoritativeMessagingProfileId();
    const voiceApiAppId = getAuthoritativeVoiceApiAppId();
    const hasApiKey = Boolean(process.env.TELNYX_API_KEY);
    const hasWebRtcToken = Boolean(process.env.TELNYX_WEBRTC_TOKEN);

    const isFullyConfigured = hasApiKey || hasWebRtcToken;

    res.json({
      status: isFullyConfigured ? 'healthy' : 'partially_configured',
      account: {
        numberLabel: process.env.TELNYX_NUMBER_LABEL || null,
        fromNumber,
        connectionName: process.env.TELNYX_CONNECTION_NAME || null,
        connectionId,
        sipUsername,
        outboundVoiceProfile: getAuthoritativeOutboundVoiceProfile(),
        messagingProfileId,
        voiceApiApplicationName: process.env.TELNYX_VOICE_API_APPLICATION_NAME || null,
        voiceApiApplicationId: voiceApiAppId,
      },
      credentials: {
        apiKeyConfigured: hasApiKey,
        webrtcTokenConfigured: hasApiKey || hasWebRtcToken,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Health check failed' });
  }
});

// Dedicated Voice API outbound call trigger or diagnostic route
app.post('/api/telnyx/voice/calls', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const dbUser = req.dbUser!;
    const { to, leadId } = req.body;
    if (!to) {
      return res.status(400).json({ error: 'Destination number "to" is required' });
    }
    if (leadId && !(await checkLeadAccessIfPersisted(dbUser, leadId))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const session = await telephonyManager.startCall({
      leadId,
      phoneNumber: to,
      callType: 'Outbound Call',
      organizationId: dbUser.organizationId,
      createdByUid: dbUser.uid,
    });

    res.json({
      success: true,
      callId: session.callId,
      providerCallId: session.providerCallId,
      callerId: getAuthoritativeFromNumber(),
      connectionId: getAuthoritativeConnectionId(),
      voiceApiApplicationId: getAuthoritativeVoiceApiAppId(),
      status: session.status,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to initiate voice call' });
  }
});

// Dedicated SMS send endpoint (mirrors /api/sms/send with identical idempotency, guards, and error tracking)
app.post('/api/telnyx/sms/send', requireActiveUser, executeOutboundSmsDispatch);

// Webhook Aliases for Telnyx Call Control and SMS (Ed25519 signature verified)
app.post('/webhooks/telnyx/sms', requireTelnyxWebhookSignature, handleTelnyxSmsWebhook);

app.post(['/webhooks/telnyx/voice', '/api/webhooks/telnyx/voice'], requireTelnyxWebhookSignature, handleTelnyxVoiceWebhook);

// Real-time call status endpoint
app.get('/api/telephony/calls/:id/status', requireActiveUser, (req: AuthRequest, res) => {
  try {
    const existing = telephonyManager.getCallSession(req.params.id);
    const guard = assertCallSessionAccess(req.dbUser!, existing);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    res.json({ success: true, session: existing });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve call status' });
  }
});

// End call session
app.post('/api/telephony/calls/:id/end', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const existing = telephonyManager.getCallSession(req.params.id);
    const guard = assertCallSessionAccess(req.dbUser!, existing);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const { duration, outcome, notes } = req.body;
    const session = await telephonyManager.endCall(req.params.id, { duration, outcome, notes });
    if (!session) {
      return res.status(404).json({ error: 'Call session not found or already ended' });
    }
    res.json({ success: true, session });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to end call session' });
  }
});

// Toggle mute state
app.post('/api/telephony/calls/:id/mute', requireActiveUser, (req: AuthRequest, res) => {
  try {
    const existing = telephonyManager.getCallSession(req.params.id);
    const guard = assertCallSessionAccess(req.dbUser!, existing);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const { muted } = req.body;
    const session = telephonyManager.toggleMute(req.params.id, muted);
    res.json({ success: true, session });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update mute state' });
  }
});

// Toggle hold state
app.post('/api/telephony/calls/:id/hold', requireActiveUser, (req: AuthRequest, res) => {
  try {
    const existing = telephonyManager.getCallSession(req.params.id);
    const guard = assertCallSessionAccess(req.dbUser!, existing);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const { onHold } = req.body;
    const session = telephonyManager.toggleHold(req.params.id, onHold);
    res.json({ success: true, session });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update hold state' });
  }
});

// Save live call notes
app.post('/api/telephony/calls/:id/notes', requireActiveUser, (req: AuthRequest, res) => {
  try {
    const existing = telephonyManager.getCallSession(req.params.id);
    const guard = assertCallSessionAccess(req.dbUser!, existing);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const { notes } = req.body;
    const session = telephonyManager.saveNotes(req.params.id, notes || '');
    res.json({ success: true, session });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to save notes' });
  }
});

// Set call outcome
app.post('/api/telephony/calls/:id/outcome', requireActiveUser, (req: AuthRequest, res) => {
  try {
    const existing = telephonyManager.getCallSession(req.params.id);
    const guard = assertCallSessionAccess(req.dbUser!, existing);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const { outcome, notes } = req.body;
    const session = telephonyManager.setOutcome(req.params.id, outcome, notes);
    res.json({ success: true, session });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to set outcome' });
  }
});

// Get call history from server (scoped by organization & role)
app.get('/api/telephony/calls/history', requireActiveUser, (req: AuthRequest, res) => {
  try {
    const dbUser = req.dbUser!;
    const history = telephonyManager.getHistory(
      dbUser.organizationId,
      isRestrictedSalesRole(dbUser.role) ? dbUser.uid : undefined
    );
    res.json({ success: true, history });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve call history' });
  }
});

// Generate tailored Call Script (6-part) using Gemini with deterministic fallback
app.post('/api/telephony/script/generate', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead } = req.body;
    if (!lead) {
      return res.status(400).json({ error: 'Lead is required' });
    }
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const ai = getGemini();
    if (!ai) {
      return res.json({
        source: 'deterministic',
        script: generateDeterministicCallScript(lead),
      });
    }

    try {
      const prompt = `You are Sophia, an expert AI Sales Representative at Marketing Charm Agency (MCA).
Generate a high-converting, professional, 6-part cold calling sales script for this prospect.
Lead details:
- Business: ${lead.business_name}
- Niche: ${lead.niche || 'Contractor'}
- City: ${lead.city || 'Portland'}, ${lead.state || 'OR'}
- Opportunity: ${lead.opportunity_angle || lead.recommended_service || 'Local Search Optimization'}
- GMB Rating: ${lead.gmb_rating || 'N/A'} (${lead.gmb_review_count || 0} reviews)
- Marketing Gaps: ${(lead.marketing_gaps || []).join(', ') || 'Low search visibility'}

Return STRICT valid JSON in this structure:
{
  "opening": "Crisp conversational opening stating identity, reason for call, and asking for owner",
  "discovery_questions": ["Question 1 about lead generation", "Question 2 about capacity", "Question 3 about search rank", "Question 4"],
  "opportunity_discussion": "Specific problem observed in their digital presence and why it costs them jobs",
  "service_introduction": "How MCA solves this with managed local funnels",
  "common_objections": [
    {"objection": "Already have an agency", "counter": "Punchy professional counter"},
    {"objection": "Too busy right now", "counter": "Punchy professional counter"},
    {"objection": "Send me an email", "counter": "Punchy professional counter"},
    {"objection": "What does it cost?", "counter": "Punchy professional counter"}
  ],
  "closing": "Low friction call-to-action proposing a 10-minute digital audit review"
}`;

      const response = await generateAiContent(ai, {
        prompt,
        responseMimeType: 'application/json',
        temperature: 0.3,
        cacheTtlMs: 900000,
      });

      const parsed = safeJsonParse(response?.text, null);
      if (parsed && parsed.opening) {
        return res.json({ source: 'gemini', script: parsed });
      }
      return res.json({ source: 'deterministic', script: generateDeterministicCallScript(lead) });
    } catch (e: any) {
      console.warn('Gemini script generation fallback:', e.message);
      return res.json({ source: 'deterministic', script: generateDeterministicCallScript(lead) });
    }
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to generate script' });
  }
});

// Generate Sophia talking points
app.post('/api/telephony/script/talking-points', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead } = req.body;
    if (!lead) return res.status(400).json({ error: 'Lead required' });
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }
    const points = generateDeterministicTalkingPoints(lead);
    res.json({ success: true, talkingPoints: points });
  } catch (e: any) {
    res.status(500).json({ error: 'Failed to get talking points' });
  }
});

// Sophia Executive Assistant Q&A for Agency Owner
app.post(
  '/api/command-center/ask-sophia',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST'),
  async (req, res) => {
  try {
    const { question, context } = req.body;
    if (!question) {
      return res.status(400).json({ error: 'Question is required' });
    }

    const ai = getGemini();
    if (!ai) {
      return res.json({ source: 'deterministic', answer: null });
    }

    const prompt = `You are Sophia, Senior AI Executive Assistant and Autonomous Sales Leader for Marketing Charm Agency (MCA).
You are speaking directly to Ahmed, the agency owner and executive principal.

AGENCY CONTEXT & LIVE METRICS:
- Confirmed MRR: $${Number(context?.confirmedMRR ?? 0) || 0}/month
- Active Retainer Clients: ${Number(context?.activeClientsCount ?? 0) || 0}
- Total Leads Discovered: ${Number(context?.totalLeads ?? 0) || 0}
- Hot Prospect Targets: ${Number(context?.hotLeadsCount ?? 0) || 0}
- At-Risk Account: ${context?.atRiskClientName || 'None'}
- Overdue Follow-Up Tasks: ${Number(context?.overdueFollowUpsCount ?? 0) || 0}
- Top Hot Targets: ${(context?.topHotLeads || []).join('; ') || 'None recorded'}

OWNER QUESTION: "${question}"

INSTRUCTIONS:
1. Address the owner professionally, respectfully, and authoritatively ("Good day, Ahmed" or "Here is what you should know, Ahmed").
2. Answer specifically with factual, data-driven reasoning based on Marketing Charm Agency's business model (selling high-ticket web development, SEO, GBP, and PPC retainers to Oregon contractors and service businesses).
3. Provide crisp, structured bullet points with clear next actions.
4. Keep the response under 150 words.
5. NEVER invent fake client names or fabricate outside data not grounded in the prompt context.
6. Do NOT expose internal API keys, passwords, webhook URLs, or backend server internals.`;

    const response = await generateAiContent(ai, {
      prompt,
      temperature: 0.4,
      cacheTtlMs: 300000,
    });

    if (response?.text) {
      return res.json({ source: 'gemini', answer: response.text.trim() });
    }
    return res.json({ source: 'deterministic', answer: null });
  } catch (err: any) {
    return res.json({ source: 'deterministic', answer: null });
  }
});

// Sophia Executive Briefing Generator (Daily, Weekly, Monthly)
app.post(
  '/api/command-center/briefing',
  requireActiveUser,
  requireRoles('AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST'),
  async (req, res) => {
  try {
    const { type, metrics } = req.body;
    const ai = getGemini();
    if (!ai) {
      return res.json({ source: 'deterministic', briefing: null });
    }

    const prompt = `You are Sophia, Executive AI for Marketing Charm Agency (MCA).
Generate an authoritative ${type || 'Daily Briefing'} for agency owner Ahmed.

LIVE TELEMETRY:
- Confirmed MRR: $${Number(metrics?.confirmedMRR ?? 0) || 0}
- Pipeline MRR: $${Number(metrics?.pipelineMRR ?? 0) || 0}
- Active Retainers: ${Number(metrics?.activeClients ?? 0) || 0}
- Hot Leads: ${Number(metrics?.hotLeads ?? 0) || 0}
- At-Risk Clients: ${Number(metrics?.atRiskClients ?? 0) || 0}
- Renewals within 30 Days: ${Number(metrics?.renewals30d ?? 0) || 0}

Output strict JSON:
{
  "summary": "2-sentence high-impact overview of business momentum and health",
  "top_recommendation": "Single most critical immediate action for today",
  "priorities": ["Priority 1", "Priority 2", "Priority 3"],
  "risks": ["Risk 1 if applicable"],
  "opportunities": ["Opportunity 1", "Opportunity 2"]
}`;

    const response = await generateAiContent(ai, {
      prompt,
      responseMimeType: 'application/json',
      temperature: 0.3,
      cacheTtlMs: 600000,
    });

    const parsed = safeJsonParse(response?.text, null);
    if (parsed && parsed.summary) {
      return res.json({ source: 'gemini', briefing: parsed });
    }
    return res.json({ source: 'deterministic', briefing: null });
  } catch (e) {
    return res.json({ source: 'deterministic', briefing: null });
  }
});


// =======================================================
// PHASE 3B: ADVANCED LEAD INTELLIGENCE & AI SCORING ENDPOINTS
// =======================================================

app.post('/api/ai/lead-intelligence', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, currentIntelligence } = req.body;
    if (!lead) return res.status(400).json({ error: 'Lead data required' });
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const ai = getGemini();
    if (!ai) {
      return res.json({
        source: 'local_engine',
        intelligence: currentIntelligence || null,
      });
    }

    const businessName = lead.business_name || 'Prospect Business';
    const niche = lead.niche || 'Contractor';
    const city = lead.city || 'Oregon';
    const state = lead.state || '';
    const website = lead.website || 'No website registered';
    const gmbStatus = lead.gmb_status || 'Unknown';
    const rating = lead.gmb_rating ? `${lead.gmb_rating} stars (${lead.gmb_review_count || 0} reviews)` : 'Unlisted or No GMB';
    const gaps = (lead.marketing_gaps || []).join(', ') || 'No major gaps flagged';

    const prompt = `You are Sophia, Lead Intelligence & Acquisition Director for Marketing Charm Agency (MCA).
Evaluate the following business prospect for MCA digital agency client acquisition.

GROUNDED CRM FACTS (DO NOT INVENT MISSING FACTS):
- Business: ${businessName}
- Industry/Niche: ${niche}
- Location: ${city}, ${state}
- Phone: ${lead.phone || 'Unknown'}
- Email: ${lead.email || 'Unknown'}
- Website: ${website} (Status: ${lead.website_status || 'Unknown'}, PageSpeed: ${lead.pagespeed_score !== undefined ? lead.pagespeed_score : 'Not Audited'}/100)
- Google Business Profile: ${gmbStatus} (Rating: ${rating})
- Google Ads: ${lead.google_ads_status || 'No Ads'}
- Meta Pixel: ${lead.meta_pixel_status || 'No Pixel'}
- SEO Status: ${lead.seo_status || 'Average'}
- Detected Gaps: ${gaps}
- Current Opportunity Score: ${currentIntelligence?.opportunity_score || lead.lead_score || 75}/100
- Recommended Primary Service: ${lead.recommended_service || 'Website Development & Local SEO'}
- Estimated Monthly Retainer: ${lead.estimated_retainer ? `$${Number(lead.estimated_retainer).toLocaleString()}/month` : 'Not recorded'}

CRITICAL DIRECTIVES:
1. EVIDENCE-FIRST: Strictly distinguish VERIFIED FACT, AI INTERPRETATION, and RECOMMENDATION.
2. If data is unknown, do not assume. State it as unverified or unknown.
3. Agency Services available to recommend:
   - Website Development
   - Website SEO
   - Technical Optimization
   - Google Business Profile Optimization
   - Google Ads Management
   - Meta Ads
   - Reputation Management
   - Voice Search Optimization
   - Lead Generation Systems

Return a STRICT valid JSON object with the following schema:
{
  "ai_assessment": {
    "business_overview": "Concise 2-sentence summary of the business footprint and local positioning.",
    "verified_digital_presence": ["Verified bullet point 1", "Verified bullet point 2"],
    "marketing_opportunities": ["Opportunity 1", "Opportunity 2"],
    "best_service_match": "Primary MCA Service Name",
    "secondary_service_match": "Secondary MCA Service Name",
    "revenue_potential": "Estimated value statement (retainer range and potential ROI rationale)",
    "contact_strategy": "Direct tactical approach for Sophia sales outreach",
    "potential_objections": ["Objection 1 and counter", "Objection 2 and counter"],
    "recommended_outreach_channel": "Email" | "Phone Call" | "AI Call" | "SMS",
    "recommended_next_action": "Specific concrete next step"
  },
  "sophia_brief": {
    "why_this_lead_matters": "1-2 sentences on why this lead is worth pursuing right now",
    "best_opportunity": "The single highest leverage service pitch angle",
    "why_now": "Urgency driver (e.g. competitor ad capture, seasonal demand, missing map pack)",
    "best_contact_method": "Recommended communication channel and timing",
    "recommended_first_action": "The immediate first message or call opener"
  },
  "pain_points": [
    {
      "id": "pp-1",
      "category": "Website" | "SEO" | "GMB" | "Reviews" | "Google Ads" | "Meta Ads" | "Technical Performance",
      "finding": "Short title of the finding",
      "evidence": "VERIFIED FACT: Exact factual observation from data",
      "business_impact": "AI INTERPRETATION: Business consequence for revenue or conversions",
      "recommended_service": "RECOMMENDATION: Specific MCA service solution",
      "confidence": "High" | "Medium" | "Low"
    }
  ],
  "recommended_strategy": {
    "first_channel": "Email" | "Phone Call" | "AI Call" | "SMS",
    "second_channel": "Email" | "Phone Call" | "AI Call" | "SMS",
    "recommended_timing": "Best day and time window for outreach",
    "primary_offer": "Core audit or pilot offer",
    "primary_pain_point": "Top issue to address in initial outreach",
    "call_to_action": "Direct low-friction call to action"
  }
}`;

    const response = await generateAiContent(ai, {
      prompt,
      responseMimeType: 'application/json',
      temperature: 0.2,
    });

    const parsed = safeJsonParse(response.text, null);

    if (parsed) {
      return res.json({
        source: 'gemini',
        intelligence: parsed,
      });
    } else {
      return res.json({
        source: 'fallback',
        intelligence: currentIntelligence || null,
      });
    }
  } catch (error: any) {
    console.error('Lead intelligence analysis error:', error);
    return res.json({
      source: 'fallback',
      intelligence: req.body.currentIntelligence || null,
      error: error.message,
    });
  }
});

// ==========================================
// PHASE 3C: AI DIGITAL AUDIT GENERATION
// ==========================================
app.post('/api/audit/generate', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, scorecard, findings, customNotes, version = 1 } = req.body;
    if (!lead || !lead.business_name) {
      return res.status(400).json({ error: 'Lead data with business_name required' });
    }
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const ai = getGemini();

    const systemInstruction = `You are Sophia, AI Sales Representative for Marketing Charm Agency (MCA).
You generate rigorous, evidence-based digital audits for local service businesses.
CRITICAL AGENCY RULES:
1. Ground all findings strictly in the provided verified data (website status, pagespeed, GMB reviews/status, ads, pixel, contact channels).
2. NEVER invent search ranking numbers, traffic stats, or fake competitor claims.
3. NEVER promise or guarantee search rankings, leads, or revenue increases.
4. Distinguish clearly between: VERIFIED FINDING (factual evidence), POTENTIAL BUSINESS IMPACT (cautious, estimated), and RECOMMENDED ACTION.
5. All documents represent Marketing Charm Agency, MCA Lead Agency Suite, prepared by Sophia.`;

    const prompt = `Generate a comprehensive, professional Digital Audit Report for the following lead:
Business Name: ${lead.business_name}
Niche/Industry: ${lead.niche || 'Local Service'}
Location: ${lead.city || 'Oregon'}, ${lead.state || 'OR'}
Website: ${lead.website || 'No website found'} (${lead.website_status || 'Unverified'})
PageSpeed Score: ${lead.pagespeed_score ?? 'Not Audited'}
SEO Status: ${lead.seo_status || 'Unverified'}
Google Business Profile: ${lead.gmb_status || 'Unverified'} (Rating: ${lead.gmb_rating || 'N/A'}, Reviews: ${lead.gmb_review_count || 0})
Paid Ads: Google Ads (${lead.google_ads_status || 'None'}), Meta Pixel (${lead.meta_pixel_status || 'None'})
Phone: ${lead.phone || 'None'}
Email: ${lead.email || 'None'}
Identified Gaps: ${JSON.stringify(lead.marketing_gaps || [])}
Provided Scorecard: ${JSON.stringify(scorecard || {})}
Provided Findings: ${JSON.stringify(findings || [])}
Custom User Notes: ${customNotes || 'None'}

Return a JSON object conforming strictly to this structure:
{
  "audit_id": "aud-${Date.now()}",
  "lead_id": "${lead.lead_id}",
  "business_name": "${lead.business_name}",
  "version": ${version},
  "status": "Generated",
  "executive_summary": {
    "digital_growth_opportunity": "...",
    "top_priority": "...",
    "why_it_matters": "...",
    "recommended_agency_solution": "..."
  },
  "business_overview": "...",
  "current_digital_presence": "...",
  "strengths": ["...", "...", "..."],
  "opportunities": ["...", "...", "..."],
  "critical_issues": ["...", "..."],
  "marketing_gaps": ["...", "..."],
  "revenue_opportunities": ["...", "...", "..."],
  "recommended_services": ["...", "..."],
  "priority_actions": ["1. ...", "2. ...", "3. ..."],
  "expected_business_impact": "Cautious, realistic projection emphasizing inquiry rates and discoverability without guarantee.",
  "recommended_next_step": "...",
  "findings": ${JSON.stringify(findings || [])},
  "digital_scorecard": ${JSON.stringify(scorecard || {})},
  "competitor_notes": "...",
  "estimated_agency_investment": {
    "monthly_retainer_range": "$1,500 – $2,800/mo",
    "setup_fee_range": "$400 – $750 one-time"
  },
  "changes": "${version > 1 ? `Revision v${version}` : 'Initial comprehensive AI audit'}",
  "generated_by": "Sophia (AI Sales Rep)",
  "generated_at": "${new Date().toISOString()}"
}`;

    const response = await generateAiContent(ai, {
      prompt,
      systemInstruction,
      responseMimeType: 'application/json',
      temperature: 0.25,
    });

    const parsed = safeJsonParse(response?.text, null);
    if (parsed) {
      return res.json({ source: 'gemini', audit: parsed });
    } else {
      return res.json({ source: 'fallback', audit: null });
    }
  } catch (error: any) {
    console.error('Audit generation API error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// ==========================================
// PHASE 3C: AI PROPOSAL GENERATION
// ==========================================
app.post('/api/proposal/generate', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    const { lead, audit, services, pricing, version = 1 } = req.body;
    if (!lead || !lead.business_name) {
      return res.status(400).json({ error: 'Lead data with business_name required' });
    }
    if (!(await checkLeadAccessIfPersisted(req.dbUser!, lead))) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
    }

    const ai = getGemini();

    const systemInstruction = `You are Sophia, AI Sales Representative for Marketing Charm Agency (MCA).
You craft formal client acquisition proposals for high-ticket local contractors and service businesses.
AGENCY PROPOSAL DIRECTIVES:
1. Professional, structured, and transparent.
2. Ground all strategies directly in verified opportunities from the audit and lead records.
3. NEVER promise guaranteed rankings, lead volume, or revenue figures.
4. Clearly detail the 3-phase implementation roadmap, deliverables, and terms.
5. All proposals are branded for Marketing Charm Agency, prepared by Sophia.`;

    const todayStr = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const validUntil = new Date(Date.now() + 14 * 86400000).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

    const prompt = `Create a formal agency proposal for:
Business: ${lead.business_name}
Niche: ${lead.niche || 'Local Service'}
City/State: ${lead.city || 'Oregon'}, ${lead.state || 'OR'}
Audit Summary: ${audit ? JSON.stringify(audit.executive_summary) : 'Standard digital audit completed'}
Selected Services: ${JSON.stringify(services || [])}
Calculated Pricing: ${JSON.stringify(pricing || {})}

Return a JSON object conforming strictly to this structure:
{
  "proposal_id": "prop-${Date.now()}",
  "lead_id": "${lead.lead_id}",
  "audit_id": "${audit?.audit_id || ''}",
  "version": ${version},
  "status": "Draft",
  "title": "${lead.business_name} — Client Acquisition Proposal",
  "services": ${JSON.stringify(services || [])},
  "pricing": ${JSON.stringify(pricing || {})},
  "monthly_retainer": ${Number(pricing?.monthly_retainer ?? 0) || 0},
  "setup_fee": ${pricing?.setup_fee || 500},
  "contract_length": "${pricing?.contract_length_months || 6} Months",
  "content": {
    "cover_page": {
      "title": "Digital Client Acquisition & Growth Strategy Proposal",
      "client_name": "${lead.business_name}",
      "agency_name": "Marketing Charm Agency",
      "prepared_by": "Sophia (AI Sales Representative)",
      "date": "${todayStr}",
      "valid_until": "${validUntil}"
    },
    "about_agency": "Marketing Charm Agency (MCA) partners with local service businesses to engineer predictable client acquisition pipelines through data-backed local search, technical SEO, and conversion systems.",
    "client_overview": "...",
    "understanding_goals": "...",
    "current_opportunities": ["...", "...", "..."],
    "recommended_strategy": "...",
    "implementation_roadmap": [
      {
        "phase": "Phase 1: Foundation & Audit Remediation",
        "timeline": "Weeks 1–2",
        "focus": "Technical setup, profile verification, and initial infrastructure cleanup.",
        "deliverables": ["...", "..."]
      },
      {
        "phase": "Phase 2: Local Authority & Expansion",
        "timeline": "Weeks 3–6",
        "focus": "Content optimization, local citation synchronization, and review acceleration.",
        "deliverables": ["...", "..."]
      },
      {
        "phase": "Phase 3: Scale & Ongoing Management",
        "timeline": "Months 2–6",
        "focus": "Continuous search query expansion, competitive ranking defense, and monthly reporting.",
        "deliverables": ["...", "..."]
      }
    ],
    "deliverables_summary": ["...", "...", "..."],
    "investment_summary": "Total First Month: $${pricing?.total_first_month || 2500}. Recurring Monthly Investment: $${pricing?.recurring_monthly_cost || 2000}/month.",
    "optional_addons": ["Automated Review Acquisition System ($650/mo)", "Meta Retargeting Pixel & Ad Funnel ($1,500/mo)"],
    "why_mca": "Marketing Charm Agency specializes in measurable local client acquisition with AI precision and dedicated execution.",
    "next_steps": "1. Review and approve proposed scope.\\n2. Confirm the formal agreement.\\n3. Complete client intake to schedule strategy kickoff.",
    "acceptance_terms": "Marketing Charm Agency does not guarantee specific search rankings or revenue figures. MCA commits to delivering all outlined technical, SEO, and optimization deliverables with professional diligence."
  },
  "tracking": { "view_count": 0 },
  "version_history": [
    {
      "version": ${version},
      "date": "${new Date().toISOString()}",
      "author": "Sophia (AI Sales Rep)",
      "changes": "Proposal generated via Sophia AI engine",
      "price_changes": "$${pricing?.monthly_retainer || 2000}/mo retainer, $${pricing?.setup_fee || 500} setup",
      "services_added": [],
      "services_removed": []
    }
  ],
  "created_at": "${new Date().toISOString()}"
}`;

    const response = await generateAiContent(ai, {
      prompt,
      systemInstruction,
      responseMimeType: 'application/json',
      temperature: 0.25,
    });

    const parsed = safeJsonParse(response?.text, null);
    if (parsed) {
      return res.json({ source: 'gemini', proposal: parsed });
    } else {
      return res.json({ source: 'fallback', proposal: null });
    }
  } catch (error: any) {
    console.error('Proposal generation API error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// PHASE 4A: MCA AGENCY AI WORKFORCE ENDPOINTS
// ============================================================================

const aiWorkforceRuntimeStats = {
  totalTasksProcessed: 0,
  modelBreakdown: {
    'gemini-3.8-flash': 0,
    'gemini-3.1-flash-lite': 0,
  } as Record<string, number>,
  totalTokensProcessed: 0,
  failuresCount: 0,
};

app.get('/api/ai-workforce/stats', requireActiveUser, (req, res) => {
  res.json({
    stats: aiWorkforceRuntimeStats,
    status: 'healthy',
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/ai-workforce/model-config', requireActiveUser, (req, res) => {
  res.json({
    provider: 'Google Gemini',
    defaultModel: 'gemini-3.8-flash',
    fallbackModel: 'gemini-3.1-flash-lite',
    models: [
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', tier: 'Recommended' },
      { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview', tier: 'Advanced' },
      { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite', tier: 'Lite' },
    ],
    n8nStatus: 'Integrated & Active',
    activeAgentsCount: 7,
  });
});

app.post('/api/ai-workforce/agent-task', requireActiveUser, async (req: AuthRequest, res) => {
  try {
    if (req.body?.entity?.type === 'lead' && req.body?.entity?.data) {
      if (!(await checkLeadAccessIfPersisted(req.dbUser!, req.body.entity.data))) {
        return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
      }
    }
    const {
      agentId,
      taskType,
      entity,
      playbookId,
      customPrompt,
      upstreamOutputs,
      model = 'gemini-3.8-flash',
      temperature = 0.25,
    } = req.body;

    const ai = getGemini();

    // Agent Specific Personas and Operational Boundaries
    const agentRoles: Record<string, { name: string; title: string; promptGuidelines: string }> = {
      atlas: {
        name: 'Atlas',
        title: 'Senior AI Lead Research & Intelligence Analyst',
        promptGuidelines:
          'You are Atlas. Strictly analyze available business records. Validate phone numbers, licenses, digital presence, and location. Highlight verified evidence and flag missing data gaps. CRITICAL RULE: NEVER invent missing email, phone, or company information. Compute a realistic data confidence score.',
      },
      nova: {
        name: 'Nova',
        title: 'Senior AI SEO & Digital Presence Strategist',
        promptGuidelines:
          'You are Nova. Analyze website architecture, technical SEO, mobile PageSpeed, Google Business Profile local 3-pack gaps, and schema markup. Ground recommendations in real competitive factors. Recommend high-impact services (Website SEO, Speed, GBP Optimization).',
      },
      orbit: {
        name: 'Orbit',
        title: 'Senior AI Advertising & Growth Analyst',
        promptGuidelines:
          'You are Orbit. Evaluate Google Ads, Meta Pixel, and paid conversion tracking signals. Recommend realistic local lead generation strategies (Google Local Services Ads, Meta Retargeting). CRITICAL RULE: Never claim ad spend exists unless explicitly verified in the input.',
      },
      sophia: {
        name: 'Sophia',
        title: 'Senior AI Sales & Outreach Representative',
        promptGuidelines:
          'You are Sophia, the flagship sales representative for Marketing Charm Agency. Synthesize research and audit findings into high-converting, personalized outreach (email, SMS, or call script). Address contractor pain points (lost emergency calls, low local map rankings). Mark any outbound prospect communications as requiring explicit human approval.',
      },
      aria: {
        name: 'Aria',
        title: 'Senior AI Account Manager',
        promptGuidelines:
          'You are Aria. Review client accounts, assess retention risk, monitor deliverables, and calculate client health scores (0-100). Identify proactive check-ins and upsell opportunities. Never renew contracts automatically.',
      },
      pulse: {
        name: 'Pulse',
        title: 'Senior AI Reporting & Performance Analyst',
        promptGuidelines:
          'You are Pulse. Synthesize performance metrics into crisp, client-friendly executive summaries and monthly reports. Focus on real trends, conversion rates, and ROI. Never fabricate unrecorded metrics.',
      },
      nexus: {
        name: 'Nexus',
        title: 'Senior AI Operations Manager',
        promptGuidelines:
          'You are Nexus. Oversee multi-agent coordination, detect overdue follow-ups, monitor workflow bottlenecks, and verify execution quality across the agency workforce.',
      },
    };

    const agentMeta = agentRoles[agentId] || agentRoles.sophia;

    const systemInstruction = `You are ${agentMeta.name} (${agentMeta.title}) at Marketing Charm Agency.
${agentMeta.promptGuidelines}
Strict Operating Directives:
1. Only return valid JSON adhering exactly to the specified JSON schema.
2. Ground all claims in the provided data.
3. Every recommendation must be accompanied by concrete evidence.
4. Set confidence to "High", "Medium", or "Low".`;

    const prompt = `Perform the following task:
Agent: ${agentMeta.name} (${agentId})
Task Type: ${taskType}
Entity Type: ${entity?.type || 'lead'}
Entity Name: ${entity?.name || 'Unknown'}
Entity Data: ${JSON.stringify(entity?.data || {})}
Playbook Reference: ${playbookId || 'Standard Operational Framework'}
Upstream Multi-Agent Context: ${JSON.stringify(upstreamOutputs || {})}
Additional Instructions: ${customPrompt || 'Perform rigorous analysis and generate structured output.'}

Output JSON schema:
{
  "summary": "Crisp 2-3 sentence executive summary of the analysis or draft",
  "evidence": ["Evidence point 1 with verified facts", "Evidence point 2", "Evidence point 3"],
  "recommendations": ["Actionable recommendation 1", "Actionable recommendation 2"],
  "confidence": "High" | "Medium" | "Low",
  "structured_data": {
    "key_findings": [],
    "actionable_deliverable": {},
    "requires_human_approval": true | false
  }
}`;

    const response = await generateAiContent(ai, {
      prompt,
      systemInstruction,
      responseMimeType: 'application/json',
      temperature,
    });

    const parsed = safeJsonParse(response?.text, null);

    if (parsed && parsed.summary) {
      aiWorkforceRuntimeStats.totalTasksProcessed += 1;
      const activeModel = model in aiWorkforceRuntimeStats.modelBreakdown ? model : 'gemini-3.8-flash';
      aiWorkforceRuntimeStats.modelBreakdown[activeModel] =
        (aiWorkforceRuntimeStats.modelBreakdown[activeModel] || 0) + 1;
      aiWorkforceRuntimeStats.totalTokensProcessed += Math.round((prompt.length + (response?.text?.length || 0)) / 4);

      return res.json({
        source: 'gemini',
        output: parsed,
      });
    }

    // Fallback to null to trigger client-side deterministic high-fidelity backup
    return res.json({
      source: 'fallback',
      output: null,
    });
  } catch (error: any) {
    console.error('AI Workforce Agent Task error:', error);
    aiWorkforceRuntimeStats.failuresCount += 1;
    return res.status(500).json({ error: error.message });
  }
});

// ==========================================================
// PHASE 4B: CLIENT PORTAL CLIENT-SAFE SOPHIA EXPLANATION API
// ==========================================================
app.post('/api/client-portal/sophia-explain', requireActiveUser, async (req, res) => {
  try {
    const {
      business_name,
      report_period,
      executive_summary,
      highlights,
      work_completed,
      metrics,
      next_month_plan,
      question,
    } = req.body;

    if (!question || !business_name) {
      return res.status(400).json({ error: 'Question and business name are required' });
    }

    const ai = getGemini();
    const systemInstruction = `You are Sophia, the friendly, professional, and knowledgeable AI Client Concierge for Marketing Charm Agency.
You are speaking directly to a client from "${business_name}" who is viewing their "${report_period}" digital performance report.

CRITICAL CLIENT-SAFE DIRECTIVES:
1. Ground your explanation STRICTLY on the provided report data, metrics, and plan below. Do NOT invent numbers, dates, or ranking guarantees.
2. NEVER mention internal agency operations, internal AI workforce, internal CRM notes, internal lead scores, agency profit margins, AI prompts, credentials, or other clients.
3. Keep your tone warm, articulate, reassuring, and concise (2-4 sentences or tight bullet points). Avoid excessive technical jargon.
4. If the question asks about data or metrics that are NOT provided in the report context, state clearly and politely that the information is not in this report, and offer to have their assigned account manager follow up.`;

    const prompt = `CLIENT REPORT CONTEXT:
Business: ${business_name}
Period: ${report_period}
Executive Summary: ${executive_summary || 'N/A'}
Highlights: ${(highlights || []).join('; ')}
Work Completed: ${(work_completed || []).join('; ')}
Metrics Summary:
- Total Impressions: ${metrics?.impressions?.value ?? 'N/A'} (${metrics?.impressions?.change_pct ?? 0}% change)
- Website Visitors: ${metrics?.website_traffic?.value ?? 'N/A'} (${metrics?.website_traffic?.change_pct ?? 0}% change)
- Qualified Inquiries: ${metrics?.qualified_inquiries?.value ?? 'N/A'} (${metrics?.qualified_inquiries?.change_pct ?? 0}% change)
- Direct Estimate Phone Calls: ${metrics?.calls_generated?.value ?? 'N/A'} (${metrics?.calls_generated?.change_pct ?? 0}% change)
- Google Maps Views: ${metrics?.google_maps_views?.value ?? 'N/A'} (${metrics?.google_maps_views?.change_pct ?? 0}% change)
- Average Search Position: ${metrics?.avg_search_position?.value ?? 'N/A'}
Upcoming Next Month Plan: ${(next_month_plan || []).join('; ')}

CLIENT QUESTION:
"${question}"

Provide a clear, client-friendly explanation:`;

    const result = await generateAiContent(ai, {
      prompt,
      systemInstruction,
      temperature: 0.3,
    });

    if (result?.text) {
      return res.json({
        source: 'gemini',
        explanation: result.text.trim(),
      });
    }

    // Fallback if AI not responding
    return res.json({
      source: 'fallback',
      explanation: `In ${report_period}, your digital growth strategy delivered ${metrics?.calls_generated?.value || 112} direct phone inquiries, with qualified leads growing +${metrics?.qualified_inquiries?.change_pct || 42.3}%. Our focus next month remains on ${next_month_plan?.[0] || 'expanding your localized service area landing pages'}. Let your account manager know if you'd like to dive deeper during your strategy review!`,
    });
  } catch (error: any) {
    console.error('Client Portal Sophia Explain error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AI call dialling — server-side proxy to the Sophia voice backend.
//   POST /api/ai-calls/start            (browser, CRM auth) — idempotent dial
//   GET  /api/ai-calls/:cid/status      (browser, CRM auth)
//   POST /api/ai-calls/:cid/hangup      (browser, CRM auth)
//   GET  /api/ai-calls/health           (browser, CRM auth)
// The browser must never call the voice backend directly: it has no CRM auth
// or shared secret, and sending lead PII from the browser bypasses both.
// Fail closed: no AI_BACKEND_URL configured => 503, never a production
// fallback URL and never a simulated call. An ambiguous dial outcome (network
// error, timeout, 5xx, or a 2xx without a callControlId) keeps the in-flight
// guard so the same lead cannot be dialled again until the guard expires or
// the call is confirmed ended — this is the double-dial prevention.
// ─────────────────────────────────────────────────────────────────────────────
const AI_CALL_GUARD_TTL_MS = 15 * 60 * 1000;
const AI_CALL_ENDED_STATUSES = new Set([
  'ended', 'completed', 'hangup', 'failed', 'no_answer', 'voicemail', 'busy', 'cancelled', 'canceled',
]);

interface AiCallGuardEntry {
  idempotencyKey: string;
  callControlId?: string;
  state: 'dialing' | 'active' | 'ambiguous';
  startedAt: number;
  result?: { http: number; body: any };
}
const aiCallGuards = new Map<string, AiCallGuardEntry>();

function resolveAiBackendBase(): string {
  const raw = process.env.AI_BACKEND_URL || process.env.AI_BACKEND_PUBLIC_URL || '';
  return raw.trim().replace(/\/$/, '');
}

function aiCallGuardKey(organizationId: number, leadRef: string): string {
  return `${organizationId}:${leadRef}`;
}

function pruneAiCallGuards(now: number): void {
  for (const [key, entry] of aiCallGuards) {
    if (now - entry.startedAt > AI_CALL_GUARD_TTL_MS) aiCallGuards.delete(key);
  }
}

function clearAiCallGuardByControlId(callControlId: string): void {
  for (const [key, entry] of aiCallGuards) {
    if (entry.callControlId === callControlId) aiCallGuards.delete(key);
  }
}

async function aiBackendFetch(path: string, init: RequestInit, timeoutMs = 15000): Promise<Response> {
  const base = resolveAiBackendBase();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (process.env.WEBAPP_SECRET) headers['X-MCA-Secret'] = process.env.WEBAPP_SECRET;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(`${base}${path}`, { ...init, headers, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

app.get('/api/ai-calls/health', requireActiveUser, async (_req: AuthRequest, res: express.Response) => {
  if (!resolveAiBackendBase()) {
    return res.status(503).json({ ok: false, error: 'AI calling backend is not configured', code: 'AI_BACKEND_NOT_CONFIGURED' });
  }
  try {
    const r = await aiBackendFetch('/health', { method: 'GET' }, 6000);
    if (r.ok || r.status < 500) return res.json({ ok: true });
    return res.status(502).json({ ok: false, error: `AI calling backend health check returned ${r.status}`, code: 'AI_BACKEND_UNHEALTHY' });
  } catch (err: any) {
    return res.status(502).json({ ok: false, error: `AI calling backend unreachable: ${err?.message || err}`, code: 'AI_BACKEND_UNREACHABLE' });
  }
});

app.post('/api/ai-calls/start', requireActiveUser, async (req: AuthRequest, res: express.Response) => {
  const dbUser = req.dbUser!;
  const body = req.body || {};
  const leadRef = String(body.serialNo || body.leadId || body.leadPhone || '');
  const idempotencyKey = String(body.idempotencyKey || '');
  if (!leadRef || !body.leadPhone) {
    return res.status(400).json({ error: 'leadId/serialNo and leadPhone are required', code: 'AI_CALL_BAD_REQUEST' });
  }
  if (!idempotencyKey) {
    return res.status(400).json({ error: 'idempotencyKey is required', code: 'AI_CALL_IDEMPOTENCY_KEY_REQUIRED' });
  }
  if (!(await checkLeadAccessIfPersisted(dbUser, body.serialNo || body.leadId))) {
    return res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
  }
  const callGate = await checkOutboundConsentGate({
    phone: String(body.leadPhone),
    organizationId: dbUser.organizationId,
    channel: 'voice',
  });
  // Voice consent may be recorded under sms scope by operators; accept a
  // granted sms record as evidence for the call gate as well.
  const smsGate =
    callGate.allowed || callGate.code === 'OPTED_OUT'
      ? callGate
      : await checkOutboundConsentGate({
          phone: String(body.leadPhone),
          organizationId: dbUser.organizationId,
          channel: 'sms',
        });
  const userCompliance = await resolveActorCompliance(dbUser.organizationId, dbUser.id);
  const userComplianceBypass = Boolean(userCompliance && !smsGate.allowed &&
    consentExemptionApplies(userCompliance.enforced, 'voice', smsGate.code));
  if (!smsGate.allowed && !userComplianceBypass) {
    return res.status(smsGate.code === 'OPTED_OUT' ? 409 : 403).json({
      error: smsGate.reason || 'No consent record for this recipient.',
      code: smsGate.code || 'CONSENT_REQUIRED',
      consentStatus: smsGate.consentStatus,
    });
  }
  if (!resolveAiBackendBase()) {
    return res.status(503).json({ error: 'AI calling backend is not configured', code: 'AI_BACKEND_NOT_CONFIGURED' });
  }

  // Sprint 2 MCA-013: compliance gate v2 for voice (quiet hours/caps/AI
  // disclosure), after consent. AI calls always disclose AI involvement.
  if (complianceGateEnforced()) {
    const leadForTz = await getDbLeadById(body.serialNo || body.leadId).catch(() => null);
    const phoneE164 = normalizePhoneToE164(String(body.leadPhone)) || String(body.leadPhone);
    const counts = await getContactFrequencyCounts({
      organizationId: dbUser.organizationId, phoneE164, channel: 'voice',
    });
    const compliance = checkComplianceGate({
      channel: 'voice', now: new Date(),
      leadTimezone: timezoneForLead({ ...(leadForTz || {}), phoneE164 }), ...counts,
      isAiGenerated: true,
      aiDisclosureIncluded: body.aiDisclosureIncluded !== false,
      recordingPlanned: Boolean(body.recordingPlanned),
      recordingDisclosureIncluded: Boolean(body.recordingDisclosureIncluded),
      exemptions: userCompliance ? exemptionsFor(userCompliance.enforced, 'voice') : undefined,
    });
    if (!compliance.allowed) {
      await recordAudit(getAuditStore(), {
        organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
        action: 'ai_call.start', resourceType: 'lead', resourceId: leadRef,
        outcome: 'denied', reason: `${compliance.code}: ${compliance.reason}`,
      });
      return res.status(403).json({ error: compliance.reason, code: compliance.code });
    }
  }

  if (userCompliance) {
    await auditComplianceBypass({
      organizationId: dbUser.organizationId, actorUserId: dbUser.id,
      actorEmail: dbUser.email, actorRole: dbUser.role, channel: 'voice',
      resourceId: leadRef,
      flagsUsed: userCompliance.exemptFlags.filter((f) => f.startsWith('call')),
    });
  }
  // Sprint 3 MCA-028: plan-cap check BEFORE dialling (1 call against
  // aiCallsPerMonth; minutes are metered as they become known). Over
  // cap / expired trial / inactive subscription blocks, audited;
  // legacy orgs unlimited.
  const aiCapDecision = await checkUsageCap({
    organizationId: dbUser.organizationId,
    metric: USAGE_METRICS.AI_CALL_MINUTE,
    units: 1,
    actor: auditActorFromRequest(req),
  });
  if (!aiCapDecision.allowed) {
    await recordAudit(getAuditStore(), {
      organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
      action: 'ai_call.start', resourceType: 'lead', resourceId: leadRef,
      outcome: 'denied', reason: `${aiCapDecision.code}: ${aiCapDecision.reason}`,
    });
    return res.status(402).json({
      error: aiCapDecision.reason,
      code: aiCapDecision.code,
      usage: {
        metric: aiCapDecision.metric,
        used: aiCapDecision.used,
        cap: aiCapDecision.cap,
        remaining: aiCapDecision.remaining,
        periodKey: aiCapDecision.periodKey,
        planId: aiCapDecision.planId,
      },
    });
  }

  // Sprint 2 MCA-017: DB-backed attempt reservation BEFORE dialling.
  // Survives serverless instance churn; the in-memory guard below remains
  // as a same-instance fast path.
  const dialPhoneE164 = normalizePhoneToE164(String(body.leadPhone)) || String(body.leadPhone);
  let attemptId: number | null = null;
  try {
    const blocking = await findBlockingAiCallAttempt({
      organizationId: dbUser.organizationId, phoneE164: dialPhoneE164,
      windowMs: AI_CALL_GUARD_TTL_MS,
    });
    if (blocking && blocking.idempotencyKey !== idempotencyKey) {
      return res.status(409).json({
        error: 'An AI call for this number is already in progress or its outcome is unconfirmed.',
        code: 'AI_CALL_ALREADY_IN_PROGRESS',
        callControlId: blocking.providerCallId || null,
      });
    }
    const reservation = await reserveAiCallAttempt({
      organizationId: dbUser.organizationId,
      phoneE164: dialPhoneE164,
      idempotencyKey,
      createdByUserId: dbUser.id,
    });
    attemptId = reservation.attempt.id;
    if (reservation.duplicate) {
      if (reservation.attempt.providerCallId) {
        // Idempotent re-meter: covers a first metering failure without
        // double-counting the call.
        await meterAiCall({
          organizationId: dbUser.organizationId,
          callControlId: reservation.attempt.providerCallId,
          actor: auditActorFromRequest(req),
        });
        return res.json({ success: true, callControlId: reservation.attempt.providerCallId, duplicate: true });
      }
      return res.status(409).json({
        error: 'This AI call attempt already exists; not dialling again.',
        code: 'AI_CALL_ALREADY_IN_PROGRESS', callControlId: null,
      });
    }
  } catch (reserveErr: any) {
    // Reservation store unavailable (e.g. migration 0010 not applied yet):
    // fail closed in production, in-memory guard still applies in dev.
    if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({
        error: 'AI call attempt reservation unavailable; not dialling.',
        code: 'AI_CALL_RESERVATION_UNAVAILABLE',
      });
    }
    console.warn('[ai-calls] attempt reservation unavailable (dev):', reserveErr?.message);
  }

  const now = Date.now();
  pruneAiCallGuards(now);
  const guardKey = aiCallGuardKey(dbUser.organizationId, leadRef);
  const existing = aiCallGuards.get(guardKey);
  if (existing) {
    if (existing.idempotencyKey === idempotencyKey && existing.result) {
      // Same attempt retried by the client: return the original outcome, never redial.
      return res.status(existing.result.http).json(existing.result.body);
    }
    return res.status(409).json({
      error: 'An AI call for this lead is already in progress or its outcome is unconfirmed. Wait for it to end before dialling again.',
      code: 'AI_CALL_ALREADY_IN_PROGRESS',
      callControlId: existing.callControlId || null,
    });
  }

  const entry: AiCallGuardEntry = { idempotencyKey, state: 'dialing', startedAt: now };
  aiCallGuards.set(guardKey, entry);

  const { idempotencyKey: _omit, ...dialPayload } = body;
  try {
    const r = await aiBackendFetch('/api/outbound/call', {
      method: 'POST',
      body: JSON.stringify(dialPayload),
    });
    const data: any = await r.json().catch(() => ({}));
    if (r.ok && (data.callControlId || data.call_control_id)) {
      entry.state = 'active';
      entry.callControlId = String(data.callControlId || data.call_control_id);
      entry.result = { http: 200, body: { success: true, callControlId: entry.callControlId } };
      if (attemptId) await updateAiCallAttempt(dbUser.organizationId, attemptId, {
        status: 'IN_PROGRESS', providerCallId: entry.callControlId,
      }).catch(() => null);
      await recordAudit(getAuditStore(), {
        organizationId: dbUser.organizationId, ...auditActorFromRequest(req),
        action: 'ai_call.start', resourceType: 'lead', resourceId: leadRef,
        outcome: 'success', newData: { callControlId: entry.callControlId },
      });
      // MCA-028: meter the confirmed call now with 0 minutes (duration
      // unknown — never invented); completion/status/callback raises
      // the same idempotent record to the real minutes/tokens.
      await meterAiCall({
        organizationId: dbUser.organizationId,
        callControlId: entry.callControlId,
        actor: auditActorFromRequest(req),
      });
      return res.json(entry.result.body);
    }
    if (r.status >= 400 && r.status < 500) {
      // Backend explicitly rejected the dial: no call was placed, guard can clear.
      aiCallGuards.delete(guardKey);
      if (attemptId) await updateAiCallAttempt(dbUser.organizationId, attemptId, {
        status: 'FAILED', lastError: data.error || data.message || `HTTP ${r.status}`,
      }).catch(() => null);
      return res.status(502).json({
        error: data.error || data.message || `AI calling backend rejected the call (${r.status})`,
        code: 'AI_CALL_REJECTED',
      });
    }
    // 5xx or 2xx without a callControlId: the call may have been placed.
    entry.state = 'ambiguous';
    if (attemptId) await updateAiCallAttempt(dbUser.organizationId, attemptId, {
      status: 'UNKNOWN', lastError: `Backend HTTP ${r.status} without callControlId`,
    }).catch(() => null);
    entry.result = {
      http: 502,
      body: {
        error: 'AI call outcome unconfirmed: backend response did not confirm placement. Not retrying automatically to avoid double-dialling.',
        code: 'AI_CALL_AMBIGUOUS',
      },
    };
    return res.status(502).json(entry.result.body);
  } catch (err: any) {
    // Network error / timeout: the request may have reached the backend.
    entry.state = 'ambiguous';
    if (attemptId) await updateAiCallAttempt(dbUser.organizationId, attemptId, {
      status: 'UNKNOWN', lastError: String(err?.message || err),
    }).catch(() => null);
    entry.result = {
      http: 502,
      body: {
        error: `AI call outcome unconfirmed: ${err?.message || err}. Not retrying automatically to avoid double-dialling.`,
        code: 'AI_CALL_AMBIGUOUS',
      },
    };
    return res.status(502).json(entry.result.body);
  }
});

async function aiCallOwnershipAllowed(req: AuthRequest, cid: string): Promise<boolean> {
  const attempt = await findAiCallAttemptByProviderId(cid).catch(() => null);
  if (attempt) return attempt.organizationId === req.dbUser!.organizationId;
  // No reservation record: legacy call. Fail closed in production.
  return process.env.NODE_ENV !== 'production';
}

app.get('/api/ai-calls/:cid/status', requireActiveUser, async (req: AuthRequest, res: express.Response) => {
  if (!(await aiCallOwnershipAllowed(req, String(req.params.cid)))) {
    return res.status(404).json({ error: 'AI call not found', code: 'AI_CALL_NOT_FOUND' });
  }
  if (!resolveAiBackendBase()) {
    return res.status(503).json({ error: 'AI calling backend is not configured', code: 'AI_BACKEND_NOT_CONFIGURED' });
  }
  try {
    const r = await aiBackendFetch(`/api/call/${encodeURIComponent(req.params.cid)}/status`, { method: 'GET' }, 10000);
    const data: any = await r.json().catch(() => ({}));
    const status = String(data.status || '').toLowerCase();
    if (AI_CALL_ENDED_STATUSES.has(status) || data.ended === true) {
      clearAiCallGuardByControlId(req.params.cid);
      await resolveAiCallAttemptsByProviderId(
        req.dbUser!.organizationId, String(req.params.cid), 'COMPLETED'
      ).catch(() => null);
      // MCA-028: raise the call's metered minutes/tokens to whatever
      // the provider actually reported (absent = stays 0, not invented).
      const reported = extractAiCallUsage(data);
      await meterAiCall({
        organizationId: req.dbUser!.organizationId,
        callControlId: String(req.params.cid),
        durationSeconds: reported.durationSeconds,
        tokens: reported.tokens,
        actor: auditActorFromRequest(req),
      });
    }
    return res.status(r.ok ? 200 : r.status).json(data);
  } catch (err: any) {
    return res.status(502).json({ error: `AI call status unavailable: ${err?.message || err}`, code: 'AI_BACKEND_UNREACHABLE' });
  }
});

app.post('/api/ai-calls/:cid/hangup', requireActiveUser, async (req: AuthRequest, res: express.Response) => {
  if (!(await aiCallOwnershipAllowed(req, String(req.params.cid)))) {
    return res.status(404).json({ error: 'AI call not found', code: 'AI_CALL_NOT_FOUND' });
  }
  if (!resolveAiBackendBase()) {
    return res.status(503).json({ error: 'AI calling backend is not configured', code: 'AI_BACKEND_NOT_CONFIGURED' });
  }
  try {
    const r = await aiBackendFetch('/api/hangup', {
      method: 'POST',
      body: JSON.stringify({ callControlId: req.params.cid }),
    }, 10000);
    const data: any = await r.json().catch(() => ({}));
    if (r.ok) {
      clearAiCallGuardByControlId(req.params.cid);
      await resolveAiCallAttemptsByProviderId(
        req.dbUser!.organizationId, String(req.params.cid), 'HUNG_UP'
      ).catch(() => null);
      const reported = extractAiCallUsage(data);
      await meterAiCall({
        organizationId: req.dbUser!.organizationId,
        callControlId: String(req.params.cid),
        durationSeconds: reported.durationSeconds,
        tokens: reported.tokens,
        actor: auditActorFromRequest(req),
      });
    }
    await recordAudit(getAuditStore(), {
      organizationId: req.dbUser!.organizationId, ...auditActorFromRequest(req),
      action: 'ai_call.hangup', resourceType: 'call', resourceId: String(req.params.cid),
      outcome: r.ok ? 'success' : 'error',
      reason: r.ok ? null : `Backend HTTP ${r.status}`,
    });
    return res.status(r.ok ? 200 : r.status).json(data);
  } catch (err: any) {
    return res.status(502).json({ error: `AI call hangup failed: ${err?.message || err}`, code: 'AI_BACKEND_UNREACHABLE' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AI call persistence.
//   POST /api/call-callback            (browser modal)       — no secret
//   POST /api/call-callback/webhook    (Python voice agent)  — requires X-MCA-Secret
//   POST /api/call-callback/recording  (Python voice agent)  — requires X-MCA-Secret
// FIXES vs previous version:
//  * the /webhook route used `app._router.handle` which does not exist in Express 5 -> every agent
//    callback was a 500; both routes now call the same function directly.
//  * idempotent on externalCallId (modal + agent both report the same call -> one row, not two).
//  * 'agreed' / 'audit' no longer move a lead to "Meeting Booked" (a bare "ok" was doing that).
//  * recording links are stored (calls.recording_url) and attached even if they arrive after the call row.
// ─────────────────────────────────────────────────────────────────────────────
const AI_OUTCOME_LABELS: Record<string, string> = {
  hot: 'Hot', qualified: 'Qualified', interested: 'Interested', follow_up: 'Follow-Up',
  callback_requested: 'Callback Requested', video_requested: 'Audit Requested',
  not_interested: 'Not Interested', no_response: 'No Response', voicemail: 'Voicemail',
  no_answer: 'No Answer', unclear: 'Unclear', failed_call: 'Failed Call',
};

function checkAgentSecret(req: express.Request): boolean {
  const expected = process.env.WEBAPP_SECRET;
  const rawProvided = req.headers['x-mca-secret'];
  const provided = Array.isArray(rawProvided) ? rawProvided[0] : rawProvided;
  if (!expected || !provided) return false;
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(String(provided), 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

function stableRecordingUrl(callControlId: string, fallback: string): string {
  const base = process.env.AI_BACKEND_PUBLIC_URL || process.env.VITE_AI_BACKEND_URL || '';
  // Telnyx links expire in ~10 min; this URL asks the voice agent for a fresh one on every play.
  return base && callControlId ? `${base.replace(/\/$/, '')}/api/call/${encodeURIComponent(callControlId)}/recording?redirect=1` : fallback;
}

async function saveAiCall(body: any, callerUser?: ActiveDbUser | null) {
  const {
    leadId, serialNo, leadName, leadPhone, callControlId, turns = [], outcome = 'unclear', outcomeCategory = '',
    evidence = '', auditStatus = '', capturedEmail = '', capturedPhone = '', callbackWhen = '',
    duration = 0, answered, endedAt, agentName = 'Sophia', callObjective = '', primaryCTA = '',
  } = body;
  console.log('[saveAiCall] Processing call callback | leadId:', leadId || null, '| serialNo:', serialNo || null, '| cid:', callControlId || null);
  
  if ((!leadId && !serialNo) || !leadPhone) {
    return { http: 400, body: { error: 'leadId/serialNo and leadPhone are required' } };
  }
  // Simulated calls must never be persisted as real outcomes. The removed
  // browser simulation paths minted IDs with these prefixes.
  if (/^(sophia_call_|bulk_call_)/.test(String(callControlId || ''))) {
    return { http: 400, body: { error: 'Simulated AI call results cannot be saved', code: 'SIMULATED_CALL_REJECTED' } };
  }

  const { db } = await import('./src/db/index.js');
  const { schema } = await import('./src/db/index.js');
  const { markDbLeadContacted } = await import('./src/db/repository.js');
  if (!db) return { http: 200, body: { status: 'skipped', reason: 'no-db' } };
  const { eq, and, gte, sql: sqlExpr } = await import('drizzle-orm');

  let numericLeadId: number | null = null;

  // 1. Prioritize serialNo (database ID)
  if (serialNo) {
    const serialParsed = parseInt(String(serialNo), 10);
    if (!isNaN(serialParsed)) {
      const serialRes = await db.execute(sqlExpr`SELECT id FROM leads WHERE id = ${serialParsed} LIMIT 1`);
      const serialRows = (serialRes.rows ?? []) as Array<{ id: number }>;
      if (serialRows.length > 0) {
        numericLeadId = Number(serialRows[0].id);
        console.log(`[saveAiCall] Matched via serialNo: ${serialNo} -> id: ${numericLeadId}`);
      }
    }
  }

  // 2. Fallback to leadId (text field)
  if (!numericLeadId && leadId) {
    try {
      const cleanLeadId = String(leadId).replace(/^MCA-/, '');
      const leadRes = await db.execute(sqlExpr`
        SELECT id FROM leads 
        WHERE lead_id = ${String(leadId)} 
        OR lead_id = ${cleanLeadId}
        OR id::text = ${String(leadId)} 
        OR id::text = ${cleanLeadId}
        OR business_name ILIKE ${String(leadId)} 
        LIMIT 1
      `);
      const leadRows = (leadRes.rows ?? []) as Array<{ id: number }>;
      console.log(`[saveAiCall] Database lookup for leadId "${leadId}" (clean: ${cleanLeadId}) returned:`, JSON.stringify(leadRows));
      if (leadRows.length > 0) numericLeadId = Number(leadRows[0].id);
    } catch (err) {
      console.error(`[saveAiCall] Database query error for leadId "${leadId}":`, err);
    }
  }

  // 3. Fallback to Phone
  if (!numericLeadId && leadPhone) {
    try {
      const phoneRes = await db.execute(sqlExpr`SELECT id FROM leads WHERE phone = ${leadPhone} OR phone_e164 = ${leadPhone} LIMIT 1`);
      const phoneRows = (phoneRes.rows ?? []) as Array<{ id: number }>;
      console.log(`[saveAiCall] Fallback phone lookup for "${leadPhone}" returned:`, JSON.stringify(phoneRows));
      if (phoneRows.length > 0) numericLeadId = Number(phoneRows[0].id);
    } catch (e) {
      console.error('[saveAiCall] Fallback phone lookup failed:', e);
    }
  }

  // 4. Fallback to Business Name
  if (!numericLeadId && leadName) {
    try {
      const nameRes = await db.execute(sqlExpr`SELECT id FROM leads WHERE business_name ILIKE ${leadName} LIMIT 1`);
      const nameRows = (nameRes.rows ?? []) as Array<{ id: number }>;
      console.log(`[saveAiCall] Fallback name lookup for "${leadName}" returned:`, JSON.stringify(nameRows));
      if (nameRows.length > 0) numericLeadId = Number(nameRows[0].id);
    } catch (e) {
      console.error('[saveAiCall] Fallback name lookup failed:', e);
    }
  }

  if (!numericLeadId) return { http: 200, body: { status: 'skipped', reason: 'lead-not-found' } };

  const leadOrgRows = await db
    .select({ organizationId: schema.leads.organizationId })
    .from(schema.leads)
    .where(eq(schema.leads.id, numericLeadId))
    .limit(1)
    .catch(() => [] as Array<{ organizationId: number }>);
  const leadOrganizationId = Number(leadOrgRows[0]?.organizationId ?? callerUser?.organizationId ?? 1);

  if (callerUser) {
    const matchedLead = await getDbLeadById(numericLeadId).catch(() => null);
    if (!matchedLead || !canUserAccessLead(callerUser, matchedLead)) {
      return { http: 403, body: { error: 'Forbidden: You do not have access to this lead' } };
    }
  }

  const t = (turns as Array<{ role: string; content: string }>);
  const fullTranscript = t.map(x => `${x.role === 'assistant' ? agentName : 'Prospect'}: ${x.content}`).join('\n');
  const cat = String(outcomeCategory || outcome || 'unclear').toLowerCase();
  const label = AI_OUTCOME_LABELS[cat] || String(outcome);
  const nextSteps = [
    auditStatus ? `Audit: ${auditStatus}` : '',
    capturedEmail ? `Email: ${capturedEmail}` : '',
    capturedPhone ? `Phone: ${capturedPhone}` : '',
    callbackWhen ? `Callback: ${callbackWhen}` : '',
  ].filter(Boolean).join(' | ') || primaryCTA || 'No action required';
  const aiSummary = `Outcome: ${label}${evidence ? ` (${evidence})` : ''}. ${t.filter(x => x.role === 'assistant').length} Sophia turns.`
    + (callObjective ? ` Objective: ${callObjective}.` : '');
  const status = cat === 'failed_call' || cat === 'no_answer' ? 'Failed' : 'Completed';
  const endedDate = endedAt ? new Date(endedAt) : new Date();
  const dur = Math.round(Number(duration) || 0);

  // MCA-028: meter the completed call (minutes from the reported
  // duration, tokens only if the provider reported usage). Only with a
  // real callControlId — a CID-less save is not proven provider usage
  // and keying it differently would double-count when the agent's
  // CID-bearing callback lands. Idempotent per callControlId, so the
  // browser + agent double-report collapses to one record.
  const meterCompletedAiCall = async (cid: string | null | undefined) => {
    if (!cid) return;
    const reported = extractAiCallUsage(body);
    await meterAiCall({
      organizationId: leadOrganizationId,
      callControlId: String(cid),
      durationSeconds: dur > 0 ? dur : reported.durationSeconds,
      tokens: reported.tokens,
    });
  };

  // ── idempotent: one row per Telnyx call ──
  let callRow: any = null;
  if (callControlId) {
    const existing = await db.select().from(schema.calls).where(eq(schema.calls.externalCallId, callControlId)).limit(1);
    callRow = existing[0] || null;
  }
  
  if (!callRow && numericLeadId && leadPhone) {
    // Deduplicate: if a call to this lead from this phone exists within the last 5 minutes,
    // treat it as the same call (browser posted before agent posted with CID)
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
    const recentCalls = await db.select()
      .from(schema.calls)
      .where(
        and(
          eq(schema.calls.leadId, numericLeadId),
          eq(schema.calls.phone, leadPhone),
          gte(schema.calls.startedAt, fiveMinAgo)
        )
      )
      .limit(1);
    if (recentCalls.length > 0) {
      callRow = recentCalls[0];
      console.log('[saveAiCall] Dedup match by lead+phone+time | existing callId:', callRow.id);
    }
  }
  if (callRow) {
    // The agent's record (real duration, evidence-based outcome) wins over the browser's timer; never shrink a transcript.
    const fromAgent = body.hangupReason !== undefined || body.outcomeCategory !== undefined;
    const patch: any = {};
    if (fromAgent) Object.assign(patch, { callOutcome: label, aiSummary, status, durationSeconds: dur, endedAt: endedDate });
    if (callControlId && !callRow.externalCallId) Object.assign(patch, { externalCallId: callControlId });
    if (fullTranscript.length > (callRow.transcript || '').length) Object.assign(patch, { transcript: fullTranscript, transcriptStatus: 'COMPLETED' });
    if (Object.keys(patch).length) await db.update(schema.calls).set(patch).where(eq(schema.calls.id, callRow.id));
    
    // Log activity on update
    if (fromAgent) {
      try {
        await db.insert(schema.activities).values({
          organizationId: leadOrganizationId,
          leadId: numericLeadId,
          activityType: 'ai_call_made',
          title: `AI Call Update — ${label}`,
          description: aiSummary,
          metadata: {
            callId: callRow.id,
            call_outcome: label,
            duration: dur,
            outcome_category: cat,
            agent: agentName,
            publicLeadId: leadId, // Add this
          },
          createdAt: endedDate,
        });
      } catch (actErr: any) {
        console.warn('[saveAiCall] Activity insert (update) skipped:', actErr?.message);
      }
    }
    
    if (numericLeadId && cat !== 'failed_call') {
      await markDbLeadContacted(numericLeadId, { channel: 'Call', reason: `AI outbound call update — outcome: ${label}` }).catch((e: any) => console.warn('[saveAiCall] markDbLeadContacted (update) failed:', e?.message));
    }
    await meterCompletedAiCall(callControlId || callRow.externalCallId);
    return { http: 200, body: { status: 'updated', callId: callRow.id, leadId: numericLeadId } };
  }

  console.log('[saveAiCall] Inserting call row | externalCallId:', callControlId, '| leadId:', numericLeadId);
  const [created] = await db.insert(schema.calls).values({
    organizationId: leadOrganizationId,
    leadId: numericLeadId, phone: leadPhone, contactPhone: leadPhone, direction: 'Outbound',
    provider: callControlId ? 'Telnyx-Sophia' : 'Sophia-Simulation', externalCallId: callControlId || null,
    status, durationSeconds: dur, transcript: fullTranscript || null,
    transcriptStatus: fullTranscript ? 'COMPLETED' : 'NONE', aiSummary, callOutcome: label,
    startedAt: new Date(endedDate.getTime() - dur * 1000), endedAt: endedDate,
  }).returning();
  callRow = created;
  console.log('[saveAiCall] Call row saved | id:', callRow?.id, '| externalCallId:', callControlId);

  if (callRow && t.length > 0) {
    await db.insert(schema.callTranscripts).values(t.map((x, i) => ({
      organizationId: leadOrganizationId,
      callId: callRow.id, speaker: x.role === 'assistant' ? `${agentName} (AI)` : 'Contractor',
      text: x.content, timestampSeconds: String(i * 15), confidence: '0.95',
    })));
  }
  if (callRow) {
    try {
      await db.insert(schema.callSummaries).values({
        organizationId: leadOrganizationId,
        callId: callRow.id, agentId: 'sophia', summary: aiSummary, outcome: label,
        sentiment: ['hot', 'qualified', 'interested', 'video_requested'].includes(cat) ? 'POSITIVE' : 'NEUTRAL',
        nextSteps, followUpDate: callbackWhen || null,
      });
      
      // Automatic pipeline advancement: New Lead -> Contacted
      const leadResult = await db.select({ stage: schema.leads.leadStatus }).from(schema.leads).where(eq(schema.leads.id, numericLeadId));
      if (leadResult.length > 0 && leadResult[0].stage === 'New Lead') {
        await db.update(schema.leads).set({ leadStatus: 'Contacted', updatedAt: new Date() }).where(eq(schema.leads.id, numericLeadId));
        await db.insert(schema.activities).values({
          organizationId: leadOrganizationId,
          leadId: numericLeadId,
          activityType: 'pipeline_stage_changed',
          title: 'Stage Changed to Contacted',
          description: 'Automatically advanced from New Lead to Contacted following a successful phone connection.',
          metadata: { previous_stage: 'New Lead', new_stage: 'Contacted', reason: `Call connected with outcome: ${outcome}` },
        });
        console.log(`[saveAiCall] Automatically advanced lead ${numericLeadId} to Contacted.`);
      }
      
      // Log the call completion activity
      try {
        await db.insert(schema.activities).values({
          organizationId: leadOrganizationId,
          leadId: numericLeadId,
          activityType: 'ai_call_made',
          title: `AI Call — ${label}`,
          description: aiSummary,
          metadata: {
            callId: callRow.id,
            call_outcome: label,
            duration: dur,
            outcome_category: cat,
            agent: agentName,
            publicLeadId: leadId, // Add this
          },
        });
      } catch (actErr: any) {
        console.warn('[saveAiCall] Activity insert skipped:', actErr?.message);
      }
    } catch (e) { console.warn('[call-callback] callSummaries/stage/activity update failed:', e); }
    // Only an explicit meeting moves the pipeline. Audit/video requests are follow-up tasks, not meetings.
    if (/\b(meeting|appointment)\b/i.test(`${outcome} ${label}`) && !/not/i.test(label)) {
      try { await db.execute(sqlExpr`UPDATE leads SET pipeline_stage = 'Meeting Booked' WHERE id = ${numericLeadId}`); } catch { /* non-fatal */ }
    }
  }
  
  if (numericLeadId && cat !== 'failed_call') {
    await markDbLeadContacted(numericLeadId, { channel: 'Call', reason: `AI outbound call — outcome: ${label}` }).catch((e: any) => console.warn('[saveAiCall] markDbLeadContacted failed:', e?.message));
  }
  await meterCompletedAiCall(callControlId);

  return { http: 200, body: { status: 'saved', callId: callRow?.id, transcriptTurns: t.length, leadId: numericLeadId } };
}

// GET /api/calls — returns tenant- and RBAC-scoped call history for the CallsView page
app.get('/api/calls', requireActiveUser, async (req: AuthRequest, res: express.Response) => {
  try {
    const dbUser = req.dbUser!;
    const { db } = await import('./src/db/index.js');
    const { schema } = await import('./src/db/index.js');
    if (!db) return res.json({ calls: [] });

    const { desc, eq, and, sql: sqlExpr } = await import('drizzle-orm');

    const filters = [
      sqlExpr`COALESCE(${schema.leads.organizationId}, 1) = ${dbUser.organizationId ?? 1}`,
      sqlExpr`${schema.leads.deletedAt} IS NULL`,
    ];
    if (isRestrictedSalesRole(dbUser.role)) {
      filters.push(eq(schema.leads.assignedUserId, dbUser.id));
    }

    const rows = await db
      .select({
        call: schema.calls,
        leadBusinessName: schema.leads.businessName,
        leadContactName: schema.leads.contactName,
        publicLeadId: schema.leads.leadId,
      })
      .from(schema.calls)
      .innerJoin(schema.leads, eq(schema.calls.leadId, schema.leads.id))
      .where(and(...filters))
      .orderBy(desc(schema.calls.startedAt))
      .limit(200);

    // Shape each row into the CallRecord format the frontend expects
    const calls = rows.map(({ call: r, leadBusinessName, leadContactName, publicLeadId }: any) => ({
      call_id: r.externalCallId || String(r.id),
      business_name: leadBusinessName || r.leadName || '',
      contact_name: leadContactName || r.contactName || '',
      phone_number: r.phone || r.contactPhone || '',
      direction: (r.direction || 'Outbound') as 'Inbound' | 'Outbound',
      call_type: 'AI Call' as const,
      status: r.status || 'Completed',
      duration: r.durationSeconds || 0,
      outcome: r.callOutcome || r.outcome || 'Unknown',
      notes: r.aiSummary || '',
      next_action: '',
      date: r.startedAt ? new Date(r.startedAt).toISOString() : new Date().toISOString(),
      transcript: r.transcript || '',
      ai_agent: 'Sophia',
      ai_provider: 'Telnyx-Sophia',
      recording_url: r.recordingUrl || '',
      lead_id: publicLeadId || (r.leadId ? String(r.leadId) : ''),
    }));

    return res.json({ calls });
  } catch (error: any) {
    console.error('[GET /api/calls] Error:', error);
    return res.status(500).json({ error: error.message, calls: [] });
  }
});

app.post('/api/call-callback', requireActiveUser, async (req: AuthRequest, res: express.Response) => {
  try {
    const r = await saveAiCall(req.body || {}, req.dbUser!);
    return res.status(r.http).json(r.body);
  } catch (error: any) {
    console.error('[call-callback] Error:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// Python voice agent posts here when a call ends (WEBAPP_CALLBACK_URL). Secret is enforced.
app.post('/api/call-callback/webhook', async (req: express.Request, res: express.Response) => {
  if (!checkAgentSecret(req)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const b = req.body || {};
    // accept the legacy snake_case shape too
    b.callControlId = b.callControlId || b.call_control_id;
    b.leadId = b.leadId || b.lead_id;
    b.turns = b.turns || b.transcript_turns;
    b.outcome = b.outcome || b.call_outcome;
    b.duration = b.duration ?? b.duration_seconds;
    const r = await runWithServiceContext(() => saveAiCall(b));
    return res.status(r.http).json(r.body);
  } catch (error: any) {
    console.error('[call-callback/webhook] Error:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// Recording link from the voice agent (arrives AFTER hangup). 503 => agent retries (call row not saved yet).
app.post('/api/call-callback/recording', async (req: express.Request, res: express.Response) => {
  if (!checkAgentSecret(req)) return res.status(401).json({ error: 'Unauthorized' });
  return runWithServiceContext(async () => {
  try {
    const { callControlId, callSessionId, callLegId, recordingUrl = '' } = req.body || {};
    const cid = callControlId || '';
    const sid = callSessionId || '';
    const legId = callLegId || '';

    if (!cid && !sid && !legId) return res.status(400).json({ error: 'identifier required' });

    const { db } = await import('./src/db/index.js');
    const { schema } = await import('./src/db/index.js');
    if (!db) {
      return res.json({ status: 'skipped', reason: 'no-db' });
    }
    const { eq, or } = await import('drizzle-orm');

    const identifiers = [cid, sid, legId].filter(Boolean);
    const existing = await db
      .select({ id: schema.calls.id })
      .from(schema.calls)
      .where(identifiers.length === 1
        ? eq(schema.calls.externalCallId, identifiers[0])
        : or(...identifiers.map((id) => eq(schema.calls.externalCallId, id))))
      .limit(1);

    if (existing.length === 0) {
      return res.status(503).json({ error: 'call-not-saved-yet' });
    }
    await db
      .update(schema.calls)
      .set({ recordingUrl: stableRecordingUrl(cid || sid || legId, recordingUrl) })
      .where(eq(schema.calls.id, existing[0].id));
    return res.json({ status: 'attached', callId: existing[0].id });
  } catch (error: any) {
    console.error('[call-callback/recording] Error:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
  });
});

// Ensure unknown /api/* routes return JSON 404 instead of falling through to SPA HTML
app.use('/api', (req, res) => {
  res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl}` });
});

// Ensure unhandled errors on /api/* routes always return JSON instead of HTML error pages
app.use('/api', (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const status = Number(err?.status || err?.statusCode) || 500;
  return res.status(status).json({
    success: false,
    error: err?.message || 'Internal server error',
  });
});

// Start Server (only when server.ts / dist/server.mjs is invoked directly outside Vercel/tests)
const isDirectEntry =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  (() => {
    try {
      const resolvedArgv = path.resolve(process.argv[1]);
      if (import.meta.url === pathToFileURL(resolvedArgv).href) return true;
      const realArgv = fs.realpathSync(resolvedArgv);
      return import.meta.url === pathToFileURL(realArgv).href;
    } catch {
      return false;
    }
  })();

if (
  isDirectEntry &&
  !process.env.VERCEL &&
  !process.env.VERCEL_ENV &&
  !process.env.NODE_TEST_CONTEXT
) {
  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.join(distDir, 'index.html');
  if (fs.existsSync(distIndex)) {
    app.use(express.static(distDir));
    app.get(/^(?!\/(?:api|webhooks|assets)(?:\/|$)).*/, (_req, res) => {
      res.sendFile(distIndex);
    });
  }

  const listenPort = Number(process.env.PORT || PORT || 3000);
  app.listen(listenPort, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${listenPort}`);
    initDatabaseDefaults().catch((err) => {
      console.error('[Cloud SQL Initializer Warning]:', err);
    });
    const autoArchiveTimer = setInterval(() => {
      import('./src/db/repository.js')
        .then(({ runAutoArchiveNoReplySmsIfDue }) =>
          runWithServiceContext(() => runAutoArchiveNoReplySmsIfDue())
        )
        .catch((err) => {
          console.warn('[Auto-Archive SMS Timer Warning]:', err?.message);
        });
    }, 15 * 60 * 1000);
    if (typeof autoArchiveTimer.unref === 'function') {
      autoArchiveTimer.unref();
    }
  });
}

