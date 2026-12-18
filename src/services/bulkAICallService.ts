/**
 * bulkAICallService — places Sophia AI calls one lead at a time and waits
 * until each call ends. All dialling goes through the CRM server proxy
 * (browser -> CRM server -> Sophia backend); the browser never calls the
 * voice backend directly and never simulates a call. A failed or
 * unconfigured backend is reported as a failure with the real reason.
 *
 *   POST /api/ai-calls/start        -> { callControlId }   (idempotent)
 *   GET  /api/ai-calls/{cid}/status -> { status, ended?, outcome?, reason? }
 *   POST /api/ai-calls/{cid}/hangup
 *
 * The voice backend posts the finished call to the web app itself
 * (WEBAPP_CALLBACK_URL -> /api/call-callback/webhook), so nothing is saved
 * from here.
 */

import type { Lead } from '../types';
import { buildCallResearch } from './callResearch';
import { updateLead } from './leadService';
import { authFetch } from '../lib/authHeaders';

const POLL_MS = 2000;
const MAX_CALL_MS = 10 * 60 * 1000;      // hard cap per call, then hang up
const MAX_POLL_ERRORS = 8;               // consecutive network errors before giving up
const MAX_NOT_FOUND = 3;                 // 404s in a row => backend forgot the call => ended
const HEALTH_TIMEOUT_MS = 6000;

// Same sets the single-call modal uses
const ENDED_STATUSES = new Set([
  'ended', 'completed', 'hangup', 'failed', 'no_answer', 'voicemail', 'busy', 'cancelled', 'canceled',
]);

export interface BulkCallResult {
  success: boolean;
  error?: string;
  outcome?: string;
  callControlId?: string;
  /** True only when a real person spoke (not voicemail / no answer / short ring-out). */
  connected?: boolean;
  voicemail?: boolean;
  /** Number of spoken turns from the prospect (voicemail greetings excluded). */
  prospectTurns?: number;
  durationSec?: number;
}

// Same detector the single-call modal uses for answering machines / voicemail greetings
const VOICEMAIL_RX =
  /you('| a)re trying to reach|you have reached|at the tone|after the (tone|beep)|record your message|leave (a|your) message|voice ?mail|mailbox|can'?t take your call|cannot take your call|unable to take your call|not been set up|hasn'?t been set up/i;

type RemoteTurn = { role: string; content: string };

/** Mirrors SophiaAICallModal.handleEndCall classification. */
function classify(turns: RemoteTurn[], outcome: string, reason: string, durationSec: number) {
  const hint = `${outcome} ${reason}`.toLowerCase();
  const prospect = turns.filter((t) => t.role !== 'assistant');
  const heardVoicemail =
    /voice ?mail|machine|answering/.test(hint) || prospect.some((t) => VOICEMAIL_RX.test(t.content || ''));
  const human = prospect.filter((t) => !VOICEMAIL_RX.test(t.content || ''));
  const connected = human.length > 0 && !/voice ?mail|machine/.test(hint);
  return { connected, voicemail: heardVoicemail && !connected, prospectTurns: human.length, durationSec };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Sleep that wakes early when the signal aborts. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', done);
      clearTimeout(t);
      resolve();
    }
    signal?.addEventListener('abort', done);
  });
}

/**
 * Fail fast, once, before the queue starts — instead of failing every lead
 * the same way. Unconfigured/unreachable backend is a failure, never a
 * simulation mode.
 */
export async function checkAIBackend(): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await authFetch('/api/ai-calls/health');
    if (res.ok) return { ok: true };
    const data: any = await res.json().catch(() => ({}));
    return { ok: false, error: data.error || `AI calling backend check failed (${res.status})` };
  } catch (err: any) {
    return { ok: false, error: `AI calling backend check failed: ${err?.message || err}` };
  }
}

async function hangup(callControlId: string): Promise<void> {
  try {
    await authFetch(`/api/ai-calls/${encodeURIComponent(callControlId)}/hangup`, { method: 'POST' });
  } catch {
    /* best effort */
  }
}

