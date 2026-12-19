import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sprint 6 batch C (MCA-052): server-side client portal admin.
 * Invite external viewers with explicit grants, revoke grants /
 * invites / clients, share approval items, set white-label, review
 * feedback. Magic-link tokens are shown once; no email is sent.
 * Replaces the legacy browser-only portal hub (localStorage + PIN),
 * which is hidden because it could not be secured.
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
const patch = (path: string, payload: any) =>
  api(path, { method: 'PATCH', body: JSON.stringify(payload) });

const inputCls =
  'min-h-[44px] rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-sm text-slate-100 placeholder:text-slate-400 w-full';
const btnCls =
  'min-h-[44px] rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50';
const primaryCls =
  'min-h-[44px] rounded bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50';
const cardCls = 'rounded border border-slate-800 bg-slate-900/60 p-4 space-y-3';
const labelCls = 'text-xs font-semibold uppercase tracking-wide text-slate-400';

interface GrantDraft { resourceType: string; resourceId: string; label: string }

export function PortalAdminPanel() {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [overview, setOverview] = useState<any>(null);
  const [shownLink, setShownLink] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [expiryDays, setExpiryDays] = useState('7');
  const [grants, setGrants] = useState<GrantDraft[]>([
    { resourceType: 'dashboard', resourceId: '', label: '' },
  ]);
  const [displayName, setDisplayName] = useState('');
  const [logoUrl, setLogoUrl] = useState('');
  const [approvalClientId, setApprovalClientId] = useState('');
  const [approvalTitle, setApprovalTitle] = useState('');
  const [approvalDescription, setApprovalDescription] = useState('');

  const load = useCallback(async () => {
    const o = await api('/api/portal-admin/overview').catch((e) => {
      setError(e?.code ? `${e.message} (${e.code})` : e?.message);
      return null;
    });
    setOverview(o);
    if (o?.settings) {
      setDisplayName(o.settings.displayName || '');
      setLogoUrl(o.settings.logoUrl || '');
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const act = async (fn: () => Promise<any>, done: string) => {
    setError(null); setNotice(null);
    try {
      const result = await fn();
      setNotice(done);
      await load();
      return result;
    } catch (err: any) {
      setError(err?.code ? `${err.message} (${err.code})` : err?.message || 'Action failed');
      return null;
    }
  };

  const grantPayload = () =>
    grants.map((g) => ({
      resourceType: g.resourceType,
      resourceId: g.resourceId.trim() ? g.resourceId.trim() : null,
      label: g.label.trim() || null,
    }));

  const createInvite = async () => {
    const result = await act(
      () => post('/api/portal-admin/invites', {
        name, email, expiryDays: Number(expiryDays) || 7, grants: grantPayload(),
      }),
      'Portal invite created. Share the magic link below — it is shown once and no email was sent.'
    );
    if (result?.magicLinkPath) {
      setShownLink(`${window.location.origin}${result.magicLinkPath}`);
    }
  };

  const resourceTypes: string[] = overview?.resourceTypes ??
    ['dashboard', 'campaign', 'leads', 'lead', 'report', 'document'];

  return (
    <div className="p-5 space-y-4 text-slate-200">
      <div>
        <h1 className="text-lg font-semibold text-white">Client Portal</h1>
        <p className="text-sm text-slate-400">
          External, grant-scoped viewers for your organisation. Clients see only what you
          grant, every access is audit-logged, and revocation takes effect immediately.
          The previous browser-only portal has been retired because it could not be secured.
        </p>
      </div>

      {overview && overview.configured === false && (
        <div className="rounded border border-amber-700 bg-amber-950/40 p-3 text-sm text-amber-200">
          Portal is not configured: the operator must set PORTAL_SIGNING_SECRET
          (≥32 characters). Invites and sessions are refused until then.
        </div>
      )}
      {overview && overview.storeAvailable === false && (
        <div className="rounded border border-amber-700 bg-amber-950/40 p-3 text-sm text-amber-200">
          Portal storage is not available yet (database migration 0014 not applied).
          Reads are empty and changes will be refused until the migration is applied
          from Database Migrations.
        </div>
      )}
      {error && (
        <div role="alert" className="rounded border border-red-800 bg-red-950/40 p-3 text-sm text-red-200">{error}</div>
      )}
      {notice && (
        <div role="status" aria-live="polite" className="rounded border border-emerald-800 bg-emerald-950/40 p-3 text-sm text-emerald-200">{notice}</div>
      )}
      {shownLink && (
        <div className="rounded border border-cyan-800 bg-cyan-950/40 p-3 space-y-2">
          <div className={labelCls}>Magic link — shown once, share it yourself (no email sent)</div>
          <div className="flex gap-2">
            <input className={inputCls} readOnly value={shownLink}  aria-label="Shown link"/>
            <button className={btnCls} onClick={() => navigator.clipboard?.writeText(shownLink)}>
              Copy
            </button>
            <button className={btnCls} onClick={() => setShownLink(null)}>Dismiss</button>
          </div>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <div className={cardCls}>
          <div className={labelCls}>Invite portal client</div>
          <input className={inputCls} placeholder="Client name" value={name}
            onChange={(e) => setName(e.target.value)}  aria-label="Client name"/>
          <input className={inputCls} placeholder="Client email" value={email}
            onChange={(e) => setEmail(e.target.value)}  aria-label="Client email"/>
          <label className="block text-sm text-slate-400">
            Invite expires in (days)
            <input className={inputCls} type="number" min={1} max={30} value={expiryDays}
              onChange={(e) => setExpiryDays(e.target.value)}  aria-label="Expiry days"/>
          </label>
          <div className={labelCls}>Grants (exactly what they can see)</div>
          {grants.map((g, i) => (
            <div key={i} className="flex gap-2">
              <select className={inputCls} value={g.resourceType}
                onChange={(e) => setGrants(grants.map((x, j) =>
                  j === i ? { ...x, resourceType: e.target.value } : x))} aria-label="Resource type">
                {resourceTypes.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <input className={inputCls} placeholder="Resource ID (not for dashboard/leads)"
                value={g.resourceId}
                onChange={(e) => setGrants(grants.map((x, j) =>
                  j === i ? { ...x, resourceId: e.target.value } : x))}  aria-label="Resource ID (not for dashboard/leads)"/>
              <input className={inputCls} placeholder="Label (optional)" value={g.label}
                onChange={(e) => setGrants(grants.map((x, j) =>
                  j === i ? { ...x, label: e.target.value } : x))}  aria-label="Label (optional)"/>
              <button className={btnCls}
                onClick={() => setGrants(grants.filter((_, j) => j !== i))} aria-label="Close">×</button>
            </div>
          ))}
          <div className="flex gap-2">
            <button className={btnCls}
              onClick={() => setGrants([...grants, { resourceType: 'campaign', resourceId: '', label: '' }])}>
              Add grant
            </button>
            <button className={primaryCls} onClick={createInvite}>Create invite</button>
          </div>
          <p className="text-xs text-slate-500">
            Campaign/lead/report/document grants need the numeric ID from this organisation;
            unknown or cross-organisation IDs are refused.
          </p>
        </div>

        <div className={cardCls}>
          <div className={labelCls}>White-label</div>
          <input className={inputCls} placeholder="Display name shown in portal"
            value={displayName} onChange={(e) => setDisplayName(e.target.value)}  aria-label="Display name shown in portal"/>
          <input className={inputCls} placeholder="Logo URL (https)"
            value={logoUrl} onChange={(e) => setLogoUrl(e.target.value)}  aria-label="Logo URL (https)"/>
          <button className={primaryCls}
            onClick={() => act(
              () => put('/api/portal-admin/settings', {
                displayName: displayName || null, logoUrl: logoUrl || null,
              }),
              'Portal white-label saved.'
            )}>
            Save white-label
          </button>

          <div className={labelCls}>Share approval item</div>
          <select className={inputCls} value={approvalClientId}
            onChange={(e) => setApprovalClientId(e.target.value)} aria-label="Approval client id">
            <option value="">Select portal client…</option>
            {(overview?.clients ?? [])
              .filter((c: any) => c.status !== 'revoked')
              .map((c: any) => (
                <option key={c.id} value={c.id}>{c.name} ({c.email})</option>
              ))}
          </select>
          <input className={inputCls} placeholder="Approval title" value={approvalTitle}
            onChange={(e) => setApprovalTitle(e.target.value)}  aria-label="Approval title"/>
          <textarea className={inputCls} placeholder="Description (optional)"
            value={approvalDescription}
            onChange={(e) => setApprovalDescription(e.target.value)}  aria-label="Description (optional)"/>
          <button className={primaryCls}
            onClick={() => act(
              () => post('/api/portal-admin/approval-items', {
                portalClientId: Number(approvalClientId),
                title: approvalTitle, description: approvalDescription || null,
              }),
              'Approval item shared with the client.'
            )}>
            Share for approval
          </button>
        </div>
      </div>

      <div className={cardCls}>
        <div className={labelCls}>Portal clients</div>
        {(overview?.clients ?? []).length === 0 && (
          <p className="text-sm text-slate-500">No portal clients yet.</p>
        )}
        {(overview?.clients ?? []).map((c: any) => (
          <div key={c.id} className="border-t border-slate-800 pt-3 space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium text-white">{c.name}</span>
              <span className="text-slate-400">{c.email}</span>
              <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">{c.status}</span>
              {c.lastSeenAt && (
                <span className="text-xs text-slate-500">
                  last seen {new Date(c.lastSeenAt).toLocaleString()}
                </span>
              )}
              {c.status !== 'revoked' && (
                <>
                  <button className={btnCls}
                    onClick={() => act(
                      () => post(`/api/portal-admin/clients/${c.id}/grants`, { grants: grantPayload() }),
                      'Grants added (using the grant rows above).'
                    )}>
                    Add grants above
                  </button>
                  <button className={btnCls}
                    onClick={() => act(
                      () => post(`/api/portal-admin/clients/${c.id}/revoke`),
                      'Portal client revoked; sessions killed immediately.'
                    )}>
                    Revoke client
                  </button>
                </>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {(overview?.grants ?? [])
                .filter((g: any) => g.portalClientId === c.id)
                .map((g: any) => (
                  <span key={g.id}
                    className={`rounded px-2 py-0.5 text-xs ${g.revokedAt ? 'bg-slate-800 text-slate-500 line-through' : 'bg-cyan-950 text-cyan-200'}`}>
                    {g.label || `${g.resourceType}${g.resourceId ? ` #${g.resourceId}` : ''}`}
                    {!g.revokedAt && (
                      <button className="ml-2 text-red-300"
                        onClick={() => act(
                          () => post(`/api/portal-admin/grants/${g.id}/revoke`),
                          'Grant revoked — effective immediately.'
                        )}>
                        revoke
                      </button>
                    )}
                  </span>
                ))}
            </div>
          </div>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className={cardCls}>
          <div className={labelCls}>Invites</div>
          {(overview?.invites ?? []).map((i: any) => (
            <div key={i.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span>{i.email}</span>
              <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">{i.status}</span>
              <span className="text-xs text-slate-500">
                {i.tokenPrefix}… expires {new Date(i.expiresAt).toLocaleString()}
              </span>
              {i.status === 'pending' && (
                <button className={btnCls}
                  onClick={() => act(
                    () => post(`/api/portal-admin/invites/${i.id}/revoke`),
                    'Invite revoked.'
                  )}>
                  Revoke
                </button>
              )}
            </div>
          ))}
          {(overview?.invites ?? []).length === 0 && (
            <p className="text-sm text-slate-500">No invites yet.</p>
          )}
        </div>

        <div className={cardCls}>
          <div className={labelCls}>Approval items & feedback</div>
          {(overview?.approvalItems ?? []).map((a: any) => (
            <div key={`a-${a.id}`} className="text-sm">
              <span className="text-white">{a.title}</span>{' '}
              <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">{a.status}</span>
              {a.decisionNote && <span className="text-slate-400"> — {a.decisionNote}</span>}
            </div>
          ))}
          {(overview?.feedback ?? []).map((f: any) => (
            <div key={`f-${f.id}`} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">{f.kind}/{f.status}</span>
              <span className="text-slate-300">{f.body}</span>
              {f.status !== 'closed' && (
                <button className={btnCls}
                  onClick={() => act(
                    () => patch(`/api/portal-admin/feedback/${f.id}`, { status: 'closed' }),
                    'Feedback closed.'
                  )}>
                  Close
                </button>
              )}
            </div>
          ))}
          {(overview?.approvalItems ?? []).length === 0 &&
            (overview?.feedback ?? []).length === 0 && (
              <p className="text-sm text-slate-500">Nothing shared or submitted yet.</p>
            )}
        </div>
      </div>
    </div>
  );
}
