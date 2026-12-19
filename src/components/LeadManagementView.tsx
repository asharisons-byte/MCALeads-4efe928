import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';
import { DuplicateMergePanel, LeadImportPanel } from './LeadImportDuplicatesPanel.js';
import {
  CampaignsPanel,
  EmailPanel,
  RecordingsPanel,
} from './CampaignEmailRecordingsPanel.js';
import { CallingPanel } from './CallingPanel.js';
import { AiOpsPanel } from './AiOpsPanel.js';
import {
  AiSmsPanel,
  SequencesInboxPanel,
  WorkflowsPanel,
} from './AutomationPanel.js';

/**
 * Lead Management (Sprint 4 batch A: MCA-031 + MCA-032; batch B:
 * MCA-033 async import/verification/enrichment and MCA-034 duplicate
 * merge tabs in LeadImportDuplicatesPanel; batch C: MCA-035 recording
 * metadata/playback, MCA-039 campaigns & numbers, MCA-046 email tabs
 * in CampaignEmailRecordingsPanel; Sprint 5 batch A: MCA-036 inbound/
 * IVR/voicemail + home-PC Sophia agent, MCA-037 number pools,
 * MCA-038 power dialer in CallingPanel; Sprint 5 batch B: MCA-040
 * link tracking + conversation SLA, MCA-041 Sophia config/evals,
 * MCA-042 disclosure/AMD/handoff/QA/cost, MCA-043 server agent
 * runtime + approvals in AiOpsPanel; Sprint 5 batch C: MCA-045 AI
 * SMS governance, MCA-047 sequences + unified inbox, MCA-048
 * workflow builder in AutomationPanel).
 *
 * Custom fields, tags, segments/smart lists, saved views, multiple
 * pipelines/stages with SLA flags, and round-robin/territory assignment
 * rules — all org-scoped via /api/lead-management/*. Counts are live
 * server counts over leads visible to the signed-in user. Honest
 * states: pre-migration (0012 not applied) reads show storeAvailable
 * =false and the default pipeline is labelled not persisted; SLA
 * escalation sets flags only (no notification is sent).
 */

type Tab = 'segments' | 'fields_tags' | 'pipelines' | 'assignment' | 'import' | 'duplicates' | 'campaigns' | 'email' | 'recordings' | 'calling' | 'aiops' | 'sequences_inbox' | 'workflows' | 'ai_sms';