/** Place one AI call and block until it ends (or is cancelled / times out). */
export async function runAICall(lead: Lead, signal?: AbortSignal): Promise<BulkCallResult> {
  if (!lead.phone) return { success: false, error: 'No phone number' };
  if (signal?.aborted) return { success: false, error: 'Cancelled' };

  // Record connection attempt when initiated regardless of outcome
  if (!lead.first_connection_attempt) {
    const nowIso = new Date().toISOString();
    updateLead(lead.lead_id, { first_connection_attempt: nowIso }, lead).catch((err) =>
      console.warn('[runAICall] Could not record initial first_connection_attempt:', err)
    );
  }

  // ── 1. Place the call via the CRM server proxy (idempotent, no redial) ──
  const idempotencyKey =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `ai-call-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let callControlId: string;
  try {
    const res = await authFetch('/api/ai-calls/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        idempotencyKey,
        leadId: lead.lead_id,
        serialNo: String(lead.id),
        leadName: lead.business_name,
        leadPhone: lead.phone,
        agentName: 'Sophia',
        businessType: lead.niche || '',
        location: `${lead.city || ''}, ${lead.state || ''}`,
        retainer: `$${lead.estimated_retainer || 0}/mo`,
        leadScore: lead.lead_score || 0,
        pipelineStage: lead.pipeline_stage || 'New Lead',
        callObjective: 'Qualify and book a discovery call',
        primaryCTA: 'Schedule 15-min discovery call',
        opportunity: lead.opportunity_angle || lead.recommended_service || '',
        research: buildCallResearch(lead),
        contactName: lead.contact_name || '',
        website: lead.website || '',
        painPoints: [],
        discoveryQuestions: [],
        objectionHandlers: {},
      }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || !data.callControlId) {
      // Honest failure: no simulated call, no fabricated outcome, no stage move.
      return { success: false, error: data.error || `AI call could not be placed (${res.status})` };
    }
    callControlId = String(data.callControlId);
  } catch (e: any) {
    if (e?.name === 'AbortError') return { success: false, error: 'Cancelled' };
    return { success: false, error: `AI call could not be placed: ${e?.message || e}` };
  }

  // ── 2. Wait for the real call to end ─────────────────────────────────────
  const startedAt = Date.now();
  let notFound = 0;
  let pollErrors = 0;
  let lastTurns: RemoteTurn[] = [];
  const finish = (base: BulkCallResult, reason = ''): BulkCallResult => ({
    ...base,
    ...classify(lastTurns, base.outcome || '', reason, Math.round((Date.now() - startedAt) / 1000)),
  });

  while (true) {
    if (signal?.aborted) {
      await hangup(callControlId);
      return { success: false, error: 'Cancelled', callControlId };
    }
    if (Date.now() - startedAt > MAX_CALL_MS) {
      await hangup(callControlId);
      return { success: false, error: 'Call exceeded max duration — hung up', callControlId };
    }

    await abortableSleep(POLL_MS, signal);
    if (signal?.aborted) continue; // loop top handles hangup

    try {
      const r = await authFetch(`/api/ai-calls/${encodeURIComponent(callControlId)}/status`, { signal });

      if (r.status === 404) {
        if (++notFound >= MAX_NOT_FOUND) {
          return { success: false, error: 'AI call status not found — outcome unconfirmed', outcome: 'call_not_found', callControlId };
        }
        continue;
      }
      notFound = 0;
      if (!r.ok) {
        if (++pollErrors >= MAX_POLL_ERRORS) {
          return { success: false, error: `Status endpoint kept returning ${r.status}`, callControlId };
        }
        continue;
      }
      pollErrors = 0;

      const d = await r.json();
      const status = String(d.status || '').toLowerCase();
      if (Array.isArray(d.turns) && d.turns.length > 0) lastTurns = d.turns;
      if (ENDED_STATUSES.has(status) || d.ended === true) {
        const outcome = String(d.outcome || status);
        if (status === 'failed') {
          return { success: false, error: d.reason ? `Call failed: ${d.reason}` : 'Call failed', outcome, callControlId };
        }
        return finish({ success: true, outcome, callControlId }, d.reason ? String(d.reason) : '');
      }
    } catch (e: any) {
      if (e?.name === 'AbortError') continue;
      if (++pollErrors >= MAX_POLL_ERRORS) {
        return { success: false, error: `Lost contact with AI call server: ${e?.message || e}`, callControlId };
      }
    }
  }
}

/** Short pause between calls so the carrier/backend isn't hammered. */
export const INTER_CALL_PAUSE_MS = 3000;
export { sleep as bulkSleep };
