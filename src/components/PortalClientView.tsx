import React, { useCallback, useEffect, useState } from 'react';

/**
 * Sprint 6 batch C (MCA-052): portal client view — separate minimal
 * layout at /portal, no agency navigation or data. The client arrives
 * via a magic link (?token=…), which is exchanged once for a signed
 * session token (kept in sessionStorage, stripped from the URL).
 * Everything shown comes from grant-scoped server views; ungranted
 * resources are never requested and would answer 404 anyway.
 */

const SESSION_KEY = 'mca_portal_session_v2';

async function portalApi(path: string, init: RequestInit = {}): Promise<any> {
  const token = sessionStorage.getItem(SESSION_KEY);
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const err: any = new Error(body.error || `Request failed (${res.status})`);
    err.code = body.code;
    err.status = res.status;
    throw err;
  }
  return body;
}
const post = (path: string, payload: any = {}) =>
  portalApi(path, { method: 'POST', body: JSON.stringify(payload) });

const cardCls = 'rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3';
const labelCls = 'text-xs font-semibold uppercase tracking-wide text-slate-400';
const btnCls =
  'min-h-[44px] rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50';
const primaryCls =
  'min-h-[44px] rounded bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50';
const inputCls =
  'min-h-[44px] rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-sm text-slate-100 placeholder:text-slate-400 w-full';

