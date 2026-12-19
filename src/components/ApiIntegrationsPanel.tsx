import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sprint 6 batch B UI (MCA-049/050): API & Integrations panel —
 * API keys (create/revoke, shown once), OAuth clients, webhook
 * subscriptions + delivery log, calendar/CRM connectors with honest
 * not-configured states and sync logs, OpenAPI link.
 * Embedded as a tab in IntegrationsView.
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

export function ApiIntegrationsPanel() {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [overview, setOverview] = useState<any>(null);
  const [connectors, setConnectors] = useState<any>(null);
  const [shownSecret, setShownSecret] = useState<{ label: string; value: string } | null>(null);

  const [keyName, setKeyName] = useState('');
  const [keyScopes, setKeyScopes] = useState<string[]>(['leads:read']);
  const [clientName, setClientName] = useState('');
  const [clientScopes, setClientScopes] = useState<string[]>(['leads:read']);
  const [hookName, setHookName] = useState('');
  const [hookUrl, setHookUrl] = useState('');
  const [hookEvents, setHookEvents] = useState<string[]>(['lead.created']);
  const [calendarId, setCalendarId] = useState('primary');
  const [refreshToken, setRefreshToken] = useState('');
  const [crmUrl, setCrmUrl] = useState('');
  const [crmMapping, setCrmMapping] = useState('{}');
  const [csvText, setCsvText] = useState('');

  const load = useCallback(async () => {
    const [o, c] = await Promise.all([
      api('/api/integrations/api/overview').catch(() => null),
      api('/api/integrations/connectors/overview').catch(() => null),
    ]);
    setOverview(o);
    setConnectors(c);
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

  const toggle = (list: string[], setList: (v: string[]) => void, value: string) =>
    setList(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

  const scopes: string[] = overview?.scopes ?? [];
  const events: string[] = overview?.webhookEvents ?? [];
  const storeAvailable = overview?.storeAvailable !== false && connectors?.storeAvailable !== false;

  const scopePicker = (selected: string[], setSelected: (v: string[]) => void) => (
    <div className="flex flex-wrap gap-2">
      {scopes.map((scope) => (
        <label key={scope} className="flex items-center gap-1 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={selected.includes(scope)}
            onChange={() => toggle(selected, setSelected, scope)}
          />
          {scope}
        </label>
      ))}
    </div>
  );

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
          Public API / connector storage is not available yet (migration 0014 not applied in this
          environment). Nothing can be created and no credential can authenticate until then.
        </div>
      )}
      {shownSecret && (
        <div className="rounded border border-amber-900 bg-amber-950/40 p-3 text-sm text-amber-100 space-y-2">
          <div className="font-semibold">{shownSecret.label} — shown once, copy it now. It is never shown again.</div>
          <code className="block break-all rounded bg-slate-950 p-2 text-xs">{shownSecret.value}</code>
          <button className={btnCls} onClick={() => setShownSecret(null)}>I have copied it</button>
        </div>
      )}

      <div className={cardCls}>
        <div className={labelCls}>Public API v1</div>
        <p className="text-sm text-slate-300">
          Leads, segments, campaigns and conversations at <code>/api/v1/*</code>, scoped per
          credential, tenant-isolated (cross-org ids return 404). Campaign creation is a draft;
          launch and replies pass the same consent/compliance/plan gates as the UI.
        </p>
        <div className="flex flex-wrap gap-3 text-sm">
          <a className="text-emerald-300 underline" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">
            OpenAPI spec (/api/v1/openapi.json)
          </a>
          <span className="text-slate-400">
            OAuth: {overview?.oauthConfigured ? 'configured' : 'not configured (MCA_OAUTH_SIGNING_SECRET unset) — API keys still work'}
          </span>
          <span className="text-slate-400">
            Secret encryption: {overview?.encryptionConfigured ? 'configured' : 'not configured (MCA_ENCRYPTION_MASTER_KEY unset) — webhook/connector secrets cannot be stored'}
          </span>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className={cardCls}>
          <div className={labelCls}>API keys</div>
          <input className={inputCls} placeholder="Key name (e.g. Zapier)" value={keyName}
            onChange={(e) => setKeyName(e.target.value)}  aria-label="Key name (e.g. Zapier)"/>
          {scopePicker(keyScopes, setKeyScopes)}
          <button className={primaryCls} disabled={!storeAvailable}
            onClick={async () => {
              const r = await act(
                () => post('/api/integrations/api/keys', { name: keyName, scopes: keyScopes }),
                'API key created (audited).');
              if (r?.key) setShownSecret({ label: `API key ${r.apiKey.keyPrefix}…`, value: r.key });
              setKeyName('');
            }}>
            Create API key
          </button>
          <ul className="space-y-2 text-sm text-slate-300">
            {(overview?.apiKeys ?? []).map((k: any) => (
              <li key={k.id} className="flex items-center justify-between gap-2">
                <span>
                  {k.name} · <code>{k.keyPrefix}…</code> · {k.status} · {(k.scopes ?? []).join(', ')}
                  {k.lastUsedAt ? ` · last used ${new Date(k.lastUsedAt).toLocaleString()}` : ' · never used'}
                </span>
                {k.status === 'active' && (
                  <button className={btnCls}
                    onClick={() => act(() => post(`/api/integrations/api/keys/${k.id}/revoke`), 'API key revoked (audited).')}>
                    Revoke
                  </button>
                )}
              </li>
            ))}
            {(overview?.apiKeys ?? []).length === 0 && <li className="text-slate-500">No API keys yet.</li>}
          </ul>
        </div>

        <div className={cardCls}>
          <div className={labelCls}>OAuth clients (client credentials)</div>
          <input className={inputCls} placeholder="Client name" value={clientName}
            onChange={(e) => setClientName(e.target.value)}  aria-label="Client name"/>
          {scopePicker(clientScopes, setClientScopes)}
          <button className={primaryCls} disabled={!storeAvailable}
            onClick={async () => {
              const r = await act(
                () => post('/api/integrations/api/oauth-clients', { name: clientName, scopes: clientScopes }),
                'OAuth client created (audited).');
              if (r?.clientSecret) {
                setShownSecret({
                  label: `OAuth client ${r.clientId}`,
                  value: `client_id=${r.clientId}\nclient_secret=${r.clientSecret}`,
                });
              }
              setClientName('');
            }}>
            Create OAuth client
          </button>
          <ul className="space-y-2 text-sm text-slate-300">
            {(overview?.oauthClients ?? []).map((c: any) => (
              <li key={c.id} className="flex items-center justify-between gap-2">
                <span>{c.name} · <code>{c.clientId}</code> · {c.status}</span>
                {c.status === 'active' && (
                  <button className={btnCls}
                    onClick={() => act(() => post(`/api/integrations/api/oauth-clients/${c.id}/revoke`), 'OAuth client revoked (audited).')}>
                    Revoke
                  </button>
                )}
              </li>
            ))}
            {(overview?.oauthClients ?? []).length === 0 && <li className="text-slate-500">No OAuth clients yet.</li>}
          </ul>
        </div>
      </div>

      <div className={cardCls}>
        <div className={labelCls}>Webhook subscriptions (signed deliveries)</div>
        <div className="grid gap-2 md:grid-cols-2">
          <input className={inputCls} placeholder="Subscription name" value={hookName}
            onChange={(e) => setHookName(e.target.value)}  aria-label="Subscription name"/>
          <input className={inputCls} placeholder="https://example.com/hooks/mca" value={hookUrl}
            onChange={(e) => setHookUrl(e.target.value)}  aria-label="https://example.com/hooks/mca"/>
        </div>
        <div className="flex flex-wrap gap-2">
          {events.map((event) => (
            <label key={event} className="flex items-center gap-1 text-xs text-slate-300">
              <input type="checkbox" checked={hookEvents.includes(event)}
                onChange={() => toggle(hookEvents, setHookEvents, event)} />
              {event}
            </label>
          ))}
        </div>
        <button className={primaryCls} disabled={!storeAvailable}
          onClick={async () => {
            const r = await act(
              () => post('/api/integrations/api/webhooks', { name: hookName, url: hookUrl, events: hookEvents }),
              'Webhook subscription created (audited).');
            if (r?.signingSecret) setShownSecret({ label: 'Webhook signing secret', value: r.signingSecret });
            setHookName(''); setHookUrl('');
          }}>
          Create subscription
        </button>
        <ul className="space-y-2 text-sm text-slate-300">
          {(overview?.webhookSubscriptions ?? []).map((s: any) => (
            <li key={s.id} className="flex items-center justify-between gap-2">
              <span>
                {s.name} · {s.url} · {(s.events ?? []).join(', ')} · {s.isActive ? 'active' : 'paused'}
                {s.lastDeliveryStatus ? ` · last delivery ${s.lastDeliveryStatus}` : ''}
              </span>
              <span className="flex gap-2">
                <button className={btnCls}
                  onClick={() => act(
                    () => patch(`/api/integrations/api/webhooks/${s.id}`, { isActive: !s.isActive }),
                    s.isActive ? 'Subscription paused.' : 'Subscription resumed.')}>
                  {s.isActive ? 'Pause' : 'Resume'}
                </button>
                <button className={btnCls}
                  onClick={() => act(
                    () => patch(`/api/integrations/api/webhooks/${s.id}`, { archived: true }),
                    'Subscription archived.')}>
                  Archive
                </button>
              </span>
            </li>
          ))}
          {(overview?.webhookSubscriptions ?? []).length === 0 && (
            <li className="text-slate-500">No webhook subscriptions yet.</li>
          )}
        </ul>
        <div className={labelCls}>Recent deliveries</div>
        <ul className="space-y-1 text-xs text-slate-400">
          {(overview?.webhookDeliveries ?? []).slice(0, 20).map((d: any) => (
            <li key={d.id} className="flex items-center justify-between gap-2">
              <span>
                #{d.id} {d.eventType} · {d.status} · attempts {d.attempts}/{d.maxAttempts}
                {d.responseStatus ? ` · HTTP ${d.responseStatus}` : ''}
                {d.lastError ? ` · ${d.lastError}` : ''}
              </span>
              {d.status !== 'delivered' && (
                <button className={btnCls}
                  onClick={() => act(
                    () => post(`/api/integrations/api/webhook-deliveries/${d.id}/redeliver`),
                    'Redelivery queued.')}>
                  Redeliver
                </button>
              )}
            </li>
          ))}
          {(overview?.webhookDeliveries ?? []).length === 0 && <li>No deliveries yet.</li>}
        </ul>
      </div>

      <div className={cardCls}>
        <div className={labelCls}>Connectors (calendar + CRM)</div>
        <ul className="space-y-2 text-sm text-slate-300">
          {(connectors?.connectors ?? []).map((c: any) => (
            <li key={c.connectorType}>
              <span className="font-medium">{c.connectorType}</span> · {c.status}
              {c.extensionPoint ? ' · extension point (no provider adapter built)' : ''}
              <div className="text-xs text-slate-500">{c.reason}</div>
              {c.config?.lastSyncStatus && (
                <div className="text-xs text-slate-500">
                  Last sync: {c.config.lastSyncStatus}
                  {c.config.lastSyncAt ? ` at ${new Date(c.config.lastSyncAt).toLocaleString()}` : ''}
                  {c.config.lastError ? ` — ${c.config.lastError}` : ''}
                </div>
              )}
            </li>
          ))}
        </ul>

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <div className={labelCls}>Google Calendar</div>
            <p className="text-xs text-slate-500">
              Env OAuth client: {connectors?.googleCalendarEnvConfigured ? 'configured' : 'not configured (GOOGLE_CALENDAR_CLIENT_ID / SECRET / REDIRECT_URI)'}.
              Meeting-booked dispositions queue a calendar sync; unconfigured syncs are recorded, never faked.
            </p>
            <input className={inputCls} placeholder="Calendar ID (primary)" value={calendarId}
              onChange={(e) => setCalendarId(e.target.value)}  aria-label="Calendar ID (primary)"/>
            <input className={inputCls} type="password" placeholder="Google refresh token (stored encrypted, never shown)"
              value={refreshToken} onChange={(e) => setRefreshToken(e.target.value)}  aria-label="Google refresh token (stored encrypted, never shown)"/>
            <button className={btnCls} disabled={!storeAvailable}
              onClick={async () => {
                await act(
                  () => put('/api/integrations/connectors/google_calendar', {
                    calendarId, refreshToken: refreshToken || undefined,
                  }),
                  'Google Calendar connector saved (audited).');
                setRefreshToken('');
              }}>
              Save Google Calendar connector
            </button>
          </div>

          <div className="space-y-2">
            <div className={labelCls}>Generic CRM (webhook + CSV)</div>
            <input className={inputCls} placeholder="Outbound webhook URL (https)" value={crmUrl}
              onChange={(e) => setCrmUrl(e.target.value)}  aria-label="Outbound webhook URL (https)"/>
            <textarea className={inputCls} rows={2} value={crmMapping}
              onChange={(e) => setCrmMapping(e.target.value)}
              placeholder='Field mapping JSON, e.g. {"company":"businessName","email_address":"email"}'  aria-label="Field mapping JSON, e.g. {&quot;company&quot;:&quot;businessName&quot;,&quot;email_address&quot;:&quot;email&quot;}"/>
            <div className="flex flex-wrap gap-2">
              <button className={btnCls} disabled={!storeAvailable}
                onClick={async () => {
                  let fieldMapping: any;
                  try { fieldMapping = JSON.parse(crmMapping || '{}'); }
                  catch { setError('Field mapping must be valid JSON'); return; }
                  const r = await act(
                    () => put('/api/integrations/connectors/generic_crm', {
                      outboundUrl: crmUrl || undefined, fieldMapping,
                    }),
                    'Generic CRM connector saved (audited).');
                  if (r?.inboundSigningSecret) {
                    setShownSecret({ label: 'Inbound CRM signing secret', value: r.inboundSigningSecret });
                  }
                }}>
                Save generic CRM connector
              </button>
              <a className={btnCls} href="/api/integrations/connectors/generic-crm/export.csv">
                Export leads CSV
              </a>
            </div>
            <textarea className={inputCls} rows={3} value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              placeholder="Paste CSV to import (field mapping applies; conflicts are last-write-wins and recorded)"  aria-label="Paste CSV to import (field mapping applies; conflicts are last-write-wins and recorded)"/>
            <button className={btnCls} disabled={!storeAvailable || !csvText.trim()}
              onClick={async () => {
                const r = await act(
                  () => post('/api/integrations/connectors/generic-crm/import', { csv: csvText }),
                  'CSV import finished — see sync log for conflicts/errors.');
                if (r) setNotice(`Import: ${r.created} created, ${r.updated} updated, ${r.conflicts} conflicts, ${(r.errors ?? []).length} errors.`);
              }}>
              Import CSV
            </button>
          </div>
        </div>

        <div className={labelCls}>Calendar events</div>
        <ul className="space-y-1 text-xs text-slate-400">
          {(connectors?.calendarEvents ?? []).slice(0, 20).map((e: any) => (
            <li key={e.id} className="flex items-center justify-between gap-2">
              <span>
                {e.title} · {e.status}
                {e.externalEventId ? ` · Google ${e.externalEventId}` : ''}
                {e.syncError ? ` · ${e.syncError}` : ''}
              </span>
              {e.status !== 'synced' && (
                <button className={btnCls}
                  onClick={() => act(
                    () => post(`/api/integrations/connectors/calendar-events/${e.id}/resync`),
                    'Calendar re-sync queued.')}>
                  Re-sync
                </button>
              )}
            </li>
          ))}
          {(connectors?.calendarEvents ?? []).length === 0 && <li>No calendar events yet.</li>}
        </ul>

        <div className={labelCls}>Sync log</div>
        <ul className="space-y-1 text-xs text-slate-400">
          {(connectors?.syncLogs ?? []).slice(0, 30).map((l: any) => (
            <li key={l.id}>
              {l.connectorType} · {l.direction} · {l.entityType}
              {l.entityId ? ` ${l.entityId}` : ''} · {l.action} · {l.status}
              {l.conflict ? ` · conflict ${JSON.stringify(l.conflict).slice(0, 160)}` : ''}
              {l.error ? ` · ${l.error}` : ''}
            </li>
          ))}
          {(connectors?.syncLogs ?? []).length === 0 && <li>No sync activity yet.</li>}
        </ul>
      </div>
    </div>
  );
}
