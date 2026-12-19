import express, { Response } from 'express';
import {
  AuthRequest,
  requireActiveUser,
  requirePermission,
} from '../middleware/auth.js';
import {
  getDbWebhookEvents,
  getDbAutomationRuns,
  recordDbWebhookEvent,
  recordDbInboundSms,
  recordDbAutomationRun,
  getDbSystemHealth,
  getDbLeadById,
} from '../db/repository.js';
import { processTelnyxVoiceWebhookPayload } from '../services/telnyxVoiceWebhook.js';
import {
  getAuthoritativeFromNumber,
  getAuthoritativeVoiceApiAppId,
  getAuthoritativeMessagingProfileId,
} from '../config/telnyxConfig.js';
import { isPrivateOrRestrictedHostname } from '../utils/smsMedia.js';

const router = express.Router();

// MCA-053: integrations.manage = director / sales manager / operations
// analyst (the previous INTEGRATION_ADMIN_ROLES set). Webhook
// simulation stays director-only via settings.manage.
const integrationAdmins = requirePermission('integrations.manage');

router.get(
  '/integrations/status',
  requireActiveUser,
  integrationAdmins,
  async (_req: AuthRequest, res: Response) => {
    try {
      const health = await getDbSystemHealth();
      const hasGemini = Boolean(
        process.env.GEMINI_API_KEY ||
          process.env.GEMINI_API ||
          process.env.GOOGLE_API_KEY ||
          process.env.GOOGLE_GENERATIVE_AI_KEY
      );
      const hasTelnyx = Boolean(process.env.TELNYX_API_KEY?.trim());
      const hasN8n = Boolean(process.env.N8N_WEBHOOK_URL?.trim());
      const hasGmail = Boolean(process.env.GMAIL_CLIENT_ID?.trim() && process.env.GMAIL_REFRESH_TOKEN?.trim());
      const fromNumber = getAuthoritativeFromNumber();
      const hasVoiceApp = Boolean(getAuthoritativeVoiceApiAppId());
      const hasMsgProfile = Boolean(getAuthoritativeMessagingProfileId());

      return res.json({
        success: true,
        timestamp: new Date().toISOString(),
        integrations: {
          gemini: {
            name: 'Google Gemini AI',
            category: 'AI Assistant & LLM Reasoning',
            status: hasGemini ? 'CONNECTED' : 'CONFIGURING',
            isLive: hasGemini,
            models: ['gemini-2.5-flash', 'gemini-3.1-flash-lite'],
          },
          cloudSql: {
            name: 'Neon PostgreSQL',
            category: 'Central Relational Database',
            status: health.services.cloudSqlPostgres?.status === 'CONNECTED' ? 'CONNECTED' : 'DEGRADED',
            isLive: health.services.cloudSqlPostgres?.status === 'CONNECTED',
            latencyMs: health.services.cloudSqlPostgres?.latencyMs,
            engine: 'PostgreSQL',
          },
          telnyxVoice: {
            name: 'Telnyx Voice & Call Control',
            category: 'Outbound & Inbound SIP Dialer',
            status: hasTelnyx && hasVoiceApp ? 'CONNECTED' : 'CONFIGURING',
            isLive: hasTelnyx && hasVoiceApp,
            fromNumber,
            features: ['Call Control v2', 'Signed Webhook Call Events', 'WebRTC Token Auth'],
          },
          telnyxSms: {
            name: 'Telnyx SMS',
            category: 'Two-Way SMS Messaging',
            status: hasTelnyx && hasMsgProfile ? 'CONNECTED' : 'CONFIGURING',
            isLive: hasTelnyx && hasMsgProfile,
            fromNumber,
            features: ['Signed Inbound SMS Webhook', 'Sophia Automated Intent Classifier'],
          },
          gmail: {
            name: 'Gmail & Google Workspace',
            category: 'Direct CRM Email Outreach',
            status: hasGmail ? 'CONNECTED' : 'CONFIGURING',
            isLive: hasGmail,
            features: ['Draft Generation', 'Gmail Compose Handoff'],
          },
          n8n: {
            name: 'n8n Automation Engine',
            category: 'Decoupled Workflow Orchestration',
            status: hasN8n ? 'CONNECTED' : 'CONFIGURING',
            isLive: hasN8n,
            features: ['Lead Enrichment Flow', 'Outreach Cadence Trigger'],
          },
          googleMaps: {
            name: 'Google Maps & Local Search',
            category: 'GMB & Map Pack Geocoding',
            status: process.env.GOOGLE_MAPS_API_KEY ? 'CONNECTED' : 'CONFIGURING',
            isLive: Boolean(process.env.GOOGLE_MAPS_API_KEY),
            mode: process.env.GOOGLE_MAPS_API_KEY ? 'Live API' : 'Standby',
          },
        },
        dbRecords: [],
      });
    } catch (err: any) {
      console.error('Failed to fetch integration status:', err?.message || err);
      return res.status(500).json({ error: 'Failed to inspect integration status' });
    }
  }
);

