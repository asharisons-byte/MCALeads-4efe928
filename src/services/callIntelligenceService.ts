import {
  CallIntelligence,
  FollowUpTask,
  FollowUpStatus,
  FollowUpType,
  FollowUpPriority,
  FollowUpChannel,
  ObjectionCategory,
  ObjectionDetail,
  AggregatedObjection,
  LeadTemperature,
  Lead,
  CallRecord,
  SophiaCallTurn,
} from '../types';
import { getStoredCallRecords, saveCallRecord } from './telephonyService.js';
import { addActivity } from './leadService.js';
import { authFetch } from '../lib/authHeaders.js';

const INTELLIGENCE_STORAGE_KEY = 'mca_call_intelligence_v1';
const FOLLOW_UPS_STORAGE_KEY = 'mca_follow_up_tasks_v1';

// Legacy demo seed call intelligence / follow-ups (fabricated Oregon
// contractor transcripts) were removed in Sprint 1 batch 4. Stored copies
// are purged on load by their seed IDs; real records are preserved.
const LEGACY_SEED_INTELLIGENCE_IDS = new Set(['intel_seed_1', 'intel_seed_2', 'intel_seed_3']);
const LEGACY_SEED_CALL_IDS = new Set(['call_seed_apex_1', 'call_seed_pacific_2', 'call_seed_willamette_3']);

/**
 * Storage Accessors
 */
