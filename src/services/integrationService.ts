/**
 * Phase 5C: Real Integrations & System Activation Client Service
 * Connects frontend views with backend integration endpoints, webhook listeners,
 * and external service diagnostics.
 */

import { getAuthoritativeFromNumber } from '../config/telnyxConfig';
import { authFetch } from '../lib/authHeaders';

export interface IntegrationItem {
  name: string;
  category: string;
  status: 'CONNECTED' | 'CONFIGURING' | 'DEGRADED' | 'TEST_MODE' | 'NEEDS_CONNECTION_ID' | 'NEEDS_FROM_NUMBER' | 'NEEDS_AUTHORIZATION' | 'READY_WITH_DEMO_KEY';
  isLive: boolean;
  latencyMs?: number;
  lastActive?: string;
  configuredKey?: string;
  apiKey?: string;
  connectionId?: string;
  fromNumber?: string;
  clientId?: string;
  hasRefreshToken?: boolean;
  webhookUrl?: string;
  models?: string[];
  features?: string[];
  tier?: string;
  engine?: string;
  region?: string;
  mode?: string;
}

export interface IntegrationsStatusResponse {
  success: boolean;
  timestamp: string;
  integrations: {
    gemini: IntegrationItem;
    cloudSql: IntegrationItem;
    telnyxVoice: IntegrationItem;
    telnyxSms: IntegrationItem;
    gmail: IntegrationItem;
    n8n: IntegrationItem;
    googleMaps: IntegrationItem;
  };
  dbRecords: any[];
}

export interface WebhookEventRecord {
  id: number;
  provider: string;
  eventType: string;
  externalEventId: string;
  payloadReference: any;
  processingStatus: string;
  processedAt: string;
  createdAt: string;
}

export interface AutomationRunRecord {
  id: number;
  workflowName: string;
  workflowProvider: string;
  relatedEntityType?: string;
  relatedEntityId?: string;
  status: string;
  externalRunId?: string;
  startedAt: string;
  completedAt?: string;
  errorSummary?: string;
  createdAt: string;
}

export interface IntegrationTestResult {
  success: boolean;
  latencyMs?: number;
  service: string;
  message: string;
  suggestion?: string;
  details?: any;
  modelUsed?: string;
  response?: string;
  leadsInDb?: number;
  statusCode?: number;
}

/**
 * Fetch live status of all external services and Cloud SQL database
 */
export async function fetchIntegrationsStatus(): Promise<IntegrationsStatusResponse> {
  try {
    const res = await authFetch('/api/integrations/status');
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: Failed to load integration status`);
    }
    return await res.json();
  } catch (err: any) {
    // Honest failure: never fabricate CONNECTED/live status client-side.
    console.warn('Integration status unavailable:', err.message);
    const unavailable = (name: string, category: string): IntegrationItem => ({
      name,
      category,
      status: 'DEGRADED',
      isLive: false,
      mode: 'Status unavailable — server check failed',
    });
    return {
      success: false,
      timestamp: new Date().toISOString(),
      integrations: {
        gemini: unavailable('Google Gemini AI', 'AI Assistant & LLM Reasoning'),
        cloudSql: unavailable('Neon PostgreSQL', 'Central Relational Database'),
        telnyxVoice: unavailable('Telnyx Voice & Call Control', 'Outbound & Inbound SIP Dialer'),
        telnyxSms: unavailable('Telnyx SMS', 'Two-Way SMS Messaging'),
        gmail: unavailable('Gmail & Google Workspace', 'Direct CRM Email Outreach'),
        n8n: unavailable('n8n Automation Engine', 'Decoupled Workflow Orchestration'),
        googleMaps: unavailable('Google Maps & Local Search', 'GMB & Map Pack Geocoding'),
      },
      dbRecords: [],
    };
  }
}

/**
 * Execute real-time connectivity & capability probe for a specific service
 */
export async function testIntegrationConnection(service: string): Promise<IntegrationTestResult> {
  try {
    const res = await authFetch(`/api/integrations/test/${encodeURIComponent(service)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    return await res.json();
  } catch (err: any) {
    return {
      success: false,
      service,
      message: `Network probe failed: ${err.message}`,
    };
  }
}

/**
 * Fetch historical incoming webhook events from Cloud SQL database
 */
export interface FetchWebhookEventsOptions {
  limit?: number;
  status?: string;
  provider?: string;
  search?: string;
}

export async function fetchWebhookEvents(
  options: FetchWebhookEventsOptions = {}
): Promise<WebhookEventRecord[]> {
  try {
    const params = new URLSearchParams();
    params.set('limit', String(options.limit ?? 250));
    if (options.status && options.status !== 'ALL') params.set('status', options.status);
    if (options.provider && options.provider !== 'ALL') params.set('provider', options.provider);
    if (options.search && options.search.trim()) params.set('search', options.search.trim());

    const res = await authFetch(`/api/integrations/webhooks/history?${params.toString()}`);
    if (!res.ok) return [];
    const data = await res.json();
    return data.events || [];
  } catch (err) {
    console.error('Failed to fetch webhook events:', err);
    return [];
  }
}

/**
 * Fetch automation runs executed via n8n from Cloud SQL database
 */
export async function fetchAutomationRuns(): Promise<AutomationRunRecord[]> {
  try {
    const res = await authFetch('/api/integrations/n8n/runs');
    if (!res.ok) return [];
    const data = await res.json();
    return data.runs || [];
  } catch (err) {
    console.error('Failed to fetch automation runs:', err);
    return [];
  }
}

/**
 * Manually trigger an n8n automation workflow
 */
export async function triggerN8nWorkflow(params: {
  workflowName: string;
  leadId?: string | number;
  payload?: any;
}) {
  const res = await authFetch('/api/integrations/n8n/trigger', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return await res.json();
}

/**
 * Simulate an inbound SMS webhook from Telnyx
 */
export async function simulateInboundSmsWebhook(params: {
  fromPhone: string;
  messageText: string;
  leadId?: string | number;
}) {
  const fakeEventId = `sms_sim_${Date.now()}`;
  const payload = {
    data: {
      event_type: 'message.received',
      id: fakeEventId,
      payload: {
        id: fakeEventId,
        from: {
          phone_number: params.fromPhone,
        },
        to: [{ phone_number: getAuthoritativeFromNumber() }],
        text: params.messageText,
        direction: 'inbound',
        received_at: new Date().toISOString(),
      },
    },
  };

  const res = await authFetch('/api/integrations/webhooks/simulate-sms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return await res.json();
}

/**
 * Simulate a Telnyx Call Control webhook event
 */
export async function simulateVoiceWebhook(params: {
  eventType: 'call.initiated' | 'call.answered' | 'call.hangup' | 'call.transcription.saved';
  leadId: string | number;
  phone: string;
  durationSeconds?: number;
  transcript?: string;
}) {
  const callControlId = `cctl_${Date.now()}`;
  const clientState = btoa(JSON.stringify({ leadId: params.leadId }));

  const payload = {
    data: {
      event_type: params.eventType,
      id: `call_wh_${Date.now()}`,
      payload: {
        call_control_id: callControlId,
        client_state: clientState,
        to: params.phone,
        from: getAuthoritativeFromNumber(),
        duration_seconds: params.durationSeconds || 45,
        hangup_cause: 'NORMAL_CLEARING',
        transcript: params.transcript,
      },
    },
  };

  const res = await authFetch('/api/integrations/webhooks/simulate-voice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return await res.json();
}
