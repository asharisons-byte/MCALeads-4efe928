import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sprint 6 batch A UI (MCA-044/051): AI cost ledger, budgets, model
 * routing, PII redaction policy, attribution funnel and
 * cost-per-meeting. Embedded at the foot of AiOpsPanel.
 *
 * Honest states only: cost shows "unknown" when no unit rate is
 * configured (never estimated), budget state shows unknown when
 * spend cannot be verified, provider/model/agent show "unreported"
 * when metering did not report them, report snapshots are labelled
 * not_sent, and redaction never changes stored lead data.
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
const put = (path: string, payload: any) =>
  api(path, { method: 'PUT', body: JSON.stringify(payload) });
const del = (path: string) => api(path, { method: 'DELETE' });

const inputCls =
  'min-h-[44px] rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-sm text-slate-100 placeholder:text-slate-400';
const btnCls =
  'min-h-[44px] rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50';
const primaryCls =
  'min-h-[44px] rounded bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50';
const cardCls = 'rounded border border-slate-800 bg-slate-900/60 p-4 space-y-3';

const money = (v: any) => (v == null ? 'unknown' : `$${Number(v).toFixed(2)}`);

export function CostAttributionPanel() {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [ledger, setLedger] = useState<any>(null);
  const [budgets, setBudgets] = useState<any>(null);
  const [routing, setRouting] = useState<any>(null);
  const [pii, setPii] = useState<any>(null);
  const [attribution, setAttribution] = useState<any>(null);
  const [reports, setReports] = useState<any>(null);

  const [budgetName, setBudgetName] = useState('Monthly AI budget');
  const [budgetLimit, setBudgetLimit] = useState('');
  const [budgetThreshold, setBudgetThreshold] = useState('80');
  const [budgetEnforcement, setBudgetEnforcement] = useState('block_ai');
  const [routeTask, setRouteTask] = useState('sms_draft');
  const [routeProvider, setRouteProvider] = useState('');
  const [routeModel, setRouteModel] = useState('');
  const [reportName, setReportName] = useState('Monthly attribution');
  const [reportCron, setReportCron] = useState('0 8 1 * *');

  const load = useCallback(async () => {
    const [l, b, r, p, a, rep] = await Promise.all([
      api('/api/ai-cost/ledger').catch(() => null),
      api('/api/ai-cost/budgets').catch(() => null),
      api('/api/ai-cost/model-routing').catch(() => null),
      api('/api/ai-cost/pii-policy').catch(() => null),
      api('/api/attribution').catch(() => null),
      api('/api/attribution/reports').catch(() => null),
    ]);
    setLedger(l); setBudgets(b); setRouting(r); setPii(p);
    setAttribution(a); setReports(rep);
  }, []);

  useEffect(() => { load(); }, [load]);

  const act = async (fn: () => Promise<any>, done: string) => {
    setError(null); setNotice(null);
    try {
      await fn();
      setNotice(done);
      await load();
    } catch (err: any) {
      setError(err?.code ? `${err.message} (${err.code})` : err?.message || 'Action failed');
    }
  };

  const storeAvailable =
    ledger?.storeAvailable !== false && budgets?.storeAvailable !== false;
  const policy = pii?.policy;

  const togglePiiField = (field: string) => {
    if (!policy) return;
    const fields = policy.fields.includes(field)
      ? policy.fields.filter((f: string) => f !== field)
      : [...policy.fields, field];
    act(() => put('/api/ai-cost/pii-policy', { ...policy, fields }),
      'Redaction policy updated (audited). Stored lead data unchanged.');
  };
  const togglePiiSurface = (key: string) => {
    if (!policy) return;
    act(() => put('/api/ai-cost/pii-policy', { ...policy, [key]: !policy[key] }),
      'Redaction policy updated (audited). Stored lead data unchanged.');
  };

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded border border-red-900 bg-red-950/40 p-3 text-sm text-red-200">{error}</div>
      )}
      {notice && (
        <div className="rounded border border-emerald-900 bg-emerald-950/40 p-3 text-sm text-emerald-200">{notice}</div>
      )}
      {!storeAvailable && (
        <div className="rounded border border-amber-900 bg-amber-950/40 p-3 text-sm text-amber-200">
          AI cost / attribution storage is not available yet (migration 0014 not applied in this
          environment). Figures are computed live from metering where shown; configuration
          changes will fail closed — nothing here is simulated.
        </div>
      )}

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">
          AI cost ledger{ledger ? ` (${ledger.periodKey})` : ''}
        </h2>
        {ledger ? (
          <>
            <p className="text-sm text-slate-300">
              Total cost: <strong>{money(ledger.totalCostUsd)}</strong>
              {ledger.costComplete ? '' : ' (incomplete — see note)'} · {ledger.entryCount} entries
              from real metering.
            </p>
            <p className="text-sm text-slate-400">{ledger.note}</p>
            <div className="text-sm text-slate-300 space-y-1">
              {(ledger.byMetric || []).map((m: any) => (
                <p key={m.metric}>
                  {m.metric}: {m.quantity} {m.unit} ({m.eventCount} events)
                  {m.unitRateUsd != null
                    ? ` × $${m.unitRateUsd} = ${money(m.costUsd)}`
                    : ` — no rate configured (${m.rateEnv}), cost unknown`}
                </p>
              ))}
            </div>
            {(ledger.byProviderModelAgent || []).length > 0 && (
              <div className="text-sm text-slate-400 space-y-1">
                {ledger.byProviderModelAgent.map((g: any, i: number) => (
                  <p key={i}>
                    {g.provider || 'provider unreported'} / {g.model || 'model unreported'} /{' '}
                    {g.agentKey || 'agent unreported'} · {g.metric}: {g.quantity} = {money(g.costUsd)}
                  </p>
                ))}
              </div>
            )}
          </>
        ) : (
          <p className="text-sm text-slate-400">Cost ledger unavailable for your role or environment.</p>
        )}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">AI budgets</h2>
        <p className="text-sm text-slate-400">
          A blocking budget pauses AI-spend actions (AI SMS drafts, eval runs) at the limit.
          Core CRM is never blocked. Spend this period: {money(budgets?.spentUsd)}
          {budgets && !budgets.costComplete ? ' (incomplete — unrated usage excluded)' : ''}.
        </p>
        {(budgets?.budgets || []).map((s: any) => (
          <div key={s.budget.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              {s.budget.name}: {money(s.spentUsd)} of {money(s.budget.monthlyLimitUsd)}
              {s.percentUsed != null ? ` (${s.percentUsed}%)` : ''} · {s.state} ·{' '}
              {s.budget.enforcement} · alert at {s.budget.alertThresholdPercent}% — {s.note}
            </span>
            <button className={btnCls} onClick={() => act(
              () => del(`/api/ai-cost/budgets/${s.budget.id}`), 'Budget archived.')}>
              Archive
            </button>
          </div>
        ))}
        {(budgets?.alerts || []).map((a: any) => (
          <p key={a.id} className="text-sm text-amber-300">
            Alert: budget #{a.budgetId} crossed {a.thresholdPercent}% ({money(a.spentUsd)} of{' '}
            {money(a.limitUsd)}, {a.periodKey}).
          </p>
        ))}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} value={budgetName} onChange={(e) => setBudgetName(e.target.value)} placeholder="Budget name"  aria-label="Budget name"/>
          <input className={inputCls} value={budgetLimit} onChange={(e) => setBudgetLimit(e.target.value)} placeholder="Monthly limit USD" inputMode="decimal"  aria-label="Monthly limit USD"/>
          <input className={inputCls} value={budgetThreshold} onChange={(e) => setBudgetThreshold(e.target.value)} placeholder="Alert %" inputMode="numeric"  aria-label="Alert %"/>
          <select className={inputCls} value={budgetEnforcement} onChange={(e) => setBudgetEnforcement(e.target.value)} aria-label="Budget enforcement">
            <option value="block_ai">Block AI at limit</option>
            <option value="alert_only">Alert only</option>
          </select>
          <button className={primaryCls} onClick={() => act(
            () => post('/api/ai-cost/budgets', {
              name: budgetName,
              monthlyLimitUsd: Number(budgetLimit),
              alertThresholdPercent: Number(budgetThreshold),
              enforcement: budgetEnforcement,
            }), 'Budget created.')}>
            Add budget
          </button>
        </div>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Model routing</h2>
        <div className="text-sm text-slate-300 space-y-1">
          {(routing?.resolved || []).map((r: any) => (
            <p key={r.taskType}>
              {r.taskType}: {r.model || 'no preferred model configured'}
              {r.provider ? ` via ${r.provider}` : ''} ({r.source})
            </p>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <select className={inputCls} value={routeTask} onChange={(e) => setRouteTask(e.target.value)} aria-label="Route task">
            {(routing?.taskTypes || ['sms_draft']).map((t: string) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
          <input className={inputCls} value={routeProvider} onChange={(e) => setRouteProvider(e.target.value)} placeholder="Preferred provider (optional)"  aria-label="Preferred provider (optional)"/>
          <input className={inputCls} value={routeModel} onChange={(e) => setRouteModel(e.target.value)} placeholder="Preferred model"  aria-label="Preferred model"/>
          <button className={primaryCls} onClick={() => act(
            () => put('/api/ai-cost/model-routing', {
              taskType: routeTask,
              preferredProvider: routeProvider || null,
              preferredModel: routeModel || null,
            }), 'Model routing policy saved.')}>
            Save routing
          </button>
        </div>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">PII redaction policy</h2>
        {policy ? (
          <>
            <p className="text-sm text-slate-400">{policy.note}</p>
            <div className="flex flex-wrap gap-2 text-sm text-slate-200">
              {(policy.availableFields || []).map((field: string) => (
                <label key={field} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={policy.fields.includes(field)}
                    onChange={() => togglePiiField(field)}
                  />
                  {field}
                </label>
              ))}
            </div>
            <div className="flex flex-wrap gap-3 text-sm text-slate-200">
              {[
                ['applyToLogs', 'Logs & audit payloads'],
                ['applyToExports', 'Exports (opt-in)'],
                ['applyToPrompts', 'AI prompts'],
              ].map(([key, label]) => (
                <label key={key} className="flex items-center gap-1">
                  <input type="checkbox" checked={Boolean(policy[key])} onChange={() => togglePiiSurface(key)} />
                  {label}
                </label>
              ))}
              <span className="text-slate-400">
                Mask: {policy.maskStyle} · source: {policy.source}
              </span>
            </div>
          </>
        ) : (
          <p className="text-sm text-slate-400">Redaction policy unavailable for your role.</p>
        )}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">
          Attribution{attribution ? ` (${attribution.periodKey})` : ''}
        </h2>
        {attribution ? (
          <>
            <p className="text-sm text-slate-300">
              Leads {attribution.funnel.leads} → contacted {attribution.funnel.contacted} →
              replied {attribution.funnel.replied} → meetings {attribution.funnel.meetings} →
              won {attribution.funnel.won}
            </p>
            <p className="text-sm text-slate-300">
              Cost per meeting:{' '}
              <strong>
                {attribution.costPerMeetingUsd != null
                  ? money(attribution.costPerMeetingUsd)
                  : 'unknown'}
              </strong>{' '}
              ({attribution.meetingsInPeriod} meetings in period) — {attribution.costPerMeetingNote}
            </p>
            {(attribution.bySource || []).map((s: any) => (
              <p key={s.source} className="text-sm text-slate-400">
                {s.source}: {s.leads} leads, {s.contacted} contacted, {s.replied} replied,{' '}
                {s.meetings} meetings, {s.won} won
              </p>
            ))}
            {(attribution.byCampaign || []).map((c: any) => (
              <p key={c.campaignId} className="text-sm text-slate-400">
                Campaign {c.name} ({c.channel}): {c.sent} sent, {c.replied} replied,{' '}
                {c.meetings} meetings, {c.won} won · cost {money(c.costUsd)} · ROI{' '}
                {c.roi != null ? c.roi : 'unknown'} — {c.roiNote}
              </p>
            ))}
            {(attribution.bySequence || []).map((s: any) => (
              <p key={s.sequenceId} className="text-sm text-slate-400">
                Sequence {s.name}: {s.enrolments} enrolments, {s.replied} replied,{' '}
                {s.meetings} meetings
              </p>
            ))}
          </>
        ) : (
          <p className="text-sm text-slate-400">Attribution unavailable for your role or environment.</p>
        )}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Attribution reports</h2>
        <p className="text-sm text-slate-400">
          Definitions store the schedule intent; snapshots generate on demand and are labelled
          not_sent — no email is sent from here.
        </p>
        {(reports?.definitions || []).map((d: any) => (
          <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              {d.name} · {d.scheduleCron || 'no schedule'} · {d.recipients.length} recipients
            </span>
            <span className="flex gap-1">
              <button className={btnCls} onClick={() => act(
                () => post('/api/attribution/reports/snapshot', { definitionId: d.id }),
                'Snapshot generated (not sent).')}>
                Generate snapshot
              </button>
              <button className={btnCls} onClick={() => act(
                () => del(`/api/attribution/reports/${d.id}`), 'Report definition archived.')}>
                Archive
              </button>
            </span>
          </div>
        ))}
        {(reports?.snapshots || []).map((s: any) => (
          <p key={s.id} className="text-sm text-slate-400">
            Snapshot #{s.id} · {s.periodKey} · {s.deliveryStatus} · meetings{' '}
            {s.summary?.meetingsInPeriod ?? 'unknown'} · cost/meeting{' '}
            {money(s.summary?.costPerMeetingUsd)}
          </p>
        ))}
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} value={reportName} onChange={(e) => setReportName(e.target.value)} placeholder="Report name"  aria-label="Report name"/>
          <input className={inputCls} value={reportCron} onChange={(e) => setReportCron(e.target.value)} placeholder="Cron (5 fields)"  aria-label="Cron (5 fields)"/>
          <button className={primaryCls} onClick={() => act(
            () => post('/api/attribution/reports', { name: reportName, scheduleCron: reportCron }),
            'Report definition saved.')}>
            Add report
          </button>
          <button className={btnCls} onClick={() => act(
            () => post('/api/attribution/reports/snapshot', {}),
            'Snapshot generated (not sent).')}>
            Snapshot now
          </button>
        </div>
      </section>
    </div>
  );
}
