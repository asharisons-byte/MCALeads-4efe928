import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sprint 5 batch A UI (MCA-036/037/038): Calling / Inbound.
 *
 * Honest labels throughout: Sophia runs on the local home PC, inbound
 * media arrives over the Telnyx SIP trunk direct to that PC, and the
 * agent is Online only with a fresh outbound heartbeat (not proof of
 * SIP registration); SIP credentials are never entered here;
 * voicemail audio stays
 * at Telnyx (metadata + on-demand transcription here); number
 * reputation is "unknown" until a provider signal or named manual
 * attestation; the dialer never dials without gates + a ready agent,
 * and blocked items show the gate reason.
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
const post = (path: string, payload: any = {}) =>
  api(path, { method: 'POST', body: JSON.stringify(payload) });
const patch = (path: string, payload: any) =>
  api(path, { method: 'PATCH', body: JSON.stringify(payload) });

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
  return { act, banners };
}

export function CallingPanel() {
  const { act, banners } = useAction();
  const [agents, setAgents] = useState<any[]>([]);
  const [agentMeta, setAgentMeta] = useState<any>(null);
  const [inbound, setInbound] = useState<any[]>([]);
  const [voicemail, setVoicemail] = useState<any[]>([]);
  const [tasks, setTasks] = useState<any[]>([]);
  const [pools, setPools] = useState<any[]>([]);
  const [sessions, setSessions] = useState<any[]>([]);
  const [dispositions, setDispositions] = useState<string[]>([]);
  const [storeAvailable, setStoreAvailable] = useState(true);
  const [loading, setLoading] = useState(true);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [agentName, setAgentName] = useState('');
  const [poolName, setPoolName] = useState('');
  const [poolPhones, setPoolPhones] = useState<Record<string, string>>({});
  const [sessionName, setSessionName] = useState('');
  const [sessionLeadIds, setSessionLeadIds] = useState('');
  const [sessionPoolId, setSessionPoolId] = useState('');
  const [sessionItems, setSessionItems] = useState<Record<string, any[]>>({});
  const [itemDisposition, setItemDisposition] = useState<Record<string, string>>({});
  const [transcripts, setTranscripts] = useState<Record<string, string>>({});
  const [routingConfigs, setRoutingConfigs] = useState<any[]>([]);
  const [sipStatus, setSipStatus] = useState<any>(null);
  const [sipForm, setSipForm] = useState<any>({
    id: '', name: 'Main line', calledNumberE164: '', greeting: '',
    sipDestination: '', sipTrunkId: '', sipTrunkName: '',
    sipRingTimeoutSeconds: '30', sipFallbackMode: 'ivr',
    sipNoAnswerAction: 'voicemail',
  });

  const load = useCallback(async () => {
    setLoading(true);
    const result = await act(async () => {
      const [a, i, v, t, p, d, r] = await Promise.all([
        api('/api/calling/agents'),
        api('/api/calling/inbound?limit=50'),
        api('/api/calling/voicemail'),
        api('/api/calling/tasks'),
        api('/api/calling/pools'),
        api('/api/calling/dialer/sessions'),
        api('/api/calling/routing-configs'),
      ]);
      return { a, i, v, t, p, d, r };
    });
    if (result) {
      setAgents(result.a.agents || []);
      setAgentMeta(result.a);
      setInbound(result.i.calls || []);
      setVoicemail(result.v.voicemails || []);
      setTasks(result.t.tasks || []);
      setPools(result.p.pools || []);
      setSessions(result.d.sessions || []);
      setDispositions(result.d.dispositions || []);
      setRoutingConfigs(result.r.configs || []);
      setSipStatus(result.r.sipTrunkStatus || null);
      setStoreAvailable(
        result.a.storeAvailable !== false && result.i.storeAvailable !== false
      );
    }
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const refresh = async (fn: () => Promise<any>, done?: string) => {
    const result = await act(fn, done);
    if (result) await load();
    return result;
  };

  return (
    <div className="space-y-4">
      {banners}
      {!storeAvailable && (
        <div className="rounded border border-amber-900 bg-amber-950/40 p-3 text-sm text-amber-200">
          Calling storage is not available yet (migration 0013 not applied in this
          environment). Lists are empty and changes will fail closed — nothing here is
          simulated.
        </div>
      )}
      {loading && <p className="text-sm text-slate-400">Loading calling…</p>}

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Sophia agent (local home PC)</h2>
        <p className="text-sm text-slate-400">
          Sophia runs on your home PC and inbound calls reach it over the Telnyx
          <strong> SIP trunk</strong>. The PC agent connects <strong>outbound</strong> to this
          app (register / heartbeat / poll / post-call sync). Online means a heartbeat
          within {agentMeta?.heartbeatFreshSeconds ?? 90}s — that is not proof the SIP
          endpoint is registered; only a test call proves that.
          {agentMeta && !agentMeta.aiBackendConfigured &&
            ' AI_BACKEND_URL is not configured in this environment, so AI dialling fails closed.'}
        </p>
        {agents.length === 0 && (
          <p className="text-sm text-slate-400">
            No agent registered yet. Register one, then put the one-time token in the PC
            agent config. Until the agent is online, SIP calls are expected to no-answer
            and are logged as missed with a callback task.
          </p>
        )}
        {agents.map((a) => (
          <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="text-slate-200">
              {a.name} <span className="text-slate-500">({a.agentKey})</span>
            </span>
            <span className={a.online ? 'text-emerald-300' : 'text-amber-300'}>
              {a.online ? '● Online' : '○ Offline'}
              {a.heartbeatAgeSeconds != null && ` · heartbeat ${a.heartbeatAgeSeconds}s ago`}
              {a.status === 'revoked' && ' · revoked'}
            </span>
            {a.status !== 'revoked' && (
              <button className={btnCls}
                onClick={() => refresh(() => post(`/api/calling/agents/${a.id}/revoke`), 'Agent revoked.')}>
                Revoke
              </button>
            )}
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Agent name (e.g. Home PC)"
            value={agentName} onChange={(e) => setAgentName(e.target.value)}  aria-label="Agent name (e.g. Home PC)"/>
          <button className={primaryCls} disabled={!agentName.trim()}
            onClick={async () => {
              const result = await refresh(
                () => post('/api/calling/agents', { name: agentName }),
                'Agent registered. Copy the token now — it is shown once.'
              );
              if (result?.agentToken) setNewToken(result.agentToken);
              setAgentName('');
            }}>
            Register agent
          </button>
          <button className={btnCls} onClick={load}>Refresh status</button>
        </div>
        {newToken && (
          <div className="rounded border border-emerald-900 bg-emerald-950/40 p-3 text-sm text-emerald-100 break-all">
            PC agent token (shown once, store it in the PC agent config): {newToken}
          </div>
        )}
      </section>


      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">SIP trunk (Telnyx → home-PC Sophia)</h2>
        <p className="text-sm text-slate-400">
          Inbound media is delivered by the Telnyx SIP trunk direct to Sophia on the
          home PC. This app records the SIP destination/trunk reference and the agent
          heartbeat state, and logs no-answer causes — it cannot reroute a SIP leg
          already delivered to the PC. IVR/voicemail media fallback needs Telnyx
          no-answer/failover routing to a Voice API leg (verify in the Telnyx portal).
          <strong> Never enter SIP credentials/passwords here</strong> — they stay in
          Telnyx and on the home PC only.
        </p>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <span className={sipStatus?.agentOnline ? 'text-emerald-300' : 'text-amber-300'}>
            {sipStatus?.agentOnline ? '● Agent online (fresh heartbeat)' : '○ Agent offline / no fresh heartbeat'}
          </span>
          <span className={sipStatus?.destinationConfigured ? 'text-emerald-300' : 'text-amber-300'}>
            {sipStatus?.destinationConfigured
              ? '● SIP destination configured'
              : '○ No SIP destination configured yet'}
          </span>
          <span className="text-slate-300">
            {sipStatus?.lastInboundViaSip
              ? `Last inbound via SIP: ${sipStatus.lastInboundViaSip.fromNumber || 'unknown'} · ` +
                `${sipStatus.lastInboundViaSip.routingDecision} · ${sipStatus.lastInboundViaSip.status}` +
                (sipStatus.lastInboundViaSip.startedAt
                  ? ` · ${new Date(sipStatus.lastInboundViaSip.startedAt).toLocaleString()}`
                  : '')
              : 'No inbound call via SIP logged yet'}
          </span>
        </div>
        {routingConfigs.map((c) => (
          <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              <span className="text-slate-100">{c.name}</span>
              {c.calledNumberE164 && ` · ${c.calledNumberE164}`}
              {c.sipDestination
                ? ` · SIP ${c.sipDestination}` +
                  (c.sipTrunkName || c.sipTrunkId ? ` (${c.sipTrunkName || c.sipTrunkId})` : '') +
                  ` · ring ${c.sipRingTimeoutSeconds ?? '—'}s · fallback ${c.sipFallbackMode || 'ivr'}` +
                  ` · no-answer ${c.sipNoAnswerAction || 'voicemail'}`
                : ' · no SIP destination recorded'}
            </span>
            <button className={btnCls} onClick={() => setSipForm({
              id: String(c.id), name: c.name || '',
              calledNumberE164: c.calledNumberE164 || '',
              greeting: c.greeting || '',
              sipDestination: c.sipDestination || '',
              sipTrunkId: c.sipTrunkId || '', sipTrunkName: c.sipTrunkName || '',
              sipRingTimeoutSeconds: c.sipRingTimeoutSeconds ?? '30',
              sipFallbackMode: c.sipFallbackMode || 'ivr',
              sipNoAnswerAction: c.sipNoAnswerAction || 'voicemail',
            })}>Edit SIP routing</button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Config name" value={sipForm.name}
            onChange={(e) => setSipForm({ ...sipForm, name: e.target.value })}  aria-label="Config name"/>
          <input className={inputCls} placeholder="Called number +1…" value={sipForm.calledNumberE164}
            onChange={(e) => setSipForm({ ...sipForm, calledNumberE164: e.target.value })}  aria-label="Called number +1"/>
          <input className={inputCls} placeholder="SIP destination e.g. sip:sophia@host"
            value={sipForm.sipDestination}
            onChange={(e) => setSipForm({ ...sipForm, sipDestination: e.target.value })}  aria-label="SIP destination e.g. sip:sophia@host"/>
          <input className={inputCls} placeholder="SIP trunk ID (reference only)"
            value={sipForm.sipTrunkId}
            onChange={(e) => setSipForm({ ...sipForm, sipTrunkId: e.target.value })}  aria-label="SIP trunk ID (reference only)"/>
          <input className={inputCls} placeholder="SIP trunk name"
            value={sipForm.sipTrunkName}
            onChange={(e) => setSipForm({ ...sipForm, sipTrunkName: e.target.value })}  aria-label="SIP trunk name"/>
          <label className="flex items-center gap-1 text-sm text-slate-400">
            Ring timeout (s)
            <input className={inputCls} type="number" min={5} max={300}
              value={sipForm.sipRingTimeoutSeconds}
              onChange={(e) => setSipForm({ ...sipForm, sipRingTimeoutSeconds: e.target.value })}  aria-label="Sip ring timeout seconds"/>
          </label>
          <label className="flex items-center gap-1 text-sm text-slate-400">
            Agent-offline fallback
            <select className={inputCls} value={sipForm.sipFallbackMode}
              onChange={(e) => setSipForm({ ...sipForm, sipFallbackMode: e.target.value })} aria-label="Sip fallback mode">
              <option value="ivr">IVR (failover leg)</option>
              <option value="voicemail">Voicemail (failover leg)</option>
            </select>
          </label>
          <label className="flex items-center gap-1 text-sm text-slate-400">
            No-answer action
            <select className={inputCls} value={sipForm.sipNoAnswerAction}
              onChange={(e) => setSipForm({ ...sipForm, sipNoAnswerAction: e.target.value })} aria-label="Sip no answer action">
              <option value="voicemail">Voicemail + callback task</option>
              <option value="ivr">IVR + callback task</option>
              <option value="task_only">Callback task only</option>
            </select>
          </label>
          <button className={primaryCls}
            disabled={!sipForm.name.trim() || !sipForm.sipDestination.trim()}
            onClick={async () => {
              const payload = {
                name: sipForm.name,
                calledNumberE164: sipForm.calledNumberE164 || null,
                ...(sipForm.greeting ? { greeting: sipForm.greeting } : {}),
                sipDestination: sipForm.sipDestination,
                sipTrunkId: sipForm.sipTrunkId || null,
                sipTrunkName: sipForm.sipTrunkName || null,
                sipRingTimeoutSeconds: Number(sipForm.sipRingTimeoutSeconds) || null,
                sipFallbackMode: sipForm.sipFallbackMode,
                sipNoAnswerAction: sipForm.sipNoAnswerAction,
              };
              const result = await refresh(
                () => sipForm.id
                  ? patch(`/api/calling/routing-configs/${sipForm.id}`, payload)
                  : post('/api/calling/routing-configs', payload),
                'SIP routing saved. This records the destination in MCA only — Telnyx trunk and PC registration must still be verified with a test call.'
              );
              if (result) setSipForm({ ...sipForm, id: '' });
            }}>
            {sipForm.id ? 'Save SIP routing' : 'Add SIP routing'}
          </button>
          {sipForm.id && (
            <button className={btnCls} onClick={() => setSipForm({ ...sipForm, id: '' })}>
              Cancel edit
            </button>
          )}
        </div>
        <p className="text-xs text-slate-500">
          Destination must be a SIP URI / registered endpoint identifier as the trunk
          presents it (e.g. sip:user@host). A destination with an embedded password is
          refused. Ring timeout is the expectation MCA records — the actual no-answer
          timing is set in Telnyx / on the PC and must be verified there.
        </p>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Inbound calls</h2>
        {inbound.length === 0 && <p className="text-sm text-slate-400">No inbound calls logged yet.</p>}
        {inbound.map((c) => (
          <div key={c.id} className="text-sm text-slate-300">
            <span className="text-slate-100">{c.fromNumber || 'Unknown caller'}</span>
            {' → '}{c.toNumber || 'your number'} · {c.routingDecision} · {c.status}
            {c.transport && ` · via ${c.transport === 'sip_trunk' ? 'SIP trunk' : 'Call Control'}`}
            {c.sipDestination && ` · ${c.sipDestination}`}
            {c.sipResponseCode && ` · SIP ${c.sipResponseCode}`}
            {c.ivrChoice && ` · pressed ${c.ivrChoice}`}
            {c.disposition && ` · ${c.disposition}`}
            <div className="text-xs text-slate-500">{c.routingReason}</div>
          </div>
        ))}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Voicemail</h2>
        <p className="text-sm text-slate-400">
          Audio is stored by Telnyx, not in this app. Transcription is on demand and only
          stored if you ask for it.
        </p>
        {voicemail.length === 0 && <p className="text-sm text-slate-400">No voicemail messages.</p>}
        {voicemail.map((v) => (
          <div key={v.id} className="space-y-1 text-sm text-slate-300">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <span className="text-slate-100">{v.fromNumber || 'Unknown caller'}</span>
                {' · '}{v.status}
                {v.durationSeconds != null && ` · ${v.durationSeconds}s`}
                {v.taskId && ` · callback task #${v.taskId}`}
              </span>
              <span className="flex gap-1">
                <button className={btnCls}
                  onClick={async () => {
                    const result = await act(() =>
                      post(`/api/calling/voicemail/${v.id}/transcribe`, { storeTranscript: true })
                    );
                    if (result?.transcript) {
                      setTranscripts((prev) => ({ ...prev, [v.id]: result.transcript }));
                      await load();
                    }
                  }}>
                  Transcribe
                </button>
                {v.status === 'new' && (
                  <button className={btnCls}
                    onClick={() => refresh(
                      () => patch(`/api/calling/voicemail/${v.id}`, { status: 'listened' }),
                      'Marked listened.'
                    )}>
                    Mark listened
                  </button>
                )}
              </span>
            </div>
            {(transcripts[v.id] || v.transcriptText) && (
              <p className="text-xs text-slate-400">{transcripts[v.id] || v.transcriptText}</p>
            )}
          </div>
        ))}
        {tasks.filter((t) => t.status === 'open').length > 0 && (
          <div className="border-t border-slate-800 pt-2">
            <h3 className="text-sm font-medium text-slate-200">Open callback tasks</h3>
            {tasks.filter((t) => t.status === 'open').map((t) => (
              <div key={t.id} className="flex items-center justify-between gap-2 text-sm text-slate-300">
                <span>{t.title}{t.dueAt && ` · due ${new Date(t.dueAt).toLocaleString()}`}</span>
                <button className={btnCls}
                  onClick={() => refresh(
                    () => patch(`/api/calling/tasks/${t.id}`, { status: 'done' }),
                    'Task done.'
                  )}>
                  Done
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Number pools &amp; reputation</h2>
        <p className="text-sm text-slate-400">
          Only verified sender-registry numbers can join a pool. Reputation stays
          “unknown” until a provider signal or a named manual attestation records
          otherwise — it is never invented. Flagged numbers are quarantined and the
          dialer fails closed rather than dialling from them.
        </p>
        {pools.map((pool) => (
          <div key={pool.id} className="space-y-2 border-t border-slate-800 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="text-slate-100">
                {pool.name} <span className="text-slate-500">
                  ({pool.purpose}, {pool.rotationStrategy}
                  {pool.localPresence ? ', local presence' : ''})
                </span>
              </span>
              <span className="text-slate-400">
                {pool.memberCounts.active} active · {pool.memberCounts.paused} paused ·{' '}
                {pool.memberCounts.quarantined} quarantined
              </span>
            </div>
            {(pool.members || []).map((m: any) => (
              <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
                <span>
                  {m.phoneE164} · {m.status} · reputation: {m.reputationStatus}
                  {m.reputationSource !== 'unknown' && ` (${m.reputationSource})`}
                  {m.quarantineReason && <span className="text-amber-300"> · {m.quarantineReason}</span>}
                </span>
                <span className="flex gap-1">
                  {m.status !== 'paused' && (
                    <button className={btnCls} onClick={() => refresh(
                      () => patch(`/api/calling/pool-members/${m.id}/status`, { status: 'paused' }),
                      'Number paused.')}>Pause</button>
                  )}
                  {m.status !== 'quarantined' && (
                    <button className={btnCls} onClick={() => refresh(
                      () => patch(`/api/calling/pool-members/${m.id}/status`,
                        { status: 'quarantined', reason: 'Quarantined manually from Calling tab' }),
                      'Number quarantined.')}>Quarantine</button>
                  )}
                  {m.status !== 'active' && (
                    <button className={btnCls} onClick={() => refresh(
                      () => patch(`/api/calling/pool-members/${m.id}/status`,
                        { status: 'active', acknowledgeFlag: true }),
                      'Number released.')}>Release</button>
                  )}
                  <button className={btnCls} onClick={() => refresh(
                    () => post(`/api/calling/pool-members/${m.id}/reputation`, {
                      signal: 'flagged_spam', source: 'manual',
                      detail: 'Flagged manually from Calling tab (operator attestation)',
                    }),
                    'Spam flag recorded and number quarantined.')}>
                    Flag as spam (attest)
                  </button>
                </span>
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <input className={inputCls} placeholder="Verified number +1…"
                value={poolPhones[pool.id] || ''}
                onChange={(e) => setPoolPhones((prev) => ({ ...prev, [pool.id]: e.target.value }))}  aria-label="Verified number +1"/>
              <button className={btnCls} disabled={!poolPhones[pool.id]}
                onClick={() => refresh(
                  () => post(`/api/calling/pools/${pool.id}/members`,
                    { phoneE164: poolPhones[pool.id] }),
                  'Number added to pool.')}>
                Add verified number
              </button>
            </div>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="New pool name"
            value={poolName} onChange={(e) => setPoolName(e.target.value)}  aria-label="New pool name"/>
          <button className={primaryCls} disabled={!poolName.trim()}
            onClick={async () => {
              await refresh(() => post('/api/calling/pools', { name: poolName }), 'Pool created.');
              setPoolName('');
            }}>
            Create pool
          </button>
        </div>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Power dialer</h2>
        <p className="text-sm text-slate-400">
          Every dial re-checks consent, quiet hours/frequency caps, plan cap and pool
          availability, and needs a ready agent plus concurrency headroom — no auto-dial
          otherwise. Blocked leads show the exact gate reason.
        </p>
        {sessions.map((s) => (
          <div key={s.id} className="space-y-2 border-t border-slate-800 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="text-slate-100">
                {s.name} <span className="text-slate-500">
                  · {s.status} · {s.progress.done}/{s.progress.total} done
                  {s.agentReady ? ' · agent ready' : ' · agent not ready'}
                </span>
              </span>
              <span className="flex flex-wrap gap-1">
                {['draft', 'paused'].includes(s.status) && (
                  <button className={primaryCls} onClick={() => refresh(
                    () => post(`/api/calling/dialer/sessions/${s.id}/start`, { agentReady: true }),
                    'Session started (agent ready).')}>Start (agent ready)</button>
                )}
                {s.status === 'running' && (
                  <>
                    <button className={primaryCls} onClick={async () => {
                      const result = await refresh(
                        () => post(`/api/calling/dialer/sessions/${s.id}/advance`),
                        'Dialer advanced.');
                      if (result?.items) {
                        setSessionItems((prev) => ({ ...prev, [s.id]: result.items }));
                      }
                    }}>Dial next</button>
                    <button className={btnCls} onClick={() => refresh(
                      () => post(`/api/calling/dialer/sessions/${s.id}/pause`), 'Session paused.')}>
                      Pause</button>
                  </>
                )}
                {!['completed', 'cancelled'].includes(s.status) && (
                  <button className={btnCls} onClick={() => refresh(
                    () => post(`/api/calling/dialer/sessions/${s.id}/cancel`), 'Session cancelled.')}>
                    Cancel</button>
                )}
                <button className={btnCls} onClick={async () => {
                  const result = await act(() => api(`/api/calling/dialer/sessions/${s.id}`));
                  if (result?.items) {
                    setSessionItems((prev) => ({ ...prev, [s.id]: result.items }));
                  }
                }}>Queue</button>
              </span>
            </div>
            {Object.keys(s.progress.dispositions || {}).length > 0 && (
              <p className="text-xs text-slate-400">
                Dispositions: {Object.entries(s.progress.dispositions)
                  .map(([k, v]) => `${k} ×${v}`).join(' · ')}
              </p>
            )}
            {(sessionItems[s.id] || []).map((item: any) => (
              <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
                <span>
                  Lead {item.leadId} · {item.phoneE164 || 'no phone'} · {item.status}
                  {item.fromNumber && ` · from ${item.fromNumber}`}
                  {item.amdResult && ` · AMD ${item.amdResult}`}
                  {item.blockReason && <span className="text-amber-300"> · {item.blockReason}</span>}
                  {item.disposition && ` · ${item.disposition}`}
                </span>
                {['dialing', 'answered', 'wrap_up'].includes(item.status) && (
                  <span className="flex gap-1">
                    <select className={inputCls}
                      value={itemDisposition[item.id] || 'connected_interested'}
                      onChange={(e) =>
                        setItemDisposition((prev) => ({ ...prev, [item.id]: e.target.value }))}>
                      {dispositions.map((d) => (
                        <option key={d} value={d}>{d}</option>
                      ))}
                    </select>
                    <button className={btnCls} onClick={() => refresh(
                      () => post(`/api/calling/dialer/items/${item.id}/disposition`,
                        { disposition: itemDisposition[item.id] || 'connected_interested' }),
                      'Disposition recorded.')}>
                      Wrap up
                    </button>
                  </span>
                )}
              </div>
            ))}
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Session name"
            value={sessionName} onChange={(e) => setSessionName(e.target.value)}  aria-label="Session name"/>
          <input className={inputCls} placeholder="Lead IDs, comma separated"
            value={sessionLeadIds} onChange={(e) => setSessionLeadIds(e.target.value)}  aria-label="Lead IDs, comma separated"/>
          <select className={inputCls} value={sessionPoolId}
            onChange={(e) => setSessionPoolId(e.target.value)} aria-label="Session pool id">
            <option value="">No pool (backend default caller ID)</option>
            {pools.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
          <button className={primaryCls}
            disabled={!sessionName.trim() || !sessionLeadIds.trim()}
            onClick={async () => {
              await refresh(() => post('/api/calling/dialer/sessions', {
                name: sessionName,
                audienceType: 'lead_ids',
                leadIds: sessionLeadIds.split(/[,\s]+/).filter(Boolean),
                poolId: sessionPoolId ? Number(sessionPoolId) : null,
              }), 'Dialer session created (draft — start it when an agent is ready).');
              setSessionName('');
              setSessionLeadIds('');
            }}>
            Create session
          </button>
        </div>
      </section>
    </div>
  );
}