router.post(
  '/integrations/test/:service',
  requireActiveUser,
  integrationAdmins,
  async (req: AuthRequest, res: Response) => {
    const service = String(req.params.service || '').trim().toLowerCase();
    const started = Date.now();
    try {
      if (service === 'cloudsql' || service === 'database' || service === 'postgres') {
        const health = await getDbSystemHealth();
        const connected = health.services.cloudSqlPostgres?.status === 'CONNECTED';
        return res.json({
          success: connected,
          service,
          latencyMs: Date.now() - started,
          message: connected ? 'Database connection healthy' : 'Database connection unavailable',
        });
      }

      if (service === 'gemini') {
        const configured = Boolean(
          process.env.GEMINI_API_KEY ||
            process.env.GEMINI_API ||
            process.env.GOOGLE_API_KEY ||
            process.env.GOOGLE_GENERATIVE_AI_KEY
        );
        return res.json({
          success: configured,
          service,
          latencyMs: Date.now() - started,
          message: configured ? 'Gemini API credentials present on server' : 'Gemini API key is not configured',
        });
      }

      if (service === 'telnyxvoice' || service === 'telnyxsms' || service === 'telnyx') {
        const configured = Boolean(process.env.TELNYX_API_KEY?.trim());
        const webhookKeyConfigured = Boolean(
          process.env.TELNYX_PUBLIC_KEY?.trim() || process.env.TELNYX_WEBHOOK_PUBLIC_KEY?.trim()
        );
        return res.json({
          success: configured,
          service,
          latencyMs: Date.now() - started,
          message: configured
            ? webhookKeyConfigured
              ? 'Telnyx API credentials and webhook signing key configured'
              : 'Telnyx API credentials configured (TELNYX_PUBLIC_KEY missing for webhooks)'
            : 'Telnyx API key is not configured',
        });
      }

      if (service === 'n8n') {
        const configured = Boolean(process.env.N8N_WEBHOOK_URL?.trim());
        return res.json({
          success: configured,
          service,
          latencyMs: Date.now() - started,
          message: configured ? 'n8n webhook target configured' : 'N8N_WEBHOOK_URL is not configured',
        });
      }

      return res.json({
        success: true,
        service,
        latencyMs: Date.now() - started,
        message: 'Integration check completed',
      });
    } catch (err: any) {
      console.error('Integration test failed:', err?.message || err);
      return res.status(500).json({
        success: false,
        service,
        message: 'Integration diagnostic check failed',
      });
    }
  }
);

router.get(
  '/integrations/webhooks/history',
  requireActiveUser,
  integrationAdmins,
  async (req: AuthRequest, res: Response) => {
    try {
      const rawLimit = Number(req.query.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 1000) : 250;
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : undefined;
      const provider = typeof req.query.provider === 'string' ? req.query.provider.trim() : undefined;
      const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 200) : undefined;
      const events = await getDbWebhookEvents({ limit, status, provider, search });
      return res.json({ events, totalReturned: events.length, limit });
    } catch (err: any) {
      console.error('Failed to fetch webhook events:', err?.message || err);
      return res.status(500).json({ error: 'Failed to fetch webhook events' });
    }
  }
);

router.get(
  '/integrations/n8n/runs',
  requireActiveUser,
  integrationAdmins,
  async (_req: AuthRequest, res: Response) => {
    try {
      const runs = await getDbAutomationRuns();
      return res.json({ runs });
    } catch (err: any) {
      console.error('Failed to fetch automation runs:', err?.message || err);
      return res.status(500).json({ error: 'Failed to fetch automation runs' });
    }
  }
);

