import React, { useCallback, useEffect, useRef, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sprint 4 batch C UI (MCA-035 / MCA-039 / MCA-046).
 *
 * Recordings: metadata list only — audio is stored by Telnyx, never in
 * this app. Play fetches on demand through the authenticated playback
 * endpoint (proxy-streamed, no-store) into a local object URL;
 * Transcribe calls the env-configured provider on demand and only
 * stores the transcript when the user ticks "save transcript".
 * Honest unavailable states come straight from the API error codes.
 *
 * Campaigns & numbers: assign a verified sender number to the org,
 * build a campaign over a segment/smart list or lead ids, preview
 * per-recipient gate outcomes (blocked reason counts), launch onto
 * the durable queue, pause/resume/cancel, and watch recipient
 * outcomes. Email: provider/domain status, single send (queued),
 * consent + suppression management.
 */

async function api(path: string, init: RequestInit = {}): Promise<any> {
  const res = await authFetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const err: any = new Error(body.error || `Request failed (${res.status})`);
    err.code = body.code;
    throw err;
  }
  return body;
}
const post = (path: string, payload: any) =>
  api(path, { method: 'POST', body: JSON.stringify(payload) });

const inputCls =
  'min-h-[44px] rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-sm text-slate-100 placeholder:text-slate-400';
const btnCls =
  'min-h-[44px] rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50';
const primaryCls =
  'min-h-[44px] rounded bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50';
const cardCls = 'rounded border border-slate-800 bg-slate-900/60 p-4 space-y-3';

function useAction() {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const act = async (fn: () => Promise<any>, done?: string) => {
    setError(null);
    setNotice(null);
    try {
      const result = await fn();
      if (done) setNotice(done);
      return result;
    } catch (err: any) {
      setError(err?.code ? `${err.message} (${err.code})` : err?.message || 'Action failed');
      return null;
    }
  };
  const banners = (
    <>
      {error && (
        <div className="rounded border border-red-900 bg-red-950/40 p-3 text-sm text-red-200">{error}</div>
      )}
      {notice && (
        <div className="rounded border border-emerald-900 bg-emerald-950/40 p-3 text-sm text-emerald-200">{notice}</div>
      )}
    </>
  );
  return { act, banners, setError, setNotice };
}

// ---------------------------------------------------------------------------
// Recordings (MCA-035)
// ---------------------------------------------------------------------------

