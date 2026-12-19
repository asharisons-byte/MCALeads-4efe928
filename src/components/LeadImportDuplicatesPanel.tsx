import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sprint 4 batch B UI (MCA-033 async import + verification/enrichment,
 * MCA-034 duplicate candidates/merge/undo), shown as tabs inside Lead
 * Management. Honest states throughout: local verification is labelled
 * unverified, enrichment without a configured provider shows
 * 'unavailable' with no invented fields, duplicate candidates are
 * scored for review and merging needs an explicit confirmation tick —
 * nothing is auto-merged.
 */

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

/** Paste parser: JSON array, or simple CSV (header row, no quoted commas). */
export function parseImportPaste(text: string): any[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error('JSON must be an array of row objects');
    return parsed;
  }
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('CSV needs a header row plus at least one data row');
  const headers = lines[0].split(',').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row: Record<string, string> = {};
    headers.forEach((header, i) => {
      row[header] = (cells[i] ?? '').trim();
    });
    return row;
  });
}

export function LeadImportPanel() {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [runs, setRuns] = useState<any[]>([]);
  const [paste, setPaste] = useState('');
  const [fileName, setFileName] = useState('upload.csv');
  const [verifyContacts, setVerifyContacts] = useState(true);
  const [enrich, setEnrich] = useState(false);
  const [allowPossible, setAllowPossible] = useState(false);
  const [detail, setDetail] = useState<any>(null);
  const [verifyLeadId, setVerifyLeadId] = useState('');
  const [verification, setVerification] = useState<any>(null);

  const load = useCallback(async () => {
    try {
      const res = await api('/api/lead-management/imports?limit=20');
      setRuns(res.runs || []);
    } catch (err: any) {
      setError(err?.message || 'Could not load imports');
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

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">{error}</div>
      )}
      {notice && (
        <div className="rounded border border-emerald-900 bg-emerald-950/40 p-4 text-sm text-emerald-200">{notice}</div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className={cardCls}>
          <h2 className="font-medium text-slate-100">Async import</h2>
          <p className="text-sm text-slate-400">
            Paste CSV (header row) or a JSON array of rows — up to 5,000 rows per run.
            The import is queued on the durable job queue and processed in the
            background with the same duplicate protection as the synchronous import:
            confirmed duplicates merge/skip, possible duplicates are held for review
            unless you allow them. For files with quoted commas, use the Import page.
          </p>
          <textarea
            className={`${inputCls} h-36 w-full font-mono text-xs`}
            placeholder={'business_name,city,state,phone,email\nAcme Roofing,Portland,OR,(503) 555-2142,hi@acme.example'}
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
           aria-label="Paste"/>
          <div className="flex flex-wrap items-center gap-3 text-sm text-slate-300">
            <input className={inputCls} value={fileName} onChange={(e) => setFileName(e.target.value)} aria-label="File name" />
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={verifyContacts} onChange={(e) => setVerifyContacts(e.target.checked)} />
              Verify phone/email flags
            </label>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={enrich} onChange={(e) => setEnrich(e.target.checked)} />
              Enrich (provider only)
            </label>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={allowPossible} onChange={(e) => setAllowPossible(e.target.checked)} />
              Allow possible duplicates
            </label>
          </div>
          <button
            className={primaryCls}
            disabled={!paste.trim()}
            onClick={() => act(async () => {
              const rows = parseImportPaste(paste);
              return post('/api/lead-management/imports', {
                rows, fileName, verifyContacts, enrich, allowPossible,
              });
            }, 'Import queued — it processes in the background; refresh to see progress.')}
          >
            Queue import
          </button>

          <div className="border-t border-slate-800 pt-3 space-y-2">
            <h3 className="text-sm font-medium text-slate-200">Verify / enrich one lead</h3>
            <p className="text-sm text-slate-400">
              Local checks are format/heuristics only and stay <em>unverified</em>;
              a lead is only marked provider-verified when a configured provider
              confirms it. Enrichment without a configured provider returns
              &ldquo;unavailable&rdquo; and invents nothing.
            </p>
            <div className="flex flex-wrap gap-2">
              <input className={inputCls} placeholder="Lead id" value={verifyLeadId} onChange={(e) => setVerifyLeadId(e.target.value)}  aria-label="Lead id"/>
              <button className={btnCls} disabled={!verifyLeadId.trim()} onClick={() => act(async () => {
                const r = await post(`/api/lead-management/leads/${encodeURIComponent(verifyLeadId.trim())}/verification/run`, {});
                setVerification(r);
                return r;
              }, 'Verification flags updated.')}>Run verification</button>
              <button className={btnCls} disabled={!verifyLeadId.trim()} onClick={() => act(async () => {
                const r = await post(`/api/lead-management/leads/${encodeURIComponent(verifyLeadId.trim())}/enrichment/run`, {});
                setVerification(r);
                return r;
              }, 'Enrichment hook ran.')}>Run enrichment</button>
              <button className={btnCls} disabled={!verifyLeadId.trim()} onClick={() => act(async () => {
                const r = await api(`/api/lead-management/leads/${encodeURIComponent(verifyLeadId.trim())}/verification`);
                setVerification(r);
                return r;
              }, 'Loaded stored flags.')}>Show stored</button>
            </div>
            {verification && (
              <pre className="max-h-64 overflow-auto rounded bg-slate-950 p-2 text-xs text-slate-300">
                {JSON.stringify(verification, null, 2)}
              </pre>
            )}
          </div>
        </section>

        <section className={cardCls}>
          <div className="flex items-center justify-between">
            <h2 className="font-medium text-slate-100">Import runs</h2>
            <button className={btnCls} onClick={load}>Refresh</button>
          </div>
          {runs.length === 0 && <p className="text-sm text-slate-400">No async imports yet.</p>}
          {runs.map((run) => (
            <div key={run.id} className="space-y-1 border-b border-slate-800 pb-2 text-sm text-slate-300">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <span className="text-slate-100">#{run.id} {run.fileName}</span> · {run.status}
                  {' '}· {run.processedRows}/{run.totalRows} rows
                </span>
                <span className="flex gap-1">
                  <button className={btnCls} onClick={() => act(async () => {
                    const r = await api(`/api/lead-management/imports/${run.id}?errorsOnly=true`);
                    setDetail(r);
                    return r;
                  }, `Run #${run.id} error report below.`)}>Row errors</button>
                  {['queued', 'running'].includes(run.status) && (
                    <button className={btnCls} onClick={() => act(
                      () => post(`/api/lead-management/imports/${run.id}/cancel`, {}),
                      `Import #${run.id} cancelled.`)}>Cancel</button>
                  )}
                  {['failed', 'blocked'].includes(run.status) && (
                    <button className={btnCls} onClick={() => act(
                      () => post(`/api/lead-management/imports/${run.id}/retry`, {}),
                      `Import #${run.id} re-queued from row ${run.processedRows}.`)}>Retry</button>
                  )}
                </span>
              </div>
              <div className="h-2 w-full rounded bg-slate-800" role="progressbar" aria-valuenow={run.progressPercent} aria-valuemin={0} aria-valuemax={100}>
                <div className="h-2 rounded bg-emerald-600" style={{ width: `${run.progressPercent}%` }} />
              </div>
              <p className="text-xs text-slate-400">
                inserted {run.insertedCount} · merged {run.mergedCount} · skipped duplicates{' '}
                {run.skippedCount} · possible duplicates {run.possibleDuplicateCount} · errors {run.failedCount}
                {run.error ? ` · ${run.error}` : ''}
              </p>
            </div>
          ))}
          {detail && (
            <div className="space-y-1 text-sm text-slate-300">
              <h3 className="font-medium text-slate-100">
                Run #{detail.run.id} — rows needing attention ({detail.rowResultsTotal})
              </h3>
              {detail.rowResults.length === 0 && <p className="text-slate-400">No row errors or possible duplicates.</p>}
              <ul className="max-h-64 list-disc overflow-auto pl-5 text-slate-400">
                {detail.rowResults.map((r: any, i: number) => (
                  <li key={i}>
                    Row {r.rowIndex + 1} {r.businessName ? `(${r.businessName})` : ''}: {r.status}
                    {r.errors ? ` — ${r.errors.join('; ')}` : ''}
                    {r.reason ? ` — ${r.reason}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export function DuplicateMergePanel() {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<any[]>([]);
  const [meta, setMeta] = useState<any>(null);
  const [merges, setMerges] = useState<any[]>([]);
  const [survivorByPair, setSurvivorByPair] = useState<Record<string, number>>({});
  const [preview, setPreview] = useState<any>(null);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [confirmMerge, setConfirmMerge] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [c, m] = await Promise.all([
        api('/api/lead-management/duplicates/candidates?limit=100'),
        api('/api/lead-management/duplicates/merges?limit=20'),
      ]);
      setCandidates(c.candidates || []);
      setMeta(c);
      setMerges(m.merges || []);
    } catch (err: any) {
      setError(err?.message || 'Could not load duplicate candidates (managers/directors only)');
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

  const openPreview = async (candidate: any) => {
    const survivorId = survivorByPair[candidate.pairKey] ?? candidate.suggestedSurvivorId;
    const mergedId = survivorId === candidate.leadA.id ? candidate.leadB.id : candidate.leadA.id;
    const result = await act(
      () => post('/api/lead-management/duplicates/preview', { survivorId, mergedId }),
      'Review the survivorship choices, tick confirm, then merge.'
    );
    if (result) {
      setPreview(result);
      setConfirmMerge(false);
      const defaults: Record<string, string> = {};
      for (const f of result.fields || []) defaults[f.field] = f.defaultChoice;
      for (const f of result.customFields || []) defaults[f.choiceKey] = f.defaultChoice;
      defaults.assignedOwner = result.owner?.defaultChoice || 'survivor';
      defaults.pipelineAssignment = result.pipelineAssignment?.defaultChoice || 'survivor';
      setChoices(defaults);
    }
  };

  const leadLine = (lead: any) =>
    `${lead.businessName} (#${lead.id}) · ${lead.city || ''} ${lead.state || ''} · ${lead.phone || 'no phone'} · ${lead.email || 'no email'} · ${lead.pipelineStage || ''}`;

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">{error}</div>
      )}
      {notice && (
        <div className="rounded border border-emerald-900 bg-emerald-950/40 p-4 text-sm text-emerald-200">{notice}</div>
      )}
      <section className={cardCls}>
        <div className="flex items-center justify-between">
          <h2 className="font-medium text-slate-100">Duplicate candidates</h2>
          <button className={btnCls} onClick={load}>Refresh</button>
        </div>
        <p className="text-sm text-slate-400">
          Scored by exact phone/email/website/place-id and name+city matching.
          Nothing is auto-merged — false matches stay separate until a manager
          confirms a pair below. Dismissed pairs stay hidden.
          {meta ? ` Scanned ${meta.totalLeadsScanned} leads, ${meta.totalCandidates} candidate pair(s).` : ''}
        </p>
        {candidates.length === 0 && <p className="text-sm text-slate-400">No duplicate candidates.</p>}
        {candidates.map((c) => {
          const survivorId = survivorByPair[c.pairKey] ?? c.suggestedSurvivorId;
          return (
            <div key={c.pairKey} className="space-y-2 border-b border-slate-800 pb-3 text-sm text-slate-300">
              <p>
                <span className={c.classification === 'confirmed' ? 'text-red-300' : 'text-amber-300'}>
                  {c.classification} · score {c.score}
                </span>{' '}
                · {(c.reasons || []).join('; ')}
                {c.matchedFields?.length ? ` · matched: ${c.matchedFields.join(', ')}` : ''}
              </p>
              {[c.leadA, c.leadB].map((lead: any) => (
                <label key={lead.id} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name={`survivor-${c.pairKey}`}
                    checked={survivorId === lead.id}
                    onChange={() => setSurvivorByPair((prev) => ({ ...prev, [c.pairKey]: lead.id }))}
                  />
                  <span>{leadLine(lead)}{survivorId === lead.id ? ' — survivor' : ' — will be merged in & archived'}</span>
                </label>
              ))}
              <div className="flex gap-2">
                <button className={btnCls} onClick={() => openPreview(c)}>Preview merge</button>
                <button className={btnCls} onClick={() => act(
                  () => post('/api/lead-management/duplicates/dismiss', {
                    leadAId: c.leadA.id, leadBId: c.leadB.id,
                    reason: 'Reviewed in Lead Management: distinct businesses',
                  }),
                  'Pair dismissed as distinct businesses; it will stay hidden.')}>
                  Not duplicates — dismiss
                </button>
              </div>
            </div>
          );
        })}
      </section>

      {preview && (
        <section className={cardCls}>
          <h2 className="font-medium text-slate-100">
            Merge preview: keep {preview.survivor.businessName} (#{preview.survivor.id}),
            merge in {preview.merged.businessName} (#{preview.merged.id})
          </h2>
          <p className="text-sm text-slate-400">
            {preview.evaluation.classification} · score {preview.evaluation.score}
            {preview.evaluation.reason ? ` · ${preview.evaluation.reason}` : ''}.{' '}
            {preview.historyNote}
          </p>
          <p className="text-sm text-slate-300">
            Do-not-contact after merge: <strong>{preview.doNotContact.result ? 'on' : 'off'}</strong>{' '}
            ({preview.doNotContact.note})
          </p>
          <div className="space-y-1">
            {(preview.fields || []).filter((f: any) => f.differs).map((f: any) => (
              <div key={f.field} className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
                <span className="w-40 text-slate-100">{f.label}</span>
                <select
                  className={inputCls}
                  value={choices[f.field] || f.defaultChoice}
                  onChange={(e) => setChoices((prev) => ({ ...prev, [f.field]: e.target.value }))}
                 aria-label="Default choice">
                  <option value="survivor">Keep survivor: {String(f.survivorValue ?? '—')}</option>
                  <option value="merged">Take merged: {String(f.mergedValue ?? '—')}</option>
                </select>
              </div>
            ))}
            {(preview.customFields || []).filter((f: any) => f.differs).map((f: any) => (
              <div key={f.choiceKey} className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
                <span className="w-40 text-slate-100">{f.label} (custom)</span>
                <select
                  className={inputCls}
                  value={choices[f.choiceKey] || f.defaultChoice}
                  onChange={(e) => setChoices((prev) => ({ ...prev, [f.choiceKey]: e.target.value }))}
                 aria-label="Default choice">
                  <option value="survivor">Keep survivor: {String(f.survivorValue ?? '—')}</option>
                  <option value="merged">Take merged: {String(f.mergedValue ?? '—')}</option>
                </select>
              </div>
            ))}
            {preview.owner?.differs && (
              <div className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
                <span className="w-40 text-slate-100">Owner</span>
                <select
                  className={inputCls}
                  value={choices.assignedOwner || 'survivor'}
                  onChange={(e) => setChoices((prev) => ({ ...prev, assignedOwner: e.target.value }))}
                >
                  <option value="survivor">Keep survivor: {String(preview.owner.survivorValue ?? '—')}</option>
                  <option value="merged">Take merged: {String(preview.owner.mergedValue ?? '—')}</option>
                </select>
              </div>
            )}
          </div>
          <p className="text-sm text-slate-400">
            Tags from both leads end up on the survivor. Pipeline assignment, custom
            values, verification flags and enrichment move per the choices/defaults.
          </p>
          <label className="flex items-center gap-2 text-sm text-slate-200">
            <input type="checkbox" checked={confirmMerge} onChange={(e) => setConfirmMerge(e.target.checked)} />
            I confirm these two records are the same business and should be merged.
          </label>
          <div className="flex gap-2">
            <button
              className={primaryCls}
              disabled={!confirmMerge}
              onClick={async () => {
                const result = await act(
                  () => post('/api/lead-management/duplicates/merge', {
                    survivorId: preview.survivor.id,
                    mergedId: preview.merged.id,
                    confirm: true,
                    fieldChoices: choices,
                  }),
                  'Leads merged. History moved to the survivor; undo is available below.'
                );
                if (result) setPreview(null);
              }}
            >
              Merge leads
            </button>
            <button className={btnCls} onClick={() => setPreview(null)}>Cancel preview</button>
          </div>
        </section>
      )}

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Merge history</h2>
        {merges.length === 0 && <p className="text-sm text-slate-400">No merges yet.</p>}
        {merges.map((m) => (
          <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300">
            <span>
              #{m.id}: lead {m.mergedLeadId} → survivor {m.survivorLeadId} · {m.status}
              {m.createdAt ? ` · ${new Date(m.createdAt).toLocaleString()}` : ''}
              {m.error ? ` · ${m.error}` : ''}
            </span>
            {['completed', 'failed_partial'].includes(m.status) && (
              <button className={btnCls} onClick={() => {
                if (!window.confirm(`Undo merge #${m.id}? Both leads and their history will be restored.`)) return;
                act(
                  () => post(`/api/lead-management/duplicates/merges/${m.id}/undo`, { confirm: true }),
                  `Merge #${m.id} undone; both leads restored.`
                );
              }}>Undo merge</button>
            )}
          </div>
        ))}
      </section>
    </div>
  );
}