router.post(
  '/integrations/n8n/trigger',
  requireActiveUser,
  integrationAdmins,
  async (req: AuthRequest, res: Response) => {
    try {
      const dbUser = req.dbUser!;
      const workflowName = String(req.body?.workflowName || 'Custom Workflow').trim().slice(0, 160);
      const leadIdRaw = req.body?.leadId;
      let leadOrgOk = true;
      if (leadIdRaw !== undefined && leadIdRaw !== null && String(leadIdRaw).trim() !== '') {
        const lead = await getDbLeadById(String(leadIdRaw));
        if (!lead) {
          return res.status(404).json({ error: 'Lead not found' });
        }
        if (Number(lead.organizationId ?? 1) !== Number(dbUser.organizationId ?? 1)) {
          leadOrgOk = false;
        }
      }
      if (!leadOrgOk) {
        return res.status(403).json({ error: 'Forbidden: Cross-organization workflow trigger denied' });
      }

      const n8nUrlRaw = (process.env.N8N_WEBHOOK_URL || '').trim();
      let deliveryStatus = 'Logged (No N8N_WEBHOOK_URL configured)';
      if (n8nUrlRaw) {
        let parsed: URL;
        try {
          parsed = new URL(n8nUrlRaw);
        } catch {
          return res.status(400).json({ error: 'Invalid N8N_WEBHOOK_URL configuration' });
        }
        if (
          (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
          isPrivateOrRestrictedHostname(parsed.hostname)
        ) {
          return res.status(400).json({ error: 'Blocked restricted N8N_WEBHOOK_URL host' });
        }
        const upstream = await fetch(parsed.toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            workflowName,
            leadId: leadIdRaw ?? null,
            triggeredBy: dbUser.email,
            organizationId: dbUser.organizationId,
            payload: req.body?.payload || {},
          }),
          signal: AbortSignal.timeout(8000),
        });
        deliveryStatus = upstream.ok ? 'Dispatched' : `Upstream HTTP ${upstream.status}`;
      }

      const run = await recordDbAutomationRun({
        workflowName,
        workflowProvider: 'n8n',
        relatedEntityType: leadIdRaw ? 'lead' : 'agency',
        relatedEntityId: leadIdRaw ? String(leadIdRaw) : String(dbUser.organizationId),
        status: deliveryStatus,
      });

      return res.json({ success: true, status: deliveryStatus, run });
    } catch (err: any) {
      console.error('Failed to trigger n8n workflow:', err?.message || err);
      return res.status(500).json({ error: 'Failed to trigger automation workflow' });
    }
  }
);

router.post(
  '/integrations/webhooks/simulate-sms',
  requireActiveUser,
  requirePermission('settings.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const fromPhone = String(req.body?.fromPhone || req.body?.from || '').trim();
      const messageText = String(req.body?.messageText || req.body?.text || '').trim();
      if (!fromPhone || !messageText) {
        return res.status(400).json({ error: 'fromPhone and messageText are required' });
      }

      const simId = `sms_sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const toPhone = String(req.body?.toPhone || getAuthoritativeFromNumber()).trim();

      const eventLog = await recordDbWebhookEvent({
        provider: 'telnyx_sms_simulator',
        eventType: 'message.received',
        externalEventId: simId,
        payloadReference: { from: fromPhone, to: toPhone, text: messageText.slice(0, 160), simulatedBy: req.dbUser!.email },
        processingStatus: 'Received',
      });

      const recorded = await recordDbInboundSms({
        phone: fromPhone,
        message: messageText,
        externalMessageId: simId,
      });

      return res.json({
        success: true,
        simulated: true,
        eventId: simId,
        duplicate: recorded.duplicate,
        leadId: recorded.lead?.id ?? null,
        webhookEvent: eventLog.event ?? null,
      });
    } catch (err: any) {
      console.error('Simulate SMS webhook error:', err?.message || err);
      return res.status(500).json({ error: 'Failed to simulate inbound SMS webhook' });
    }
  }
);

router.post(
  '/integrations/webhooks/simulate-voice',
  requireActiveUser,
  requirePermission('settings.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const eventType = String(req.body?.eventType || 'call.hangup').trim();
      const phone = String(req.body?.phone || '').trim();
      const leadId = req.body?.leadId;
      const durationSeconds = Number(req.body?.durationSeconds || 45);
      const transcript = typeof req.body?.transcript === 'string' ? req.body.transcript : undefined;

      const callControlId = `cctl_sim_${Date.now()}`;
      const clientState = leadId !== undefined && leadId !== null
        ? Buffer.from(JSON.stringify({ leadId }), 'utf8').toString('base64')
        : undefined;

      const result = await processTelnyxVoiceWebhookPayload({
        data: {
          event_type: eventType,
          id: `call_wh_sim_${Date.now()}`,
          payload: {
            call_control_id: callControlId,
            client_state: clientState,
            to: phone,
            from: getAuthoritativeFromNumber(),
            duration_seconds: Number.isFinite(durationSeconds) ? durationSeconds : 45,
            hangup_cause: 'NORMAL_CLEARING',
            transcript,
          },
        },
      });

      return res.json({
        success: true,
        simulated: true,
        ...result,
      });
    } catch (err: any) {
      console.error('Simulate voice webhook error:', err?.message || err);
      return res.status(500).json({ error: 'Failed to simulate Telnyx voice webhook' });
    }
  }
);

export { router as integrationRoutes };