export function RecordingsPanel({ leadId }: { leadId?: number | null }) {
  const { act, banners } = useAction();
  const [recordings, setRecordings] = useState<any[]>([]);
  const [storeAvailable, setStoreAvailable] = useState(true);
  const [transcriptionConfigured, setTranscriptionConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [transcripts, setTranscripts] = useState<Record<number, any>>({});
  const [saveTranscript, setSaveTranscript] = useState(false);
  const objectUrlRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const result = await act(async () => {
      const qs = leadId != null ? `?leadId=${leadId}` : '';
      return api(`/api/recordings${qs}`);
    });
    if (result) {
      setRecordings(result.recordings || []);
      setStoreAvailable(result.storeAvailable !== false);
      setTranscriptionConfigured(Boolean(result.transcriptionConfigured));
    }
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadId]);

  useEffect(() => {
    load();
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    };
  }, [load]);

  const play = async (recording: any) => {
    await act(async () => {
      const res = await authFetch(`/api/recordings/${recording.id}/playback`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const err: any = new Error(body.error || `Playback failed (${res.status})`);
        err.code = body.code;
        throw err;
      }
      const blob = await res.blob();
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
      const url = URL.createObjectURL(blob);
      objectUrlRef.current = url;
      setAudioUrl(url);
      setPlayingId(recording.id);
    }, 'Fetched from Telnyx on demand — audio is not stored in this app.');
  };

  const transcribe = async (recording: any) => {
    const result = await act(
      () => post(`/api/recordings/${recording.id}/transcribe`, { storeTranscript: saveTranscript }),
      saveTranscript ? 'Transcript stored at your request.' : 'Transcript returned once — not stored.'
    );
    if (result) {
      setTranscripts((prev) => ({ ...prev, [recording.id]: result }));
      load();
    }
  };

  return (
    <section className={cardCls}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium text-slate-100">Call recordings</h2>
        <button className={btnCls} onClick={load}>Refresh</button>
      </div>
      <p className="text-sm text-slate-400">
        Audio is recorded and stored by Telnyx only. This app keeps metadata
        (recording/call ids, duration, status) and fetches playback from
        Telnyx on demand — nothing is downloaded into our database.
      </p>
      {banners}
      {!storeAvailable && (
        <div className="rounded border border-amber-900 bg-amber-950/40 p-3 text-sm text-amber-200">
          Recording metadata storage is not available yet (migration 0012 not
          applied). Recordings remain available in Telnyx.
        </div>
      )}
      {loading && <p className="text-sm text-slate-400">Loading…</p>}
      {!loading && recordings.length === 0 && (
        <p className="text-sm text-slate-400">
          No recording metadata yet. Recordings appear here when Telnyx sends a
          recording saved/completed webhook for a matched lead.
        </p>
      )}
      <label className="flex items-center gap-2 text-sm text-slate-300">
        <input
          type="checkbox"
          checked={saveTranscript}
          onChange={(e) => setSaveTranscript(e.target.checked)}
        />
        Save transcript when transcribing (otherwise it is shown once and not stored)
      </label>
      {!transcriptionConfigured && (
        <p className="text-sm text-amber-200">
          Transcription provider is not configured — Transcribe will report
          unavailable until TRANSCRIPTION_PROVIDER_URL + API key are set.
        </p>
      )}
      {recordings.map((r) => (
        <div key={r.id} className="space-y-2 rounded border border-slate-800 p-3 text-sm text-slate-300">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <span className="text-slate-100">Recording #{r.id}</span> · {r.status}
              {r.durationSeconds != null ? ` · ${r.durationSeconds}s` : ''}
              {r.direction ? ` · ${r.direction}` : ''}
              {r.createdAt ? ` · ${new Date(r.createdAt).toLocaleString()}` : ''}
              {' '}· disclosure: {r.disclosureStatus}
              {r.telnyxRecordingId ? ` · Telnyx ${r.telnyxRecordingId}` : ' · Telnyx id resolved on playback'}
            </span>
            <span className="flex gap-1">
              <button className={btnCls} disabled={!r.playbackAvailable} onClick={() => play(r)}>
                Play (on demand)
              </button>
              <button className={btnCls} disabled={!r.playbackAvailable} onClick={() => transcribe(r)}>
                Transcribe
              </button>
            </span>
          </div>
          {!r.playbackAvailable && (
            <p className="text-slate-400">Playback unavailable: recording status is {r.status}.</p>
          )}
          {r.disclosureStatus === 'not_included' && (
            <p className="text-red-300">
              No recording-disclosure evidence — playback/transcription is blocked by the compliance gate.
            </p>
          )}
          {playingId === r.id && audioUrl && (
            <audio controls autoPlay src={audioUrl} className="w-full" />
          )}
          {(transcripts[r.id]?.transcript || r.transcriptText) && (
            <div className="rounded bg-slate-950/60 p-2 text-slate-300">
              <p className="text-xs text-slate-500">
                {transcripts[r.id]
                  ? transcripts[r.id].stored
                    ? 'Transcript (stored)'
                    : 'Transcript (not stored)'
                  : 'Stored transcript'}
              </p>
              <p className="whitespace-pre-wrap">{transcripts[r.id]?.transcript || r.transcriptText}</p>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Campaigns + per-tenant numbers (MCA-039)
// ---------------------------------------------------------------------------

export function CampaignsPanel({ segments }: { segments: any[] }) {
  const { act, banners } = useAction();
  const [assignments, setAssignments] = useState<any[]>([]);
  const [senders, setSenders] = useState<any[]>([]);
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [selected, setSelected] = useState<any>(null);
  const [preview, setPreview] = useState<any>(null);
  const [recipients, setRecipients] = useState<any>(null);

  const [assignSenderId, setAssignSenderId] = useState('');
  const [name, setName] = useState('');
  const [channel, setChannel] = useState('sms');
  const [segmentId, setSegmentId] = useState('');
  const [leadIds, setLeadIds] = useState('');
  const [template, setTemplate] = useState('Hi {{contact_name}} from {{business_name}} — ');
  const [subject, setSubject] = useState('');
  const [fromEmail, setFromEmail] = useState('');
  const [scheduledAt, setScheduledAt] = useState('');

  const load = useCallback(async () => {
    const [a, c] = await Promise.all([
      api('/api/number-assignments').catch(() => ({ assignments: [], senders: [] })),
      api('/api/campaigns').catch(() => ({ campaigns: [] })),
    ]);
    setAssignments(a.assignments || []);
    setSenders(a.senders || []);
    setCampaigns(c.campaigns || []);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const openCampaign = async (id: number) => {
    const view = await act(() => api(`/api/campaigns/${id}`));
    if (view) setSelected(view);
    const rows = await act(() => api(`/api/campaigns/${id}/recipients?limit=100`));
    if (rows) setRecipients(rows);
  };

  return (
    <div className="space-y-4">
      {banners}
      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Organisation numbers</h2>
        <p className="text-sm text-slate-400">
          Only a verified sender-registry number can be assigned. Campaigns send
          from the assigned number; unverified numbers are refused.
        </p>
        {assignments.length === 0 && <p className="text-sm text-slate-400">No number assigned yet.</p>}
        {assignments.map((a) => (
          <div key={a.id} className="flex items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              <span className="text-slate-100">{a.senderPhone || `sender #${a.senderIdentityId}`}</span>
              {' '}· {a.channel} · {a.purpose} · {a.senderVerificationStatus}
            </span>
            <button className={btnCls} onClick={() => act(async () => {
              await api(`/api/number-assignments/${a.id}`, { method: 'DELETE' });
              await load();
            }, 'Number assignment removed.')}>Remove</button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2 border-t border-slate-800 pt-3">
          <select className={inputCls} value={assignSenderId} onChange={(e) => setAssignSenderId(e.target.value)} aria-label="Assign sender id">
            <option value="">Choose verified sender…</option>
            {senders.map((s) => (
              <option key={s.id} value={s.id} disabled={!s.assignableSms}>
                {s.phoneE164} · {s.senderType} · {s.verificationStatus}
                {s.assignableSms ? '' : ' (not assignable)'}
              </option>
            ))}
          </select>
          <button className={primaryCls} disabled={!assignSenderId} onClick={() => act(async () => {
            await post('/api/number-assignments', {
              senderIdentityId: Number(assignSenderId), channel: 'sms', purpose: 'default',
            });
            await load();
          }, 'Verified number assigned to this organisation.')}>Assign as SMS number</button>
        </div>
        {senders.length === 0 && (
          <p className="text-sm text-slate-400">
            No sender identities registered yet — register and verify a number in
            the sender setup wizard first.
          </p>
        )}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Campaign builder</h2>
        <p className="text-sm text-slate-400">
          Audience from a segment/smart list or lead ids. Every recipient is
          gate-checked at launch (consent, suppression, compliance, plan cap);
          ineligible recipients are blocked with reasons — there is no bypass.
          Placeholders: {'{{business_name}} {{contact_name}} {{city}} {{state}}'}.
        </p>
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Campaign name" value={name} onChange={(e) => setName(e.target.value)}  aria-label="Campaign name"/>
          <select className={inputCls} value={channel} onChange={(e) => setChannel(e.target.value)} aria-label="Channel">
            <option value="sms">SMS</option>
            <option value="email">Email</option>
          </select>
          <select className={inputCls} value={segmentId} onChange={(e) => setSegmentId(e.target.value)} aria-label="Segment id">
            <option value="">Audience: lead ids below</option>
            {segments.map((s) => (
              <option key={s.id} value={s.id}>Segment: {s.name} ({s.count ?? '—'})</option>
            ))}
          </select>
          <input className={inputCls} placeholder="Lead ids, comma separated" value={leadIds} onChange={(e) => setLeadIds(e.target.value)}  aria-label="Lead ids, comma separated"/>
          <input className={inputCls} type="datetime-local" value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)}  aria-label="Scheduled at"/>
        </div>
        {channel === 'email' && (
          <div className="flex flex-wrap gap-2">
            <input className={inputCls} placeholder="From email (verified domain)" value={fromEmail} onChange={(e) => setFromEmail(e.target.value)}  aria-label="From email (verified domain)"/>
            <input className={inputCls} placeholder="Subject" value={subject} onChange={(e) => setSubject(e.target.value)}  aria-label="Subject"/>
          </div>
        )}
        <textarea
          className={`${inputCls} w-full`}
          rows={3}
          placeholder="Message template"
          value={template}
          onChange={(e) => setTemplate(e.target.value)}
         aria-label="Message template"/>
        <button className={primaryCls} disabled={!name.trim() || !template.trim()} onClick={() => act(async () => {
          const created = await post('/api/campaigns', {
            name,
            channel,
            segmentId: segmentId ? Number(segmentId) : null,
            leadIds: segmentId
              ? []
              : leadIds.split(/[,\s]+/).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0),
            messageTemplate: template,
            subject: channel === 'email' ? subject : null,
            fromEmail: channel === 'email' ? fromEmail : null,
            scheduledAt: scheduledAt ? new Date(scheduledAt).toISOString() : null,
          });
          await load();
          if (created.campaign?.id) await openCampaign(created.campaign.id);
        }, 'Campaign draft created. Preview gate outcomes before launching.')}>
          Create draft campaign
        </button>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Campaigns</h2>
        {campaigns.length === 0 && <p className="text-sm text-slate-400">No campaigns yet.</p>}
        {campaigns.map((c) => (
          <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              <span className="text-slate-100">{c.name}</span> · {c.channel} · {c.status}
              {' '}· audience {c.audienceCount} · queued {c.eligibleCount} · blocked {c.blockedCount}
              {c.scheduledAt ? ` · scheduled ${new Date(c.scheduledAt).toLocaleString()}` : ''}
            </span>
            <span className="flex flex-wrap gap-1">
              <button className={btnCls} onClick={() => openCampaign(c.id)}>Progress</button>
              <button className={btnCls} onClick={() => act(async () => {
                const r = await post(`/api/campaigns/${c.id}/preview`, {});
                setPreview(r);
                return r;
              }, 'Preview evaluated — nothing queued.')}>Preview gates</button>
              <button className={primaryCls} disabled={c.status !== 'draft'} onClick={() => act(async () => {
                const r = await post(`/api/campaigns/${c.id}/launch`, {});
                await load();
                await openCampaign(c.id);
                return r;
              }, 'Campaign launched onto the durable queue.')}>Launch</button>
              <button className={btnCls} onClick={() => act(async () => {
                await post(`/api/campaigns/${c.id}/pause`, {});
                await load();
              }, 'Campaign paused.')}>Pause</button>
              <button className={btnCls} onClick={() => act(async () => {
                await post(`/api/campaigns/${c.id}/resume`, {});
                await load();
              }, 'Campaign resumed.')}>Resume</button>
              <button className={btnCls} onClick={() => act(async () => {
                await post(`/api/campaigns/${c.id}/cancel`, {});
                await load();
                await openCampaign(c.id);
              }, 'Campaign cancelled; queued jobs cancelled.')}>Cancel</button>
            </span>
          </div>
        ))}
        {preview && (
          <div className="rounded bg-slate-950/60 p-3 text-sm text-slate-300">
            <p>
              Audience {preview.audienceCount} · eligible {preview.eligibleCount} ·
              blocked {preview.blockedCount}
              {preview.truncated ? ' · audience truncated at campaign ceiling' : ''}
            </p>
            <p>Blocked reasons: {JSON.stringify(preview.blockedReasons || {})}</p>
            <p className="text-slate-400">{preview.note}</p>
          </div>
        )}
        {selected && (
          <div className="rounded bg-slate-950/60 p-3 text-sm text-slate-300">
            <p>
              <span className="text-slate-100">{selected.campaign.name}</span> · {selected.campaign.status}
              {' '}· recipients {JSON.stringify(selected.recipients?.byStatus || {})}
              {' '}· blocked {JSON.stringify(selected.recipients?.blockedReasons || {})}
            </p>
            <p className="text-slate-400">Queue: {JSON.stringify(selected.queueProgress || {})}</p>
            {(recipients?.recipients || []).slice(0, 50).map((r: any) => (
              <div key={r.id} className="text-slate-400">
                Lead {r.leadId} · {r.destination} · {r.status}
                {r.blockCode ? ` · ${r.blockCode}: ${r.blockReason}` : ''}
                {r.providerRef ? ` · provider ${r.providerRef}` : ''}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Email (MCA-046)
// ---------------------------------------------------------------------------

export function EmailPanel() {
  const { act, banners } = useAction();
  const [status, setStatus] = useState<any>(null);
  const [attempts, setAttempts] = useState<any[]>([]);
  const [suppressions, setSuppressions] = useState<any[]>([]);
  const [toEmail, setToEmail] = useState('');
  const [fromEmail, setFromEmail] = useState('');
  const [subject, setSubject] = useState('');
  const [bodyText, setBodyText] = useState('');
  const [kind, setKind] = useState('marketing');
  const [consentEmail, setConsentEmail] = useState('');
  const [consentSource, setConsentSource] = useState('');
  const [consentStatus, setConsentStatus] = useState<any>(null);

  const load = useCallback(async () => {
    const [s, a, sup] = await Promise.all([
      api('/api/email/provider-status').catch(() => null),
      api('/api/email/attempts').catch(() => ({ attempts: [] })),
      api('/api/email/suppressions').catch(() => ({ suppressions: [] })),
    ]);
    setStatus(s);
    setAttempts(a.attempts || []);
    setSuppressions(sup.suppressions || []);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="space-y-4">
      {banners}
      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Email sending</h2>
        {status && (
          <div className="text-sm text-slate-300">
            <p>{status.note}</p>
            <p className="text-slate-400">
              Provider: {status.providerConfigured ? status.providerName : 'not configured'} ·
              unsubscribe: {status.unsubscribeConfigured ? 'configured' : 'not configured'}
            </p>
            {(status.domains || []).map((d: any) => (
              <p key={d.id} className="text-slate-400">
                {d.domain} · {d.status} · SPF {d.spfStatus} · DKIM {d.dkimStatus} · DMARC {d.dmarcStatus}
                {' '}· {d.sendable ? 'sendable' : 'not sendable (SPF/DKIM/DMARC gate)'}
              </p>
            ))}
            {(status.domains || []).length === 0 && (
              <p className="text-amber-200">
                No sending domain registered — add and verify one (SPF/DKIM/DMARC)
                in the sender/domain setup before sending.
              </p>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="To email" value={toEmail} onChange={(e) => setToEmail(e.target.value)}  aria-label="To email"/>
          <input className={inputCls} placeholder="From email (verified domain)" value={fromEmail} onChange={(e) => setFromEmail(e.target.value)}  aria-label="From email (verified domain)"/>
          <input className={inputCls} placeholder="Subject" value={subject} onChange={(e) => setSubject(e.target.value)}  aria-label="Subject"/>
          <select className={inputCls} value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind">
            <option value="marketing">Marketing (consent required)</option>
            <option value="transactional">Transactional</option>
          </select>
        </div>
        <textarea
          className={`${inputCls} w-full`}
          rows={4}
          placeholder="Email body (unsubscribe footer is added automatically for marketing)"
          value={bodyText}
          onChange={(e) => setBodyText(e.target.value)}
         aria-label="Email body (unsubscribe footer is added automatically for marketing)"/>
        <button className={primaryCls} disabled={!toEmail || !fromEmail || !subject || !bodyText}
          onClick={() => act(async () => {
            const r = await post('/api/email/send', {
              toEmail, fromEmail, subject, bodyText, kind,
              idempotencyKey: `ui:${Date.now()}:${toEmail}`,
            });
            await load();
            return r;
          }, 'Email queued on the durable queue; gates are re-checked at send time.')}>
          Queue email
        </button>
        {attempts.slice(0, 20).map((a) => (
          <div key={a.id} className="text-sm text-slate-400">
            #{a.id} · {a.toEmail} · {a.status}
            {a.errorCode ? ` · ${a.errorCode}: ${a.errorMessage}` : ''}
            {a.providerMessageId ? ` · provider ${a.providerMessageId}` : ''}
          </div>
        ))}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Email consent &amp; suppression</h2>
        <p className="text-sm text-slate-400">
          Marketing email needs a granted consent record with source/date and no
          active suppression. Unsubscribes suppress automatically.
        </p>
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Email" value={consentEmail} onChange={(e) => setConsentEmail(e.target.value)}  aria-label="Email"/>
          <input className={inputCls} placeholder="Consent source (e.g. website form 2026-12-01)" value={consentSource} onChange={(e) => setConsentSource(e.target.value)}  aria-label="Consent source (e.g. website form 2026-12-01)"/>
          <button className={btnCls} disabled={!consentEmail || !consentSource} onClick={() => act(async () => {
            await post('/api/email/consents', { email: consentEmail, source: consentSource, status: 'granted' });
            await load();
          }, 'Email consent recorded.')}>Record consent</button>
          <button className={btnCls} disabled={!consentEmail} onClick={() => act(async () => {
            const r = await api(`/api/email/consents/status?email=${encodeURIComponent(consentEmail)}`);
            setConsentStatus(r);
            return r;
          })}>Check status</button>
          <button className={btnCls} disabled={!consentEmail} onClick={() => act(async () => {
            await post('/api/email/suppressions', { email: consentEmail, reason: 'manual', source: 'manual' });
            await load();
          }, 'Recipient suppressed.')}>Suppress</button>
        </div>
        {consentStatus && (
          <p className="text-sm text-slate-300">
            {consentStatus.email}: consent {consentStatus.consentStatus} ·
            suppressed {consentStatus.suppressed ? 'yes' : 'no'}
          </p>
        )}
        {suppressions.filter((s) => !s.liftedAt).map((s) => (
          <div key={s.id} className="flex items-center justify-between gap-2 text-sm text-slate-300">
            <span>{s.email} · {s.reason} · {s.source}</span>
            <button className={btnCls} onClick={() => act(async () => {
              await api(`/api/email/suppressions/${s.id}`, { method: 'DELETE' });
              await load();
            }, 'Suppression lifted.')}>Lift</button>
          </div>
        ))}
      </section>
    </div>
  );
}
