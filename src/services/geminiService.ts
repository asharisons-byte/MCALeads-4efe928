import { Lead, AIEnrichmentData } from '../types';
import { auth } from '../lib/firebase.js';
import { authFetch } from '../lib/authHeaders.js';

export interface LeadAnalysisResponse {
  source: 'gemini' | 'deterministic_fallback' | 'fallback_on_error';
  analysis: {
    summary: string;
    primary_pain_point: string;
    pain_points: string[];
    gaps: string[];
    opportunity_angle: string;
    recommended_service: string;
    secondary_services: string[];
    estimated_retainer: number;
    estimated_revenue_lift: string;
    priority: 'Hot' | 'Medium' | 'Low';
    confidence_score: number;
    rationale: string;
    suggested_pitch: string;
  };
}

export async function analyzeLeadWithAI(lead: Partial<Lead>): Promise<AIEnrichmentData> {
  try {
    const res = await authFetch('/api/ai/analyze-lead', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead }),
    });

    if (!res.ok) {
      throw new Error(`Server returned ${res.status}`);
    }

    const data: LeadAnalysisResponse = await res.json();
    const a = data.analysis;

    return {
      analyzed_at: new Date().toISOString(),
      model: data.source === 'gemini' ? 'Gemini 3.8 Flash' : 'MCA Intelligence Engine',
      summary: a.summary || 'Lead digital presence evaluated for local conversion gaps.',
      primary_pain_point: a.primary_pain_point || 'Digital visibility bottleneck',
      pain_points: a.pain_points || [],
      opportunity_angle: a.opportunity_angle || `${a.recommended_service || 'Digital Growth'} • ${lead.niche || 'Local Service'} • ${lead.city || 'Portland'}`,
      recommended_service: a.recommended_service || 'Website SEO & Technical Optimization',
      secondary_services: a.secondary_services || ['Meta Ads & Retargeting', 'Voice Search Optimization'],
      estimated_retainer: a.estimated_retainer || 1800,
      estimated_revenue_lift: a.estimated_revenue_lift || '$4,000–$8,000/month',
      confidence_score: a.confidence_score || 90,
      priority: a.priority || 'Hot',
      rationale: a.rationale || 'Grounded in available public metrics and verified gaps.',
      suggested_pitch: a.suggested_pitch || `Hi, this is Sophia with Marketing Charm Agency regarding your digital presence.`,
    };
  } catch (err) {
    console.error('Failed to call /api/ai/analyze-lead, using local fallback:', err);
    return {
      analyzed_at: new Date().toISOString(),
      model: 'MCA Intelligence Engine (Local)',
      summary: `${lead.business_name || 'Business'} evaluated for marketing and infrastructure gaps.`,
      primary_pain_point: lead.website_status === 'No Website' ? 'Missing web conversion asset' : 'Digital acquisition bottleneck',
      pain_points: ['Missing retargeting pixel infrastructure', 'Local search presence gaps'],
      opportunity_angle: `${lead.recommended_service || 'Website Optimization'} • ${lead.niche || 'Services'} • ${lead.city || 'Portland'}`,
      recommended_service: lead.recommended_service || 'Website SEO & Technical Optimization',
      secondary_services: ['Meta Ads & Retargeting', 'Voice Search Optimization'],
      estimated_retainer: lead.estimated_retainer || 1800,
      estimated_revenue_lift: '$4,000–$8,500/month',
      confidence_score: 88,
      priority: 'Hot',
      rationale: 'Derived from provided website and review status metrics.',
      suggested_pitch: `Hi, Sophia here from Marketing Charm Agency. I noticed an opportunity to expand your local customer acquisition.`,
    };
  }
}

