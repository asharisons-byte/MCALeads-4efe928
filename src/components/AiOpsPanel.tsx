import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';
import { CostAttributionPanel } from './CostAttributionPanel.js';

/**
 * Sprint 5 batch B UI (MCA-040..043): AI Ops.
 *
 * Honest labels throughout: bot/prefetch clicks are flagged and shown
 * separately (never counted as human), eval scores exist only when a
 * provider is configured and ran, disclosure violations are shown as
 * violations, AMD unknown is never shown as human, cost is shown only
 * from metered usage × configured rates, and agent external actions
 * sit in the approval queue until a manager approves — approval
 * queues the action on the gated durable queue, it does not send
 * instantly.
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

export function AiOpsPanel() {
  const { act, banners } = useAction();
  const [loading, setLoading] = useState(true);
  const [storeAvailable, setStoreAvailable] = useState(true);
  const [links, setLinks] = useState<any[]>([]);
  const [attribution, setAttribution] = useState<any>(null);
  const [sla, setSla] = useState<any>(null);
  const [configs, setConfigs] = useState<any[]>([]);
  const [configMeta, setConfigMeta] = useState<any>(null);
  const [evalCases, setEvalCases] = useState<any[]>([]);
  const [disclosure, setDisclosure] = useState<any>(null);
  const [amd, setAmd] = useState<any>(null);
  const [handoffs, setHandoffs] = useState<any[]>([]);
  const [qa, setQa] = useState<any>(null);
  const [cost, setCost] = useState<any>(null);
  const [agents, setAgents] = useState<any[]>([]);
  const [toolCatalogue, setToolCatalogue] = useState<any[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [approvals, setApprovals] = useState<any[]>([]);
  const [runDetail, setRunDetail] = useState<any>(null);

  const [linkUrl, setLinkUrl] = useState('');
  const [linkChannel, setLinkChannel] = useState('sms');
  const [linkLeadId, setLinkLeadId] = useState('');
  const [slaKey, setSlaKey] = useState('');
  const [slaLeadId, setSlaLeadId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [disclosureScript, setDisclosureScript] = useState('');
  const [amdPolicy, setAmdPolicy] = useState('hangup');
  const [dropScript, setDropScript] = useState('');
  const [evalName, setEvalName] = useState('');
  const [evalInput, setEvalInput] = useState('');
  const [evalMustInclude, setEvalMustInclude] = useState('');
  const [agentName, setAgentName] = useState('');
  const [agentTools, setAgentTools] = useState('');
  const [runAgentId, setRunAgentId] = useState('');
  const [runSteps, setRunSteps] = useState('[{"tool":"sla_status","args":{}}]');
  const [qaScores, setQaScores] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    const result = await act(async () => {
      const [l, a, s, c, e, d, amdRes, h, q, ag, r, ap] = await Promise.all([
        api('/api/ai-ops/links'),
        api('/api/ai-ops/links/attribution'),
        api('/api/ai-ops/sla'),
        api('/api/ai-ops/sophia-config'),
        api('/api/ai-ops/evals/cases'),
        api('/api/ai-ops/disclosure-logs'),
        api('/api/ai-ops/amd-decisions'),
        api('/api/ai-ops/handoffs'),
        api('/api/ai-ops/qa-reviews'),
        api('/api/ai-ops/agents'),
        api('/api/ai-ops/agent-runs'),
        api('/api/ai-ops/approvals'),
      ]);
      // Cost is manager-only; a 403 there must not blank the panel.
      const costRes = await api('/api/ai-ops/cost-per-conversation').catch(() => null);
      return { l, a, s, c, e, d, amdRes, h, q, ag, r, ap, costRes };
    });
    if (result) {
      setLinks(result.l.links || []);
      setAttribution(result.a);
      setSla(result.s);
      setConfigs(result.c.configs || []);
      setConfigMeta(result.c);
      setEvalCases(result.e.evalCases || []);
      setDisclosure(result.d);
      setAmd(result.amdRes);
      setHandoffs(result.h.handoffs || []);
      setQa(result.q);
      setAgents(result.ag.agents || []);
      setToolCatalogue(result.ag.toolCatalogue || []);
      setRuns(result.r.runs || []);
      setApprovals(result.ap.approvals || []);
      setCost(result.costRes);
      setStoreAvailable(result.l.storeAvailable !== false && result.c.storeAvailable !== false);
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
          AI Ops storage is not available yet (migration 0013 batch B not applied in this
          environment). Lists are empty and changes will fail closed — nothing here is simulated.
        </div>
      )}
      {loading && <p className="text-sm text-slate-400">Loading AI Ops…</p>}

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Tracked links (SMS / email)</h2>
        <p className="text-sm text-slate-400">
          Short links resolve at <code>/l/&#123;code&#125;</code>. Mail-scanner, link-preview and
          prefetch clicks are flagged and shown separately — they are never counted as human clicks.
        </p>
        {attribution && (
          <p className="text-sm text-slate-300">
            Totals: {attribution.totals.human} human · {attribution.totals.bot} bot ·{' '}
            {attribution.totals.prefetch} prefetch · {attribution.totals.uniqueIpHashes} unique IP hashes
          </p>
        )}
        {links.map((link) => (
          <div key={link.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              <span className="text-slate-100">{link.shortUrl}</span> → {link.destinationUrl}
              {' · '}{link.channel} · {link.status}
              {link.campaignId && ` · campaign ${link.campaignId}`}
              {link.leadId && ` · lead ${link.leadId}`}
              {' · '}{link.clicks.human} human / {link.clicks.bot} bot / {link.clicks.prefetch} prefetch
            </span>
            <button className={btnCls} onClick={() => refresh(
              () => patch(`/api/ai-ops/links/${link.id}/status`,
                { status: link.status === 'active' ? 'disabled' : 'active' }),
              'Link updated.')}>
              {link.status === 'active' ? 'Disable' : 'Enable'}
            </button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Destination URL https://…"
            value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)}  aria-label="Destination URL https://"/>
          <select className={inputCls} value={linkChannel} onChange={(e) => setLinkChannel(e.target.value)} aria-label="Link channel">
            <option value="sms">SMS</option>
            <option value="email">Email</option>
            <option value="other">Other</option>
          </select>
          <input className={inputCls} placeholder="Lead ID (optional)"
            value={linkLeadId} onChange={(e) => setLinkLeadId(e.target.value)}  aria-label="Lead ID (optional)"/>
          <button className={primaryCls} disabled={!linkUrl.trim()}
            onClick={async () => {
              await refresh(() => post('/api/ai-ops/links', {
                destinationUrl: linkUrl, channel: linkChannel,
                leadId: linkLeadId ? Number(linkLeadId) : null,
              }), 'Tracked link created.');
              setLinkUrl('');
            }}>
            Create link
          </button>
        </div>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Conversation first-response SLA</h2>
        <p className="text-sm text-slate-400">
          Timers breach, then escalate, via the sweep (also cron-runnable). Unread counts are
          server counts from the inbox query, not browser estimates.
          {sla && sla.unreadAvailable && ` Unread SMS now: ${sla.unread?.totalUnread ?? 0}.`}
          {sla && !sla.unreadAvailable && ' Unread count unavailable right now (not shown as zero).'}
        </p>
        {sla && (
          <p className="text-sm text-slate-300">
            {sla.summary.total} timers · {sla.summary.overdue} overdue ·{' '}
            {Object.entries(sla.summary.byStatus || {}).map(([k, v]) => `${k} ${v}`).join(' · ')}
            {sla.summary.avgFirstResponseSeconds != null &&
              ` · avg first response ${sla.summary.avgFirstResponseSeconds}s`}
          </p>
        )}
        {(sla?.timers || []).map((t: any) => (
          <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              {t.conversationKey} · {t.channel} · {t.status}
              {t.assignedUserId && ` · assigned user ${t.assignedUserId}`}
              {t.dueAt && ` · due ${new Date(t.dueAt).toLocaleString()}`}
              {t.secondsToDue != null && t.secondsToDue < 0 &&
                <span className="text-amber-300"> · overdue {Math.abs(t.secondsToDue)}s</span>}
            </span>
            {['pending', 'breached', 'escalated'].includes(t.status) && (
              <button className={btnCls} onClick={() => refresh(
                () => post(`/api/ai-ops/sla/timers/${t.id}/respond`), 'First response recorded.')}>
                Mark responded
              </button>
            )}
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Conversation key (e.g. sms:+1…)"
            value={slaKey} onChange={(e) => setSlaKey(e.target.value)}  aria-label="Conversation key (e.g. sms:+1)"/>
          <input className={inputCls} placeholder="Lead ID (optional)"
            value={slaLeadId} onChange={(e) => setSlaLeadId(e.target.value)}  aria-label="Lead ID (optional)"/>
          <button className={primaryCls} disabled={!slaKey.trim()}
            onClick={async () => {
              await refresh(() => post('/api/ai-ops/sla/timers', {
                conversationKey: slaKey, channel: 'sms',
                leadId: slaLeadId ? Number(slaLeadId) : null,
              }), 'SLA timer started.');
              setSlaKey('');
            }}>
            Start timer
          </button>
          <button className={btnCls} onClick={() => refresh(
            () => post('/api/ai-ops/sla/sweep'), 'SLA sweep complete.')}>
            Run breach/escalation sweep
          </button>
        </div>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Sophia configuration &amp; evals</h2>
        <p className="text-sm text-slate-400">
          Versioned config for the home-PC Sophia agent (delivered on its outbound poll).
          Active version: {configMeta?.activeVersion ?? 'none published'}.
          {' '}{configMeta?.evalProvider?.note}
        </p>
        {configs.map((c) => (
          <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              v{c.version} · {c.status} · AMD {c.amdPolicy}
              {c.disclosureRequired ? ' · disclosure required' : ' · disclosure optional'}
              {c.evalGateRequired ? ' · eval gate on' : ''}
              {c.latestEvalRun
                ? ` · eval ${c.latestEvalRun.status}${c.latestEvalRun.scorePercent != null ? ` ${c.latestEvalRun.scorePercent}%` : ' (no score)'}`
                : ' · no eval run'}
            </span>
            <span className="flex flex-wrap gap-1">
              {c.status === 'draft' && (
                <button className={btnCls} onClick={() => refresh(
                  () => post(`/api/ai-ops/sophia-config/${c.id}/publish`), `v${c.version} published.`)}>
                  Publish
                </button>
              )}
              {c.status === 'superseded' && (
                <button className={btnCls} onClick={() => refresh(
                  () => post(`/api/ai-ops/sophia-config/${c.id}/rollback`), `Rolled back to v${c.version}.`)}>
                  Roll back to this
                </button>
              )}
              <button className={btnCls} onClick={() => refresh(
                () => post('/api/ai-ops/evals/runs', { configVersionId: c.id }),
                'Eval run recorded (unavailable with no score if no provider is configured).')}>
                Run evals
              </button>
            </span>
          </div>
        ))}
        <div className="grid gap-2">
          <textarea className={inputCls} placeholder="Sophia prompt for the new draft version"
            value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={3}  aria-label="Sophia prompt for the new draft version"/>
          <input className={inputCls} placeholder="AI disclosure script (required while disclosure is on)"
            value={disclosureScript} onChange={(e) => setDisclosureScript(e.target.value)}  aria-label="AI disclosure script (required while disclosure is on)"/>
          <div className="flex flex-wrap gap-2">
            <select className={inputCls} value={amdPolicy} onChange={(e) => setAmdPolicy(e.target.value)} aria-label="Amd policy">
              <option value="hangup">AMD machine → hangup</option>
              <option value="voicemail_drop">AMD machine → voicemail drop</option>
            </select>
            {amdPolicy === 'voicemail_drop' && (
              <input className={inputCls} placeholder="Voicemail-drop script"
                value={dropScript} onChange={(e) => setDropScript(e.target.value)}  aria-label="Voicemail-drop script"/>
            )}
            <button className={primaryCls} disabled={!prompt.trim()}
              onClick={async () => {
                await refresh(() => post('/api/ai-ops/sophia-config', {
                  prompt, disclosureScript, disclosureRequired: true,
                  amdPolicy, voicemailDropScript: dropScript || null,
                }), 'Config draft created.');
                setPrompt('');
              }}>
              Create draft version
            </button>
          </div>
        </div>
        <div className="border-t border-slate-800 pt-2">
          <h3 className="text-sm font-medium text-slate-200">Eval cases ({evalCases.length})</h3>
          {evalCases.map((c) => (
            <p key={c.id} className="text-sm text-slate-300">
              {c.name}: “{c.input}”
              {(c.expected?.mustInclude || []).length > 0 &&
                ` · must include: ${c.expected.mustInclude.join(', ')}`}
            </p>
          ))}
          <div className="flex flex-wrap gap-2 pt-1">
            <input className={inputCls} placeholder="Case name"
              value={evalName} onChange={(e) => setEvalName(e.target.value)}  aria-label="Case name"/>
            <input className={inputCls} placeholder="Caller input"
              value={evalInput} onChange={(e) => setEvalInput(e.target.value)}  aria-label="Caller input"/>
            <input className={inputCls} placeholder="Must include (comma separated)"
              value={evalMustInclude} onChange={(e) => setEvalMustInclude(e.target.value)}  aria-label="Must include (comma separated)"/>
            <button className={btnCls} disabled={!evalName.trim() || !evalInput.trim()}
              onClick={async () => {
                await refresh(() => post('/api/ai-ops/evals/cases', {
                  name: evalName, input: evalInput,
                  expected: {
                    mustInclude: evalMustInclude.split(',').map((s) => s.trim()).filter(Boolean),
                  },
                }), 'Eval case created.');
                setEvalName(''); setEvalInput(''); setEvalMustInclude('');
              }}>
              Add eval case
            </button>
          </div>
        </div>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Disclosure, AMD, handoff &amp; QA</h2>
        <p className="text-sm text-slate-400">
          {disclosure
            ? `Disclosure: ${disclosure.summary.disclosed}/${disclosure.summary.total} disclosed, ${disclosure.summary.violations} violations. `
            : ''}
          {amd
            ? `AMD: ${Object.entries(amd.summary.byResult || {}).map(([k, v]) => `${k} ${v}`).join(' · ') || 'no decisions yet'} (unknown is never treated as human).`
            : ''}
        </p>
        {(disclosure?.logs || []).filter((l: any) => l.violation).slice(0, 5).map((l: any) => (
          <p key={l.id} className="text-sm text-amber-300">
            Disclosure violation: {l.callRefType} {l.callRefId} (script v{l.scriptVersion ?? '—'})
          </p>
        ))}
        <h3 className="text-sm font-medium text-slate-200">Human handoff queue</h3>
        {handoffs.length === 0 && <p className="text-sm text-slate-400">No handoff requests.</p>}
        {handoffs.map((h) => (
          <div key={h.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              #{h.id} · {h.status} · {h.priority}
              {h.leadId && ` · lead ${h.leadId}`}
              {h.reason && ` · ${h.reason}`}
              {h.outcome && ` · outcome: ${h.outcome}`}
            </span>
            <span className="flex gap-1">
              {h.status === 'queued' && (
                <button className={btnCls} onClick={() => refresh(
                  () => post(`/api/ai-ops/handoffs/${h.id}/accept`), 'Handoff accepted.')}>
                  Accept
                </button>
              )}
              {['queued', 'accepted'].includes(h.status) && (
                <button className={btnCls} onClick={() => refresh(
                  () => post(`/api/ai-ops/handoffs/${h.id}/complete`,
                    { outcome: 'Handled by human operator' }), 'Handoff completed.')}>
                  Complete
                </button>
              )}
            </span>
          </div>
        ))}
        <h3 className="text-sm font-medium text-slate-200">
          QA review queue{qa ? ` — ${qa.summary.pending} pending, ${qa.summary.completed} completed` : ''}
          {qa?.summary?.averageOverallScore != null && `, avg ${qa.summary.averageOverallScore}/5`}
        </h3>
        <button className={btnCls} onClick={() => refresh(
          () => post('/api/ai-ops/qa-reviews/sample', { sampleSize: 5 }),
          'Sampled recent AI calls into the QA queue.')}>
          Sample 5 recent AI calls
        </button>
        {(qa?.reviews || []).map((q: any) => (
          <div key={q.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              {q.callRefType} {q.callRefId} · {q.status} · {q.sampleReason}
              {q.configVersion != null && ` · config v${q.configVersion}`}
              {q.overallScore != null && ` · score ${q.overallScore}/5`}
            </span>
            {q.status !== 'completed' && (
              <span className="flex items-center gap-1">
                <input className={inputCls} placeholder="Scores d,a,t,c,r (1-5)"
                  value={qaScores[q.id] || ''}
                  onChange={(e) => setQaScores((prev) => ({ ...prev, [q.id]: e.target.value }))}  aria-label="Scores d,a,t,c,r (1-5)"/>
                <button className={btnCls} disabled={!(qaScores[q.id] || '').trim()}
                  onClick={() => {
                    const parts = (qaScores[q.id] || '').split(/[,\s]+/).filter(Boolean).map(Number);
                    const dims = ['disclosure', 'accuracy', 'tone', 'compliance', 'resolution'];
                    const rubric: any = {};
                    dims.forEach((d, i) => { rubric[d] = parts[i]; });
                    refresh(() => post(`/api/ai-ops/qa-reviews/${q.id}/submit`, { rubric }),
                      'QA review submitted.');
                  }}>
                  Submit rubric
                </button>
              </span>
            )}
          </div>
        ))}
        {cost && (
          <div className="border-t border-slate-800 pt-2 text-sm text-slate-300">
            <h3 className="font-medium text-slate-200">Cost per conversation ({cost.periodKey})</h3>
            <p>
              {cost.costPerConversationUsd != null
                ? `$${cost.costPerConversationUsd} per conversation (${cost.conversations.total} conversations, $${cost.totalCostUsd} total).`
                : cost.note}
            </p>
            <p className="text-xs text-slate-500">
              {(cost.metrics || []).map((m: any) =>
                `${m.metric}: ${m.quantity}${m.costUsd != null ? ` = $${m.costUsd}` : ' (no rate configured)'}`).join(' · ')}
            </p>
          </div>
        )}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Server agents, runs &amp; approvals</h2>
        <p className="text-sm text-slate-400">
          Agents only use tools in their allowlist. External tools (send SMS/email, place AI
          call) never run directly — they wait here for a manager approval, then queue on the
          gated durable queue (not sent instantly).
        </p>
        <p className="text-xs text-slate-500">
          Tool catalogue: {toolCatalogue.map((t) => `${t.tool} (${t.kind})`).join(' · ')}
        </p>
        {agents.map((a) => (
          <p key={a.id} className="text-sm text-slate-300">
            <span className="text-slate-100">{a.name}</span> ({a.agentKey}) · {a.status} ·
            tools: {(a.allowedTools || []).join(', ')} · max {a.maxSteps} steps
          </p>
        ))}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Agent name"
            value={agentName} onChange={(e) => setAgentName(e.target.value)}  aria-label="Agent name"/>
          <input className={inputCls} placeholder="Tools, comma separated"
            value={agentTools} onChange={(e) => setAgentTools(e.target.value)}  aria-label="Tools, comma separated"/>
          <button className={primaryCls} disabled={!agentName.trim() || !agentTools.trim()}
            onClick={async () => {
              await refresh(() => post('/api/ai-ops/agents', {
                name: agentName,
                allowedTools: agentTools.split(',').map((s) => s.trim()).filter(Boolean),
              }), 'Server agent created.');
              setAgentName(''); setAgentTools('');
            }}>
            Create agent
          </button>
        </div>
        <div className="flex flex-wrap gap-2">
          <select className={inputCls} value={runAgentId} onChange={(e) => setRunAgentId(e.target.value)} aria-label="Run agent id">
            <option value="">Select agent…</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <input className={inputCls} placeholder='Steps JSON [{"tool":"sla_status","args":{}}]'
            value={runSteps} onChange={(e) => setRunSteps(e.target.value)}  aria-label="Steps JSON [{&quot;tool&quot;:&quot;sla_status&quot;,&quot;args&quot;:{}}]"/>
          <button className={btnCls} disabled={!runAgentId}
            onClick={async () => {
              let steps: any;
              try { steps = JSON.parse(runSteps); } catch {
                await act(async () => { throw new Error('Steps must be valid JSON'); });
                return;
              }
              await refresh(() => post('/api/ai-ops/agent-runs', {
                serverAgentId: Number(runAgentId), steps,
                idempotencyKey: `ui-${Date.now()}`,
              }), 'Agent run queued on the durable queue.');
            }}>
            Queue run
          </button>
        </div>
        {runs.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              Run #{r.id} · agent {r.serverAgentId} · {r.status} · step {r.currentStep}
              {r.error && <span className="text-amber-300"> · {r.error}</span>}
            </span>
            <span className="flex gap-1">
              <button className={btnCls} onClick={async () => {
                const result = await act(() => api(`/api/ai-ops/agent-runs/${r.id}`));
                if (result) setRunDetail(result);
              }}>
                Steps
              </button>
              {['queued', 'awaiting_approval', 'unknown'].includes(r.status) && (
                <button className={btnCls} onClick={() => refresh(
                  () => post(`/api/ai-ops/agent-runs/${r.id}/execute`),
                  'Run executed (parks again if approval is still pending).')}>
                  Execute now
                </button>
              )}
            </span>
          </div>
        ))}
        {runDetail && (
          <div className="rounded border border-slate-800 p-3 text-sm text-slate-300">
            <p className="font-medium text-slate-200">Run #{runDetail.run.id} steps</p>
            {(runDetail.steps || []).map((s: any) => (
              <p key={s.id}>
                {s.stepIndex}. {s.tool} · {s.status}
                {s.externalJobId && ` · external job ${s.externalJobId}`}
                {s.error && <span className="text-amber-300"> · {s.error}</span>}
                {s.result && ` · ${JSON.stringify(s.result).slice(0, 200)}`}
              </p>
            ))}
          </div>
        )}
        <h3 className="text-sm font-medium text-slate-200">
          Approval queue ({approvals.filter((a) => a.status === 'pending').length} pending)
        </h3>
        {approvals.length === 0 && <p className="text-sm text-slate-400">No approval requests yet.</p>}
        {approvals.map((a) => (
          <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              #{a.id} · {a.actionType} · {a.status} · run {a.agentRunId}
              {' · '}{JSON.stringify(a.payload).slice(0, 160)}
              {a.externalJobId && ` · job ${a.externalJobId}`}
            </span>
            {a.status === 'pending' && (
              <span className="flex gap-1">
                <button className={primaryCls} onClick={() => refresh(
                  () => post(`/api/ai-ops/approvals/${a.id}/decide`, { decision: 'approve' }),
                  'Approved — action queued on the gated durable queue.')}>
                  Approve
                </button>
                <button className={btnCls} onClick={() => refresh(
                  () => post(`/api/ai-ops/approvals/${a.id}/decide`, { decision: 'reject' }),
                  'Rejected — run failed at the approval gate, nothing sent.')}>
                  Reject
                </button>
              </span>
            )}
          </div>
        ))}
      </section>

      {/* Sprint 6 batch A (MCA-044/051) */}
      <CostAttributionPanel />
    </div>
  );
}