async function api(path: string, init: RequestInit = {}): Promise<any> {
  const res = await authFetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    throw new Error(body.error || `Request failed (${res.status})`);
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

export function LeadManagementView() {
  const [tab, setTab] = useState<Tab>('segments');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [storeAvailable, setStoreAvailable] = useState(true);
  const [fields, setFields] = useState<any[]>([]);
  const [tags, setTags] = useState<any[]>([]);
  const [segments, setSegments] = useState<any[]>([]);
  const [views, setViews] = useState<any[]>([]);
  const [pipelines, setPipelines] = useState<any[]>([]);
  const [rules, setRules] = useState<any[]>([]);
  const [sla, setSla] = useState<any>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [f, t, s, v, p, r, slaRes] = await Promise.all([
        api('/api/lead-management/custom-fields'),
        api('/api/lead-management/tags'),
        api('/api/lead-management/segments'),
        api('/api/lead-management/views'),
        api('/api/lead-management/pipelines'),
        api('/api/lead-management/assignment-rules'),
        api('/api/lead-management/sla'),
      ]);
      setFields(f.fields || []);
      setTags(t.tags || []);
      setSegments(s.segments || []);
      setViews(v.views || []);
      setPipelines(p.pipelines || []);
      setRules(r.rules || []);
      setSla(slaRes);
      setStoreAvailable(Boolean(p.storeAvailable && f.storeAvailable));
    } catch (err: any) {
      setError(err?.message || 'Could not load lead management');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const act = async (fn: () => Promise<any>, done: string) => {
    setError(null);
    setNotice(null);
    try {
      const result = await fn();
      setNotice(done);
      await load();
      return result;
    } catch (err: any) {
      setError(err?.message || 'Action failed');
      return null;
    }
  };

  // --- form state ---
  const [fieldLabel, setFieldLabel] = useState('');
  const [fieldType, setFieldType] = useState('text');
  const [fieldOptions, setFieldOptions] = useState('');
  const [tagName, setTagName] = useState('');
  const [tagLeadIds, setTagLeadIds] = useState('');
  const [tagId, setTagId] = useState('');
  const [segmentName, setSegmentName] = useState('');
  const [ruleField, setRuleField] = useState('city');
  const [ruleOperator, setRuleOperator] = useState('eq');
  const [ruleValue, setRuleValue] = useState('');
  const [preview, setPreview] = useState<any>(null);
  const [viewName, setViewName] = useState('');
  const [viewSegmentId, setViewSegmentId] = useState('');
  const [pipelineName, setPipelineName] = useState('');
  const [pipelineStages, setPipelineStages] = useState('New, Working, Done');
  const [moveLeadId, setMoveLeadId] = useState('');
  const [movePipelineId, setMovePipelineId] = useState('');
  const [moveStageId, setMoveStageId] = useState('');
  const [ruleName, setRuleName] = useState('');
  const [ruleType, setRuleType] = useState('round_robin');
  const [ruleStates, setRuleStates] = useState('');
  const [ruleAssignees, setRuleAssignees] = useState('');
  const [applyLeadIds, setApplyLeadIds] = useState('');
  const [applyResult, setApplyResult] = useState<any>(null);

  const parseIds = (value: string) =>
    value.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  const movePipeline = pipelines.find((p) => String(p.id) === movePipelineId);

  return (
    <div className="p-3 sm:p-5 space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-100">Lead Management</h1>
          <p className="text-sm text-slate-400">
            Custom fields, tags, segments &amp; smart lists, saved views, pipelines with
            SLA timers, and assignment rules. Counts cover leads visible to you.
          </p>
        </div>
        <button onClick={load} className={btnCls}>Refresh</button>
      </div>

      {!storeAvailable && (
        <div role="status" className="rounded border border-amber-900 bg-amber-950/40 p-4 text-sm text-amber-200">
          Lead-management storage is not available yet (database migration 0012 not
          applied). Existing lead stages keep working; the default pipeline below is
          not persisted and changes will be refused until the migration is applied.
        </div>
      )}
      {error && (
        <div role="alert" className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">{error}</div>
      )}
      {notice && (
        <div role="status" aria-live="polite" className="rounded border border-emerald-900 bg-emerald-950/40 p-4 text-sm text-emerald-200">{notice}</div>
      )}
      {loading && <p role="status" aria-live="polite" className="text-sm text-slate-400">Loading…</p>}

      <div role="tablist" aria-label="Lead management sections" className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 lg:flex-wrap lg:overflow-visible">
        {([
          ['segments', 'Segments & Views'],
          ['fields_tags', 'Fields & Tags'],
          ['pipelines', 'Pipelines & SLA'],
          ['assignment', 'Assignment Rules'],
          ['import', 'Async Import & Verification'],
          ['duplicates', 'Duplicates & Merge'],
          ['campaigns', 'Campaigns & Numbers'],
          ['email', 'Email'],
          ['recordings', 'Call Recordings'],
          ['calling', 'Calling / Inbound'],
          ['aiops', 'AI Ops'],
          ['sequences_inbox', 'Sequences / Inbox'],
          ['workflows', 'Workflows'],
          ['ai_sms', 'AI SMS Settings'],
        ] as Array<[Tab, string]>).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`${tab === id ? primaryCls : btnCls} shrink-0 whitespace-nowrap`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'import' && <LeadImportPanel />}
      {tab === 'duplicates' && <DuplicateMergePanel />}
      {tab === 'campaigns' && <CampaignsPanel segments={segments} />}
      {tab === 'email' && <EmailPanel />}
      {tab === 'recordings' && <RecordingsPanel />}
      {tab === 'calling' && <CallingPanel />}
      {tab === 'aiops' && <AiOpsPanel />}
      {tab === 'sequences_inbox' && <SequencesInboxPanel />}
      {tab === 'workflows' && <WorkflowsPanel />}
      {tab === 'ai_sms' && <AiSmsPanel />}

      {tab === 'segments' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <section className={cardCls}>
            <h2 className="font-medium text-slate-100">Segments (smart lists)</h2>
            {segments.length === 0 && <p className="text-sm text-slate-400">No segments yet.</p>}
            {segments.map((s) => (
              <div key={s.id} className="flex items-center justify-between gap-2 text-sm text-slate-300">
                <span>
                  <span className="text-slate-100">{s.name}</span> · {s.count ?? '—'} leads ·{' '}
                  {(s.rules || []).length} rule(s), match {s.matchType}
                </span>
                <span className="flex gap-1">
                  <button className={btnCls} onClick={() => act(async () => {
                    const r = await api(`/api/lead-management/segments/${s.id}/leads?limit=20`);
                    setPreview(r);
                    return r;
                  }, `Segment "${s.name}": live count refreshed below.`)}>View leads</button>
                  <button className={btnCls} onClick={() => act(
                    () => api(`/api/lead-management/segments/${s.id}`, { method: 'DELETE' }),
                    `Segment "${s.name}" archived.`)}>Archive</button>
                </span>
              </div>
            ))}
            <div className="space-y-2 border-t border-slate-800 pt-3">
              <p className="text-sm text-slate-400">New segment (one rule; use the API for multi-rule segments)</p>
              <div className="flex flex-wrap gap-2">
                <input className={inputCls} placeholder="Segment name" value={segmentName} onChange={(e) => setSegmentName(e.target.value)}  aria-label="Segment name"/>
                <input className={inputCls} placeholder="Field (city, tag, custom:key…)" value={ruleField} onChange={(e) => setRuleField(e.target.value)}  aria-label="Field (city, tag, custom:key)"/>
                <select className={inputCls} value={ruleOperator} onChange={(e) => setRuleOperator(e.target.value)} aria-label="Rule operator">
                  {['eq', 'neq', 'contains', 'in', 'gt', 'gte', 'lt', 'lte', 'has', 'not_has', 'is_empty', 'is_not_empty'].map((op) => (
                    <option key={op} value={op}>{op}</option>
                  ))}
                </select>
                <input className={inputCls} placeholder="Value" value={ruleValue} onChange={(e) => setRuleValue(e.target.value)}  aria-label="Value"/>
              </div>
              <div className="flex gap-2">
                <button className={btnCls} onClick={() => act(async () => {
                  const r = await post('/api/lead-management/segments/evaluate', {
                    rules: [{ field: ruleField, operator: ruleOperator, value: ruleValue }],
                    limit: 20,
                  });
                  setPreview(r);
                  return r;
                }, 'Preview evaluated (nothing saved).')}>Preview count</button>
                <button className={primaryCls} disabled={!segmentName.trim()} onClick={() => act(
                  () => post('/api/lead-management/segments', {
                    name: segmentName,
                    rules: [{ field: ruleField, operator: ruleOperator, value: ruleValue }],
                  }),
                  `Segment "${segmentName}" created.`)}>Create segment</button>
              </div>
              {preview && (
                <div className="text-sm text-slate-300">
                  <p>Matching leads: <span className="text-slate-100">{preview.count}</span>
                    {preview.truncated ? ' (scan truncated — count is a floor)' : ''}</p>
                  <ul className="list-disc pl-5 text-slate-400">
                    {(preview.leads || []).map((l: any) => (
                      <li key={l.id}>{l.businessName} — {l.city || ''} {l.state || ''} · {l.pipelineStage}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </section>

          <section className={cardCls}>
            <h2 className="font-medium text-slate-100">Saved views</h2>
            {views.length === 0 && <p className="text-sm text-slate-400">No saved views yet.</p>}
            {views.map((v) => (
              <div key={v.id} className="flex items-center justify-between gap-2 text-sm text-slate-300">
                <span>
                  <span className="text-slate-100">{v.name}</span> · {v.visibility}
                  {v.isSmartList ? ` · smart list · ${v.count ?? '—'} leads` : ' · filter view'}
                </span>
                <button className={btnCls} onClick={() => act(
                  () => api(`/api/lead-management/views/${v.id}`, { method: 'DELETE' }),
                  `View "${v.name}" deleted.`)}>Delete</button>
              </div>
            ))}
            <div className="flex flex-wrap gap-2 border-t border-slate-800 pt-3">
              <input className={inputCls} placeholder="View name" value={viewName} onChange={(e) => setViewName(e.target.value)}  aria-label="View name"/>
              <select className={inputCls} value={viewSegmentId} onChange={(e) => setViewSegmentId(e.target.value)} aria-label="View segment id">
                <option value="">No segment (filter view)</option>
                {segments.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <button className={primaryCls} disabled={!viewName.trim()} onClick={() => act(
                () => post('/api/lead-management/views', {
                  name: viewName,
                  visibility: 'org',
                  segmentId: viewSegmentId ? Number(viewSegmentId) : null,
                }),
                `View "${viewName}" created.`)}>Create org view</button>
            </div>
          </section>
        </div>
      )}

      {tab === 'fields_tags' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <section className={cardCls}>
            <h2 className="font-medium text-slate-100">Custom fields</h2>
            {fields.length === 0 && <p className="text-sm text-slate-400">No custom fields yet.</p>}
            {fields.map((f) => (
              <div key={f.id} className="flex items-center justify-between gap-2 text-sm text-slate-300">
                <span>
                  <span className="text-slate-100">{f.label}</span> · {f.key} · {f.fieldType}
                  {f.isRequired ? ' · required' : ''} · {f.valueCount ?? 0} value(s)
                </span>
                <button className={btnCls} onClick={() => act(
                  () => api(`/api/lead-management/custom-fields/${f.id}`, { method: 'DELETE' }),
                  `Field "${f.label}" archived (values kept).`)}>Archive</button>
              </div>
            ))}
            <div className="flex flex-wrap gap-2 border-t border-slate-800 pt-3">
              <input className={inputCls} placeholder="Field label" value={fieldLabel} onChange={(e) => setFieldLabel(e.target.value)}  aria-label="Field label"/>
              <select className={inputCls} value={fieldType} onChange={(e) => setFieldType(e.target.value)} aria-label="Field type">
                {['text', 'number', 'boolean', 'date', 'select', 'multi_select'].map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
              {(fieldType === 'select' || fieldType === 'multi_select') && (
                <input className={inputCls} placeholder="Options, comma separated" value={fieldOptions} onChange={(e) => setFieldOptions(e.target.value)}  aria-label="Options, comma separated"/>
              )}
              <button className={primaryCls} disabled={!fieldLabel.trim()} onClick={() => act(
                () => post('/api/lead-management/custom-fields', {
                  label: fieldLabel,
                  fieldType,
                  options: fieldOptions.split(',').map((x) => x.trim()).filter(Boolean),
                }),
                `Field "${fieldLabel}" created.`)}>Create field</button>
            </div>
          </section>

          <section className={cardCls}>
            <h2 className="font-medium text-slate-100">Tags</h2>
            {tags.length === 0 && <p className="text-sm text-slate-400">No tags yet.</p>}
            {tags.map((t) => (
              <div key={t.id} className="flex items-center justify-between gap-2 text-sm text-slate-300">
                <span><span className="text-slate-100">{t.name}</span> · {t.slug} · {t.leadCount ?? 0} lead(s)</span>
                <button className={btnCls} onClick={() => act(
                  () => api(`/api/lead-management/tags/${t.id}`, { method: 'DELETE' }),
                  `Tag "${t.name}" archived.`)}>Archive</button>
              </div>
            ))}
            <div className="flex flex-wrap gap-2 border-t border-slate-800 pt-3">
              <input className={inputCls} placeholder="Tag name" value={tagName} onChange={(e) => setTagName(e.target.value)}  aria-label="Tag name"/>
              <button className={primaryCls} disabled={!tagName.trim()} onClick={() => act(
                () => post('/api/lead-management/tags', { name: tagName }),
                `Tag "${tagName}" created.`)}>Create tag</button>
            </div>
            <div className="flex flex-wrap gap-2">
              <select className={inputCls} value={tagId} onChange={(e) => setTagId(e.target.value)} aria-label="Tag id">
                <option value="">Choose tag…</option>
                {tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              <input className={inputCls} placeholder="Lead ids, comma separated" value={tagLeadIds} onChange={(e) => setTagLeadIds(e.target.value)}  aria-label="Lead ids, comma separated"/>
              <button className={btnCls} disabled={!tagId || !tagLeadIds.trim()} onClick={() => act(
                () => post('/api/lead-management/tags/assign', {
                  leadIds: parseIds(tagLeadIds), tagIds: [Number(tagId)], action: 'add',
                }),
                'Tag applied.')}>Apply to leads</button>
            </div>
          </section>
        </div>
      )}

      {tab === 'pipelines' && (
        <div className="space-y-4">
          {pipelines.map((p) => (
            <section key={String(p.id ?? p.slug)} className={cardCls}>
              <h2 className="font-medium text-slate-100">
                {p.name}{p.isDefault ? ' (default — syncs lead status)' : ''}
                {p.persisted === false ? ' — not persisted yet' : ''} · {p.totalLeads} lead(s)
              </h2>
              <div className="flex flex-wrap gap-2">
                {(p.stages || []).map((s: any) => (
                  <span key={String(s.id ?? s.stageKey)} className="rounded border border-slate-700 px-2 py-1 text-sm text-slate-300">
                    {s.name}: {s.leadCount ?? 0}
                    {s.slaHours ? ` · SLA ${s.slaHours}h` : ''}
                    {s.isTerminal ? ' · terminal' : ''}
                  </span>
                ))}
              </div>
            </section>
          ))}
          <section className={cardCls}>
            <h2 className="font-medium text-slate-100">New pipeline</h2>
            <div className="flex flex-wrap gap-2">
              <input className={inputCls} placeholder="Pipeline name" value={pipelineName} onChange={(e) => setPipelineName(e.target.value)}  aria-label="Pipeline name"/>
              <input className={inputCls} placeholder="Stages, comma separated" value={pipelineStages} onChange={(e) => setPipelineStages(e.target.value)}  aria-label="Stages, comma separated"/>
              <button className={primaryCls} disabled={!pipelineName.trim()} onClick={() => act(
                () => post('/api/lead-management/pipelines', {
                  name: pipelineName,
                  stages: pipelineStages.split(',').map((x) => x.trim()).filter(Boolean)
                    .map((name) => ({ name })),
                }),
                `Pipeline "${pipelineName}" created.`)}>Create pipeline</button>
            </div>
            <h3 className="pt-2 text-sm font-medium text-slate-200">Move a lead</h3>
            <div className="flex flex-wrap gap-2">
              <input className={inputCls} placeholder="Lead id" value={moveLeadId} onChange={(e) => setMoveLeadId(e.target.value)}  aria-label="Lead id"/>
              <select className={inputCls} value={movePipelineId} onChange={(e) => { setMovePipelineId(e.target.value); setMoveStageId(''); }} aria-label="Move pipeline id">
                <option value="">Choose pipeline…</option>
                {pipelines.filter((p) => p.id != null).map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
              <select className={inputCls} value={moveStageId} onChange={(e) => setMoveStageId(e.target.value)} aria-label="Move stage id">
                <option value="">Choose stage…</option>
                {(movePipeline?.stages || []).map((s: any) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
              <button className={btnCls} disabled={!moveLeadId.trim() || !movePipelineId || !moveStageId}
                onClick={() => act(
                  () => api(`/api/lead-management/leads/${encodeURIComponent(moveLeadId.trim())}/pipeline`, {
                    method: 'PUT',
                    body: JSON.stringify({ pipelineId: Number(movePipelineId), stageId: Number(moveStageId) }),
                  }),
                  'Lead moved; SLA timer restarted for the new stage.')}>Move lead</button>
            </div>
          </section>
          <section className={cardCls}>
            <div className="flex items-center justify-between">
              <h2 className="font-medium text-slate-100">SLA</h2>
              <button className={btnCls} onClick={() => act(
                () => post('/api/lead-management/sla/escalate', {}),
                'Escalation sweep done (flags + audit only; no notification sent).')}>
                Run escalation sweep
              </button>
            </div>
            <p className="text-sm text-slate-400">
              {sla?.note} States: {JSON.stringify(sla?.byState || {})}
            </p>
            {(sla?.items || []).slice(0, 20).map((row: any) => (
              <div key={row.assignment.id} className="text-sm text-slate-300">
                {row.lead.businessName} · {row.assignment.pipelineName} / {row.assignment.stageName} ·{' '}
                <span className={row.assignment.sla.state === 'breached' || row.assignment.sla.state === 'escalated'
                  ? 'text-red-300' : 'text-slate-300'}>
                  {row.assignment.sla.state}
                </span>
                {row.assignment.sla.dueAt ? ` · due ${new Date(row.assignment.sla.dueAt).toLocaleString()}` : ''}
                {row.assignment.sla.escalationLevel ? ` · escalation level ${row.assignment.sla.escalationLevel}` : ''}
              </div>
            ))}
          </section>
        </div>
      )}

      {tab === 'assignment' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <section className={cardCls}>
            <h2 className="font-medium text-slate-100">Assignment rules</h2>
            <p className="text-sm text-slate-400">
              Lowest priority runs first; first matching active rule wins. Round-robin
              rotates from the saved cursor; territory rules match on state/city/etc.
            </p>
            {rules.length === 0 && <p className="text-sm text-slate-400">No assignment rules yet.</p>}
            {rules.map((r) => (
              <div key={r.id} className="flex items-center justify-between gap-2 text-sm text-slate-300">
                <span>
                  <span className="text-slate-100">{r.name}</span> · {r.ruleType} · priority {r.priority}
                  {' '}· assignees {(r.assigneeUserIds || []).join(', ')}
                  {r.isActive ? '' : ' · inactive'}
                  {r.lastAssignedUserId ? ` · last: user ${r.lastAssignedUserId}` : ''}
                </span>
                <button className={btnCls} onClick={() => act(
                  () => api(`/api/lead-management/assignment-rules/${r.id}`, { method: 'DELETE' }),
                  `Rule "${r.name}" archived.`)}>Archive</button>
              </div>
            ))}
            <div className="flex flex-wrap gap-2 border-t border-slate-800 pt-3">
              <input className={inputCls} placeholder="Rule name" value={ruleName} onChange={(e) => setRuleName(e.target.value)}  aria-label="Rule name"/>
              <select className={inputCls} value={ruleType} onChange={(e) => setRuleType(e.target.value)} aria-label="Rule type">
                <option value="round_robin">Round-robin</option>
                <option value="territory">Territory</option>
              </select>
              <input className={inputCls} placeholder="States (territory), e.g. OR, WA" value={ruleStates} onChange={(e) => setRuleStates(e.target.value)}  aria-label="States (territory), e.g. OR, WA"/>
              <input className={inputCls} placeholder="Assignee user ids, e.g. 2, 3" value={ruleAssignees} onChange={(e) => setRuleAssignees(e.target.value)}  aria-label="Assignee user ids, e.g. 2, 3"/>
              <button className={primaryCls} disabled={!ruleName.trim() || !ruleAssignees.trim()} onClick={() => act(
                () => post('/api/lead-management/assignment-rules', {
                  name: ruleName,
                  ruleType,
                  matchCriteria: ruleStates.trim()
                    ? { states: ruleStates.split(',').map((x) => x.trim()).filter(Boolean) }
                    : {},
                  assigneeUserIds: parseIds(ruleAssignees).map(Number),
                }),
                `Rule "${ruleName}" created.`)}>Create rule</button>
            </div>
          </section>
          <section className={cardCls}>
            <h2 className="font-medium text-slate-100">Apply rules to leads</h2>
            <div className="flex flex-wrap gap-2">
              <input className={inputCls} placeholder="Lead ids, comma separated" value={applyLeadIds} onChange={(e) => setApplyLeadIds(e.target.value)}  aria-label="Lead ids, comma separated"/>
              <button className={btnCls} disabled={!applyLeadIds.trim()} onClick={() => act(async () => {
                const r = await post('/api/lead-management/assignment-rules/apply', {
                  leadIds: parseIds(applyLeadIds), dryRun: true,
                });
                setApplyResult(r);
                return r;
              }, 'Dry run only — no owners or cursors changed.')}>Dry run</button>
              <button className={primaryCls} disabled={!applyLeadIds.trim()} onClick={() => act(async () => {
                const r = await post('/api/lead-management/assignment-rules/apply', {
                  leadIds: parseIds(applyLeadIds),
                });
                setApplyResult(r);
                return r;
              }, 'Assignment rules applied.')}>Apply</button>
            </div>
            {applyResult && (
              <div className="text-sm text-slate-300">
                <p>Assigned {applyResult.assignedCount}, unassigned {applyResult.unassignedCount}
                  {applyResult.dryRun ? ' (dry run)' : ''}</p>
                <ul className="list-disc pl-5 text-slate-400">
                  {(applyResult.results || []).map((r: any, i: number) => (
                    <li key={i}>
                      {r.lead.businessName}: {r.assigned
                        ? `${r.assignedTo} via "${r.ruleName}"`
                        : `not assigned (${r.reason})`}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