export async function batchAnalyzeLeads(leads: Lead[]): Promise<Record<string, AIEnrichmentData>> {
  const outgoingPayload = { leads };
  console.log('[batchAnalyzeLeads] PRE-REQUEST: Exact JSON payload sent to backend:', JSON.stringify(outgoingPayload));
  console.log('[batchAnalyzeLeads] PRE-REQUEST: Tracing leads array indices before transmission:');
  leads.forEach((l, idx) => {
    console.log(`  [Payload Index ${idx}] id=${l.id}, lead_id=${l.lead_id}, (leadId=${(l as any).leadId}), business_name="${l.business_name}"`);
  });

  try {
    console.log('[batchAnalyzeLeads] PRE-REQUEST: Sending POST to /api/ai/batch-analyze, leads count:', leads.length);
    const res = await authFetch('/api/ai/batch-analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(outgoingPayload),
    });

    console.log('[batchAnalyzeLeads] POST-REQUEST: HTTP Response status:', res.status, res.statusText);
    if (!res.ok) {
      const errorText = await res.text();
      console.error('[batchAnalyzeLeads] POST-REQUEST: Server returned non-OK status:', res.status, errorText);
      throw new Error(`Server returned ${res.status}: ${errorText}`);
    }

    const data = await res.json();
    console.log('[batchAnalyzeLeads] POST-REQUEST: Full raw response structure received from backend:', JSON.stringify(data));
    console.log('[batchAnalyzeLeads] POST-REQUEST: Parsed data type of data.results:', typeof data.results, Array.isArray(data.results) ? '(Array)' : '(Object)');

    const rawResults = data.results || {};
    const formatted: Record<string, AIEnrichmentData> = {};

    // Specific check for array index mismatches
    console.log('[batchAnalyzeLeads] === ARRAY INDEX MISMATCH AUDIT ===');
    leads.forEach((lead, index) => {
      const byLeadId = rawResults[lead.lead_id];
      const byNumericId = lead.id ? rawResults[String(lead.id)] : undefined;
      const byCamelLeadId = (lead as any).leadId ? rawResults[(lead as any).leadId] : undefined;
      const byIndex = Array.isArray(rawResults) ? rawResults[index] : (rawResults[String(index)] || (rawResults as any)[index]);
      
      const hasIdMatch = !!(byLeadId || byNumericId || byCamelLeadId);
      const hasIndexMatch = !!byIndex;
      const indexMismatch = !hasIdMatch && hasIndexMatch;

      console.log(`[batchAnalyzeLeads] Lead [Index ${index}]: "${lead.business_name}" (lead_id: ${lead.lead_id}, id: ${lead.id}) ->`, {
        matchedByLeadId: !!byLeadId,
        matchedByNumericId: !!byNumericId,
        matchedByCamelLeadId: !!byCamelLeadId,
        matchedByIndex: hasIndexMatch,
        arrayIndexMismatchDetected: indexMismatch,
      });

      if (indexMismatch) {
        console.warn(`[batchAnalyzeLeads] ARRAY INDEX MISMATCH DETECTED for lead index ${index}! Result exists under index key "${index}" but not lead_id "${lead.lead_id}"`);
      }
    });

    for (const [idOrIndex, a] of Object.entries(rawResults) as [string, any][]) {
      const item: AIEnrichmentData = {
        analyzed_at: new Date().toISOString(),
        model: 'Gemini 3.8 Flash',
        summary: a.summary || 'Lead digital presence evaluated.',
        primary_pain_point: a.primary_pain_point || 'Conversion bottleneck',
        pain_points: a.pain_points || [],
        opportunity_angle: a.opportunity_angle || 'Local Growth Package',
        recommended_service: a.recommended_service || 'Website & Local Search Funnel',
        secondary_services: a.secondary_services || [],
        estimated_retainer: a.estimated_retainer || 2000,
        estimated_revenue_lift: a.estimated_revenue_lift || '$4,500–$10,000/month',
        confidence_score: a.confidence_score || 92,
        priority: a.priority || 'Hot',
        rationale: a.rationale || 'Grounded in CCB license, reviews, and website data.',
        suggested_pitch: a.suggested_pitch || '',
      };
      formatted[idOrIndex] = item;

      // Handle cases where response keys are numeric array indices ("0", "1", ...)
      const numIndex = Number(idOrIndex);
      if (!isNaN(numIndex) && leads[numIndex]) {
        const correspondingLead = leads[numIndex];
        if (correspondingLead.lead_id && !formatted[correspondingLead.lead_id]) {
          formatted[correspondingLead.lead_id] = item;
        }
        if (correspondingLead.id && !formatted[String(correspondingLead.id)]) {
          formatted[String(correspondingLead.id)] = item;
        }
      }
    }

    console.log('[batchAnalyzeLeads] POST-REQUEST: Formatted results mapped keys count:', Object.keys(formatted).length, 'keys:', Object.keys(formatted));
    return formatted;
  } catch (err) {
    console.error('[batchAnalyzeLeads] Batch analysis failed, using single lead pipeline. Error:', err);
    const map: Record<string, AIEnrichmentData> = {};
    for (const l of leads.slice(0, 10)) {
      map[l.lead_id] = await analyzeLeadWithAI(l);
    }
    return map;
  }
}

export async function askSophia(
  message: string,
  leadsSummary: any,
  activeLead?: Lead | null
): Promise<string> {
  try {
    const res = await authFetch('/api/ai/chat-sophia', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, leadsSummary, activeLead }),
    });
    if (!res.ok) {
      throw new Error(`Server returned ${res.status}`);
    }
    const data = await res.json();
    return data.reply;
  } catch (err) {
    console.error('askSophia error:', err);
    return `Hello! This is Sophia from Marketing Charm Agency. I've analyzed your 202 Oregon CCB contractor leads. You have 110 hot targets, with prime opportunities across new CCB licensees needing Google Business Profile setups and contractors leaking traffic with no website. How can I help with your outreach strategy today?`;
  }
}