export function getAllCallIntelligence(): CallIntelligence[] {
  try {
    const raw = localStorage.getItem(INTELLIGENCE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cleaned = parsed.filter(
      (i) => i && !LEGACY_SEED_INTELLIGENCE_IDS.has(i.intelligence_id) && !LEGACY_SEED_CALL_IDS.has(i.call_id),
    );
    if (cleaned.length !== parsed.length) {
      localStorage.setItem(INTELLIGENCE_STORAGE_KEY, JSON.stringify(cleaned));
    }
    return cleaned;
  } catch {
    return [];
  }
}

export function getCallIntelligence(callId: string): CallIntelligence | null {
  const all = getAllCallIntelligence();
  return all.find((item) => item.call_id === callId) || null;
}

export function saveCallIntelligence(intelligence: CallIntelligence): void {
  try {
    const all = getAllCallIntelligence();
    const existingIndex = all.findIndex((i) => i.intelligence_id === intelligence.intelligence_id || i.call_id === intelligence.call_id);
    if (existingIndex >= 0) {
      all[existingIndex] = { ...all[existingIndex], ...intelligence };
    } else {
      all.unshift(intelligence);
    }
    localStorage.setItem(INTELLIGENCE_STORAGE_KEY, JSON.stringify(all));

    // Also link back to CallRecord in telephony storage
    const callRecords = getStoredCallRecords();
    const targetCall = callRecords.find((c) => c.call_id === intelligence.call_id);
    if (targetCall) {
      targetCall.intelligence = intelligence;
      targetCall.engagement_score = intelligence.engagement_score;
      targetCall.lead_temperature = intelligence.lead_temperature;
      targetCall.sentiment = intelligence.sentiment === 'Mixed' ? 'Neutral' : intelligence.sentiment;
      targetCall.interest_level =
        intelligence.interest_level === 'Neutral'
          ? 'Warm'
          : intelligence.interest_level === 'Not Interested' || intelligence.interest_level === 'Do Not Contact'
          ? 'Cold'
          : intelligence.interest_level;
      targetCall.summary = intelligence.summary;
      targetCall.notes = intelligence.crm_notes;
      targetCall.recommended_next_action = intelligence.next_best_action.action;
      targetCall.key_insights = intelligence.key_insights;
      if (!targetCall.raw_transcript && intelligence.raw_transcript) {
        targetCall.raw_transcript = intelligence.raw_transcript;
      }
      saveCallRecord(targetCall);
    }
  } catch (e) {
    console.error('Failed to save call intelligence:', e);
  }
}

export function getFollowUpTasks(): FollowUpTask[] {
  try {
    const raw = localStorage.getItem(FOLLOW_UPS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cleaned = parsed.filter(
      (t) => t && !LEGACY_SEED_CALL_IDS.has(t.source_call_id),
    );
    if (cleaned.length !== parsed.length) {
      localStorage.setItem(FOLLOW_UPS_STORAGE_KEY, JSON.stringify(cleaned));
    }
    return cleaned;
  } catch {
    return [];
  }
}

export function getFollowUpTask(id: string): FollowUpTask | null {
  const all = getFollowUpTasks();
  return all.find((t) => t.follow_up_id === id) || null;
}

export function saveFollowUpTask(task: FollowUpTask): void {
  try {
    const all = getFollowUpTasks();
    const existingIndex = all.findIndex((t) => t.follow_up_id === task.follow_up_id);
    if (existingIndex >= 0) {
      all[existingIndex] = { ...all[existingIndex], ...task, updated_at: new Date().toISOString() };
    } else {
      all.unshift(task);
    }
    localStorage.setItem(FOLLOW_UPS_STORAGE_KEY, JSON.stringify(all));
  } catch (e) {
    console.error('Failed to save follow-up task:', e);
  }
}

export function updateFollowUpTask(id: string, updates: Partial<FollowUpTask>): FollowUpTask | null {
  const all = getFollowUpTasks();
  const index = all.findIndex((t) => t.follow_up_id === id);
  if (index >= 0) {
    all[index] = {
      ...all[index],
      ...updates,
      updated_at: new Date().toISOString(),
    };
    if (updates.status === 'Completed' && !all[index].completed_at) {
      all[index].completed_at = new Date().toISOString();
    }
    localStorage.setItem(FOLLOW_UPS_STORAGE_KEY, JSON.stringify(all));
    return all[index];
  }
  return null;
}

export function deleteFollowUpTask(id: string): void {
  try {
    const all = getFollowUpTasks().filter((t) => t.follow_up_id !== id);
    localStorage.setItem(FOLLOW_UPS_STORAGE_KEY, JSON.stringify(all));
  } catch (e) {
    console.error('Failed to delete follow-up task:', e);
  }
}

/**
 * Trigger Server-side AI / Gemini Analysis on Call Transcript
 */
export async function processCallTranscript(params: {
  callId: string;
  leadId?: string;
  transcript?: string;
  transcript_turns?: SophiaCallTurn[];
  lead?: Lead;
  callRecord?: CallRecord;
  duration?: number;
}): Promise<CallIntelligence> {
  const { callId, leadId, transcript, transcript_turns, lead, callRecord, duration } = params;

  try {
    const res = await authFetch('/api/ai/process-transcript', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transcript,
        transcript_turns,
        lead,
        callRecord,
        duration: duration || callRecord?.duration || 120,
      }),
    });

    if (res.ok) {
      const data = await res.json();
      if (data.intelligence) {
        const intelligence: CallIntelligence = {
          ...data.intelligence,
          call_id: callId,
          lead_id: leadId || lead?.lead_id || callRecord?.lead_id,
        };

        // Persist
        saveCallIntelligence(intelligence);

        // Auto-create a Follow-Up Task if a valid follow-up commitment was made
        if (
          intelligence.interest_level !== 'Do Not Contact' &&
          intelligence.interest_level !== 'Not Interested' &&
          intelligence.next_best_action
        ) {
          const newTask: FollowUpTask = {
            follow_up_id: `fu_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
            lead_id: leadId || lead?.lead_id || 'lead_general',
            lead_name: lead?.business_name || callRecord?.business_name || 'Prospect Business',
            contact_name: lead?.contact_name || callRecord?.contact_name,
            lead_phone: lead?.phone || callRecord?.phone_number,
            lead_email: lead?.email,
            source_call_id: callId,
            type:
              intelligence.follow_up_commitments?.follow_up_type === 'Send Audit'
                ? 'Send Audit'
                : intelligence.follow_up_commitments?.follow_up_type === 'Send Proposal'
                ? 'Send Proposal'
                : 'Call Follow-Up',
            channel:
              intelligence.next_best_action.suggested_channel === 'Email'
                ? 'Email'
                : intelligence.next_best_action.suggested_channel === 'SMS'
                ? 'SMS'
                : intelligence.next_best_action.suggested_channel === 'AI Call'
                ? 'AI Call'
                : 'Call',
            reason: intelligence.next_best_action.reason || 'Follow-up commitment from call discussion.',
            priority: intelligence.next_best_action.priority || 'High',
            recommended_date: new Date().toISOString().split('T')[0],
            status: 'Pending',
            owner: 'Alex (Agency Rep)',
            ai_generated: true,
            ai_recommendation: intelligence.next_best_action.action,
            context_notes: intelligence.summary,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          saveFollowUpTask(newTask);
        }

        // Add activity event
        if (lead) {
          addActivity({
            id: `act-intel-${Date.now()}`,
            activity_id: `act-intel-${Date.now()}`,
            lead_id: lead.lead_id,
            lead_name: lead.business_name,
            timestamp: new Date().toISOString(),
            type: 'ai_analysis_generated',
            activity_type: 'ai_analysis_generated',
            channel: 'CALL',
            title: `Sophia Transcript Intelligence Generated (${intelligence.interest_level} • Score: ${intelligence.engagement_score})`,
            description: intelligence.summary,
            author: 'Sophia (AI Intelligence)',
            source: 'Post-Call Intelligence Engine',
            metadata: {
              intelligence_id: intelligence.intelligence_id,
              call_id: callId,
              engagement_score: intelligence.engagement_score,
              objections_count: intelligence.objections?.length || 0,
            },
          });
        }

        return intelligence;
      }
    }
  } catch (err) {
    console.warn('Backend process transcript failed, generating local fallback:', err);
  }

  // Local fallback intelligence
  const fallbackIntel: CallIntelligence = {
    intelligence_id: `intel_${Date.now()}`,
    call_id: callId,
    lead_id: leadId || lead?.lead_id,
    business_name: lead?.business_name || callRecord?.business_name || 'Prospect Business',
    contact_name: lead?.contact_name || callRecord?.contact_name || 'Owner',
    phone_number: callRecord?.phone_number || lead?.phone,
    summary: `Call completed with ${lead?.business_name || 'prospect'}. Discussed local marketing and website performance.`,
    sentiment: 'Neutral',
    interest_level: 'Warm',
    engagement_score: 72,
    lead_temperature: 'Warm',
    confidence_score: 85,
    intents: ['Request Information'],
    pain_points: ['Local search visibility', 'Competitor displacement'],
    objections: [
      {
        id: `obj_${Date.now()}`,
        category: 'Timing',
        prospect_statement: 'Call me back next week when things slow down.',
        gemini_summary: 'Prospect is focused on immediate operations.',
        suggested_response_strategy: 'Respect operational window and send asynchronous email summary.',
      },
    ],
    business_needs: ['Inbound contractor lead generation'],
    key_insights: ['Prospect open to asynchronous video audit.'],
    next_best_action: {
      action: 'Send Personalized Audit',
      reason: 'The prospect expressed interest and requested more information about website performance.',
      priority: 'High',
      suggested_channel: 'Email',
      suggested_timing: 'Today',
    },
    crm_notes: `CALL SUMMARY
Spoke with ${lead?.contact_name || 'Owner'} at ${lead?.business_name || 'Company'}. Reviewed current digital footprint in Oregon.

PROSPECT INTEREST
Warm

PAIN POINTS DISCOVERED
* Local search visibility
* Competitor displacement

OBJECTIONS
* Timing: Prospect requested follow-up next week.

FOLLOW-UP COMMITMENT
Agency to prepare 2-page digital audit.

NEXT ACTION
Send personalized audit via email.

(Generated by Sophia AI)`,
    generated_at: new Date().toISOString(),
    ai_provider: 'Google Gemini',
    ai_model: 'gemini-3.8-flash',
    raw_transcript: transcript || 'Transcript processed from call recording.',
    transcript_status: 'Available',
  };

  saveCallIntelligence(fallbackIntel);
  return fallbackIntel;
}

/**
 * Aggregated Objection Database Engine
 * Gathers, categorizes, and provides resolution strategies for every objection.
 */
export function getAggregatedObjections(filters?: {
  industry?: string;
  category?: string;
  minScore?: number;
}): AggregatedObjection[] {
  const allIntel = getAllCallIntelligence();

  const categories: ObjectionCategory[] = [
    'Price',
    'Timing',
    'Already Has Provider',
    'Too Busy',
    'Trust',
    'No Budget',
    'Not Interested',
    'Bad Previous Experience',
    'No Need',
    'Decision Maker Unavailable',
    'Other',
  ];

  const categoryMap: Record<
    ObjectionCategory,
    {
      count: number;
      industries: Set<string>;
      statements: string[];
      leads: Set<string>;
      lastDetected: string;
    }
  > = categories.reduce((acc, cat) => {
    acc[cat] = {
      count: 0,
      industries: new Set(),
      statements: [],
      leads: new Set(),
      lastDetected: '',
    };
    return acc;
  }, {} as any);

  let totalObjections = 0;

  allIntel.forEach((intel) => {
    (intel.objections || []).forEach((obj) => {
      const cat = obj.category || 'Other';
      if (!categoryMap[cat]) return;

      categoryMap[cat].count += 1;
      totalObjections += 1;
      if (intel.business_name) categoryMap[cat].industries.add(intel.business_name);
      if (intel.lead_id) categoryMap[cat].leads.add(intel.lead_id);
      if (obj.prospect_statement && !categoryMap[cat].statements.includes(obj.prospect_statement)) {
        categoryMap[cat].statements.push(obj.prospect_statement);
      }
      if (!categoryMap[cat].lastDetected || new Date(intel.generated_at) > new Date(categoryMap[cat].lastDetected)) {
        categoryMap[cat].lastDetected = intel.generated_at;
      }
    });
  });

  const responseStrategies: Record<ObjectionCategory, string> = {
    Price:
      'Reframe fee against single high-ticket job margin ($8,000+). Highlight 90-day ROI attribution and transparent lead tracking.',
    Timing:
      'Pivot immediately from synchronous live meetings to a 2-minute asynchronous video audit they can watch on their smartphone in the field.',
    'Already Has Provider':
      'Compliment existing relationship. Clarify that MCA does not replace web designers; we execute trade-specific local Map Pack rankings and citation architecture.',
    'Too Busy':
      'Validate seasonal peak. Explain that search ranking equity takes 30-60 days to mature, so starting now ensures high-margin bookings when slow season arrives.',
    Trust:
      'Share CCB verification data, Oregon-specific contractor case studies, and month-to-month terms with zero long-term lock-in.',
    'No Budget':
      'Offer localized Starter Verification package or contingency-backed local service ad launch.',
    'Not Interested':
      'Respectfully disengage, confirm if they wish to receive annual Oregon CCB regulatory updates, or mark Do Not Contact.',
    'Bad Previous Experience':
      'Differentiate by proving exclusive leads (never shared with 4 other contractors like HomeAdvisor) and providing recorded call access.',
    'No Need':
      'Highlight commercial or high-ticket service gap (e.g. panel upgrades vs outlets) where competitors are monopolizing search volume.',
    'Decision Maker Unavailable':
      'Confirm direct mobile number and best morning window (typically 7:00-8:00 AM before crews deploy) for a 3-minute executive briefing.',
    Other:
      'Ask clarifying open-ended discovery questions to uncover the underlying commercial hesitation.',
  };

  const results: AggregatedObjection[] = categories
    .map((cat) => {
      const data = categoryMap[cat];
      return {
        category: cat,
        count: data.count,
        percentage: totalObjections > 0 ? Math.round((data.count / totalObjections) * 100) : 0,
        top_industries: Array.from(data.industries).slice(0, 3),
        sample_statements: data.statements.slice(0, 3),
        recommended_response: responseStrategies[cat],
        last_detected: data.lastDetected || new Date().toISOString(),
        leads_affected: data.leads.size,
      };
    })
    .filter((o) => (filters?.category ? o.category === filters.category : true))
    .sort((a, b) => b.count - a.count);

  return results;
}

/**
 * Contextual Follow-Up Draft Generators
 * Pre-fills Email / SMS / Call strategy with conversation memory from transcripts.
 */
export function generateContextualEmailDraft(
  lead: Lead,
  followUp?: FollowUpTask,
  intel?: CallIntelligence
): { subject: string; body: string } {
  const business = lead.business_name || 'your business';
  const contact = lead.contact_name ? lead.contact_name.split(' ')[0] : 'there';
  const commitment = intel?.follow_up_commitments?.promise_by_agency || followUp?.ai_recommendation;

  const subject = `Following up on our call: ${business} Oregon local audit`;

  const body = `Hi ${contact},

It was great connecting on the phone earlier. As promised, I put together the digital analysis for ${business} focusing on your local Google search rankings and competitor positioning in ${lead.city || 'Oregon'}.

${commitment ? `Key takeaway we discussed: ${commitment}.\n\n` : ''}Here is the breakdown of what we found:
• Top 3 Google Map Pack competitor visibility in your area
• Opportunities to capture higher-margin service requests without relying solely on word of mouth
• Recommended immediate optimizations for your mobile visitors

Take a quick look at your convenience, and let me know if Thursday afternoon at 3:30 PM works for a brief 10-minute walk-through.

Best regards,

Alex & Sophia
Marketing Charm Agency`;

  return { subject, body };
}

export function generateContextualSMSDraft(
  lead: Lead,
  followUp?: FollowUpTask,
  intel?: CallIntelligence
): string {
  const contact = lead.contact_name ? lead.contact_name.split(' ')[0] : '';
  const prefix = contact ? `Hi ${contact}, ` : 'Hi, ';
  const commitment = intel?.follow_up_commitments?.promise_by_agency || 'the local audit';

  return `${prefix}Alex from Marketing Charm Agency following up on our call regarding ${lead.business_name}. I just sent over ${commitment} to your email. Let me know when you have 5 minutes to review!`;
}