export function PortalClientView() {
  const [state, setState] = useState<'loading' | 'login' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dashboard, setDashboard] = useState<any>(null);
  const [leads, setLeads] = useState<any[] | null>(null);
  const [resource, setResource] = useState<any>(null);
  const [feedbackBody, setFeedbackBody] = useState('');
  const [decisionNotes, setDecisionNotes] = useState<Record<number, string>>({});

  const loadDashboard = useCallback(async () => {
    const body = await portalApi('/api/portal/dashboard');
    setDashboard(body);
    setState('ready');
    return body;
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const magic = params.get('token');
        if (magic) {
          // Exchange once, then strip the token from the URL/history.
          const res = await fetch('/api/portal/accept-invite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: magic }),
          });
          const body = await res.json().catch(() => ({}));
          window.history.replaceState({}, '', '/portal');
          if (!res.ok || body.success === false) {
            throw new Error(body.error || 'Invalid or expired portal invite link');
          }
          sessionStorage.setItem(SESSION_KEY, body.sessionToken);
          setDashboard(body);
          setState('ready');
          return;
        }
        if (sessionStorage.getItem(SESSION_KEY)) {
          await loadDashboard();
          return;
        }
        setState('login');
      } catch (err: any) {
        sessionStorage.removeItem(SESSION_KEY);
        setError(err?.message || 'Could not open the client portal');
        setState('error');
      }
    })();
  }, [loadDashboard]);

  const act = async (fn: () => Promise<any>, done: string) => {
    setError(null); setNotice(null);
    try {
      const result = await fn();
      setNotice(done);
      await loadDashboard().catch(() => null);
      return result;
    } catch (err: any) {
      if (err?.status === 403) {
        sessionStorage.removeItem(SESSION_KEY);
        setState('login');
      }
      setError(err?.message || 'Action failed');
      return null;
    }
  };

  if (state === 'loading') {
    return (
      <div className="flex h-screen items-center justify-center bg-[#050608] text-slate-300">
        <p className="font-mono text-xs uppercase tracking-[0.12em] text-emerald-400 animate-pulse">
          Opening client portal…
        </p>
      </div>
    );
  }

  if (state !== 'ready' || !dashboard) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#050608] p-6 text-slate-200">
        <div className="max-w-md space-y-3 text-center">
          <h1 className="text-xl font-semibold text-white">Client Portal</h1>
          {error && <p className="text-sm text-red-300">{error}</p>}
          <p className="text-sm text-slate-400">
            Open the magic link your agency shared with you. Links expire and can be
            revoked; ask your agency for a new invite if yours no longer works.
            There is no password or PIN sign-in.
          </p>
        </div>
      </div>
    );
  }

  const grants: any[] = dashboard.grants ?? [];
  const hasLeads = grants.some((g) => g.resourceType === 'leads');
  const resourceGrants = grants.filter((g) =>
    ['campaign', 'lead', 'report', 'document'].includes(g.resourceType));

  return (
    <div className="min-h-screen bg-[#050608] text-slate-200">
      <header className="border-b border-slate-800 px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          {dashboard.whiteLabel?.logoUrl && (
            <img src={dashboard.whiteLabel.logoUrl} alt=""
              className="h-8 w-auto rounded" />
          )}
          <div>
            <div className="font-semibold text-white">
              {dashboard.whiteLabel?.displayName || 'Client Portal'}
            </div>
            <div className="text-xs text-slate-500">
              Signed in as {dashboard.client?.name} ({dashboard.client?.email}) — read-only shared views
            </div>
          </div>
        </div>
        <button className={btnCls}
          onClick={async () => {
            await post('/api/portal/logout').catch(() => null);
            sessionStorage.removeItem(SESSION_KEY);
            setDashboard(null);
            setState('login');
          }}>
          Sign out
        </button>
      </header>

      <main className="mx-auto max-w-5xl space-y-4 p-6">
        {error && (
          <div className="rounded border border-red-800 bg-red-950/40 p-3 text-sm text-red-200">{error}</div>
        )}
        {notice && (
          <div className="rounded border border-emerald-800 bg-emerald-950/40 p-3 text-sm text-emerald-200">{notice}</div>
        )}

        {dashboard.summary?.leads && (
          <div className={cardCls}>
            <div className={labelCls}>Leads summary</div>
            <div className="text-2xl font-semibold text-white">
              {dashboard.summary.leads.total} leads
            </div>
            <div className="flex flex-wrap gap-2">
              {Object.entries(dashboard.summary.leads.byStage || {}).map(([stage, count]: any) => (
                <span key={stage} className="rounded bg-slate-800 px-2 py-0.5 text-xs">
                  {stage}: {count}
                </span>
              ))}
            </div>
            {hasLeads && (
              <button className={btnCls}
                onClick={() => act(async () => {
                  const body = await portalApi('/api/portal/leads');
                  setLeads(body.leads);
                  return body;
                }, 'Leads loaded.')}>
                View shared leads
              </button>
            )}
            {leads && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-slate-500">
                    <tr><th className="py-1 pr-3">Business</th><th className="py-1 pr-3">City</th>
                      <th className="py-1 pr-3">Stage</th><th className="py-1">Source</th></tr>
                  </thead>
                  <tbody>
                    {leads.map((l: any) => (
                      <tr key={l.id} className="border-t border-slate-800">
                        <td className="py-1 pr-3">{l.businessName || '—'}</td>
                        <td className="py-1 pr-3">{l.city || '—'}</td>
                        <td className="py-1 pr-3">{l.pipelineStage || '—'}</td>
                        <td className="py-1">{l.leadSource || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {(dashboard.summary?.campaigns ?? []).length > 0 && (
          <div className={cardCls}>
            <div className={labelCls}>Shared campaigns</div>
            {dashboard.summary.campaigns.map((c: any) => (
              <div key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-medium text-white">{c.name}</span>
                <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">{c.channel}</span>
                <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">{c.status}</span>
                <span className="text-slate-400">
                  audience {c.audienceCount ?? '—'} · eligible {c.eligibleCount ?? '—'} ·
                  blocked {c.blockedCount ?? '—'}
                </span>
              </div>
            ))}
          </div>
        )}

        {resourceGrants.length > 0 && (
          <div className={cardCls}>
            <div className={labelCls}>Shared with you</div>
            <div className="flex flex-wrap gap-2">
              {resourceGrants.map((g: any) => (
                <button key={g.id} className={btnCls}
                  onClick={() => act(async () => {
                    const body = await portalApi(
                      `/api/portal/resources/${g.resourceType}/${g.resourceId}`);
                    setResource(body);
                    return body;
                  }, 'Shared item loaded.')}>
                  {g.label || `${g.resourceType} #${g.resourceId}`}
                </button>
              ))}
            </div>
            {resource && (
              <pre className="overflow-x-auto rounded bg-slate-950 p-3 text-xs text-slate-300">
                {JSON.stringify(resource.resource, null, 2)}
              </pre>
            )}
          </div>
        )}

        {(dashboard.approvalItems ?? []).length > 0 && (
          <div className={cardCls}>
            <div className={labelCls}>Approvals</div>
            {dashboard.approvalItems.map((a: any) => (
              <div key={a.id} className="border-t border-slate-800 pt-3 space-y-2">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium text-white">{a.title}</span>
                  <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">{a.status}</span>
                </div>
                {a.description && <p className="text-sm text-slate-400">{a.description}</p>}
                {a.status === 'pending' ? (
                  <div className="flex flex-wrap gap-2">
                    <input className={`${inputCls} max-w-sm`} placeholder="Note (optional)"
                      value={decisionNotes[a.id] || ''}
                      onChange={(e) => setDecisionNotes({
                        ...decisionNotes, [a.id]: e.target.value,
                      })}  aria-label="Note (optional)"/>
                    <button className={primaryCls}
                      onClick={() => act(
                        () => post(`/api/portal/approval-items/${a.id}/decide`, {
                          decision: 'approved', note: decisionNotes[a.id] || null,
                        }),
                        'Approved — thank you.'
                      )}>
                      Approve
                    </button>
                    <button className={btnCls}
                      onClick={() => act(
                        () => post(`/api/portal/approval-items/${a.id}/decide`, {
                          decision: 'rejected', note: decisionNotes[a.id] || null,
                        }),
                        'Rejection recorded.'
                      )}>
                      Reject
                    </button>
                  </div>
                ) : (
                  a.decisionNote && (
                    <p className="text-sm text-slate-500">Your note: {a.decisionNote}</p>
                  )
                )}
              </div>
            ))}
          </div>
        )}

        <div className={cardCls}>
          <div className={labelCls}>Feedback for your agency</div>
          <textarea className={inputCls} placeholder="Write a comment or feedback…"
            value={feedbackBody} onChange={(e) => setFeedbackBody(e.target.value)}  aria-label="Write a comment or feedback"/>
          <button className={primaryCls}
            onClick={() => act(async () => {
              const result = await post('/api/portal/feedback', {
                kind: 'feedback', body: feedbackBody,
              });
              setFeedbackBody('');
              return result;
            }, 'Feedback sent to your agency (stored in-app).')}>
            Send feedback
          </button>
          {(dashboard.feedback ?? []).map((f: any) => (
            <div key={f.id} className="text-sm text-slate-400">
              <span className="rounded bg-slate-800 px-2 py-0.5 text-xs mr-2">{f.status}</span>
              {f.body}
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}