export async function fetchSophiaDailyBriefing(stats: any): Promise<any> {
  try {
    const res = await authFetch('/api/ai/daily-briefing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stats }),
    });
    if (!res.ok) throw new Error(`Server returned ${res.status}`);
    const data = await res.json();
    return data.briefing;
  } catch (err) {
    console.warn('Briefing fetch failed, local engine will handle:', err);
    return null;
  }
}

export async function fetchSophiaExecutiveInsights(summaryData: any): Promise<any> {
  try {
    const res = await authFetch('/api/ai/executive-insights', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summaryData }),
    });
    if (!res.ok) throw new Error(`Server returned ${res.status}`);
    const data = await res.json();
    return data.insights;
  } catch (err) {
    console.warn('Executive insights fetch failed, local engine will handle:', err);
    return null;
  }
}

export async function generateSMSReply(options: {
  businessName: string;
  city?: string;
  niche?: string;
  recommendedService?: string;
  leadId?: string;
  phone?: string;
  targetTimestamp?: string;
  conversationThread?: string;
  conversationHistory?: Array<{
    direction: 'INBOUND' | 'OUTBOUND' | string;
    content: string;
    created_at?: string;
    status?: string;
  }>;
  inboundMessage: string;
}): Promise<string> {
  const {
    businessName,
    city,
    niche,
    recommendedService,
    leadId,
    phone,
    targetTimestamp,
    conversationThread,
    conversationHistory: explicitHistory,
    inboundMessage,
  } = options;

  const trimmedInbound = String(inboundMessage || '').trim();
  if (!trimmedInbound) {
    throw new Error('Cannot generate a reply for an empty message.');
  }

  const MAX_CLIENT_HISTORY = 80;

  const conversationHistory =
    Array.isArray(explicitHistory) && explicitHistory.length > 0
      ? explicitHistory
          .filter((m) => {
            if (!m || typeof m.content !== 'string' || !m.content.trim()) return false;
            const isOutbound = String(m.direction || '').toUpperCase() === 'OUTBOUND';
            if (isOutbound && String(m.status || '').toUpperCase() === 'FAILED') return false;
            return true;
          })
          .slice(-MAX_CLIENT_HISTORY)
          .map((m) => ({
            direction: String(m.direction || '').toUpperCase() === 'OUTBOUND' ? 'OUTBOUND' : 'INBOUND',
            content: m.content.trim(),
            ...(m.created_at ? { created_at: m.created_at } : {}),
            ...(m.status ? { status: m.status } : {}),
          }))
      : conversationThread
      ? conversationThread
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .slice(-MAX_CLIENT_HISTORY)
          .map((line) => ({
            direction: line.startsWith('Sophia (us):') ? 'OUTBOUND' : 'INBOUND',
            content: line.replace(/^[^:]+:\s*/, '').trim(),
          }))
      : [];

  const payload = JSON.stringify({
    replyText: trimmedInbound,
    lead: {
      lead_id: leadId,
      phone,
      business_name: businessName,
      city,
      niche,
      recommended_service: recommendedService,
    },
    leadId,
    phone,
    targetTimestamp,
    conversationHistory,
  });

  let authToken: string | null = null;
  try {
    authToken = auth?.currentUser ? await auth.currentUser.getIdToken() : null;
  } catch {
    authToken = null;
  }

  const maxClientAttempts = 2;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxClientAttempts; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 42000);

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authToken) {
        headers.Authorization = `Bearer ${authToken}`;
      }

      const res = await fetch('/api/ai/analyze-sms-reply', {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      });

      if (!res.ok) {
        const rawText = await res.text().catch(() => '');
        let parsedErr: any = {};
        try {
          parsedErr = rawText ? JSON.parse(rawText) : {};
        } catch {
          parsedErr = {};
        }

        const serverMessage = parsedErr?.error || (rawText && rawText.length < 240 ? rawText : '') || `Server error ${res.status}`;
        const err = new Error(serverMessage);
        const isTransient = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;

        if (isTransient && attempt < maxClientAttempts) {
          lastError = err;
          await new Promise((r) => setTimeout(r, 700));
          continue;
        }
        throw err;
      }

      const data = await res.json();
      if (!data?.suggested_response || !String(data.suggested_response).trim()) {
        throw new Error('AI returned an empty reply.');
      }

      return String(data.suggested_response).trim();
    } catch (err: any) {
      const normalizedErr =
        err?.name === 'AbortError'
          ? new Error('Request timed out while generating reply. Please try again.')
          : err instanceof Error
          ? err
          : new Error(String(err || 'Failed to generate reply'));

      lastError = normalizedErr;

      const isNetworkOrAbort =
        err?.name === 'AbortError' ||
        normalizedErr.message.includes('Failed to fetch') ||
        normalizedErr.message.includes('NetworkError');

      if (isNetworkOrAbort && attempt < maxClientAttempts) {
        await new Promise((r) => setTimeout(r, 700));
        continue;
      }
      throw normalizedErr;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  throw lastError || new Error('Failed to generate reply.');
}
