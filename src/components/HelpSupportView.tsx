import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sprint 6 batch C (MCA-054): Help centre + live system status +
 * in-app support tickets + changelog. Status comes from real
 * server checks (provider configuration, database mode, queue
 * depth) — no uptime/incident claims. Tickets are in-app only;
 * no email is sent.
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
  'min-h-[44px] rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-sm text-slate-100 placeholder:text-slate-400 w-full';
const btnCls =
  'min-h-[44px] rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50';
const primaryCls =
  'min-h-[44px] rounded bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50';
const cardCls = 'rounded border border-slate-800 bg-slate-900/60 p-4 space-y-3';
const labelCls = 'text-xs font-semibold uppercase tracking-wide text-slate-400';

export function HelpSupportView() {
  const [tab, setTab] = useState<'help' | 'status' | 'support' | 'changelog'>('help');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [help, setHelp] = useState<any>(null);
  const [status, setStatus] = useState<any>(null);
  const [tickets, setTickets] = useState<any>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [openArticle, setOpenArticle] = useState<string | null>(null);
  const [openTicket, setOpenTicket] = useState<any>(null);

  const [subject, setSubject] = useState('');
  const [ticketCategory, setTicketCategory] = useState('general');
  const [priority, setPriority] = useState('normal');
  const [message, setMessage] = useState('');
  const [reply, setReply] = useState('');
  const [replyInternal, setReplyInternal] = useState(false);

  const loadHelp = useCallback(async (q = '', cat = '') => {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (cat) params.set('category', cat);
    const body = await api(`/api/help${params.toString() ? `?${params}` : ''}`)
      .catch(() => null);
    setHelp(body);
  }, []);
  const loadStatus = useCallback(async () => {
    setStatus(await api('/api/status').catch(() => null));
  }, []);
  const loadTickets = useCallback(async () => {
    setTickets(await api('/api/support/tickets').catch(() => null));
  }, []);

  useEffect(() => { loadHelp(); loadStatus(); loadTickets(); },
    [loadHelp, loadStatus, loadTickets]);

  const act = async (fn: () => Promise<any>, done: string) => {
    setError(null); setNotice(null);
    try {
      const result = await fn();
      setNotice(done);
      await loadTickets();
      return result;
    } catch (err: any) {
      setError(err?.code ? `${err.message} (${err.code})` : err?.message || 'Action failed');
      return null;
    }
  };

  const openTicketDetail = async (id: number) => {
    const body = await api(`/api/support/tickets/${id}`).catch((e) => {
      setError(e?.message || 'Could not load ticket');
      return null;
    });
    setOpenTicket(body);
  };

  return (
    <div className="p-5 space-y-4 text-slate-200">
      <div>
        <h1 className="text-lg font-semibold text-white">Help & Support</h1>
        <p className="text-sm text-slate-400">
          Guides for the features as built, live configuration status, and in-app
          support tickets (no email is sent).
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {(['help', 'status', 'support', 'changelog'] as const).map((t) => (
          <button key={t}
            className={tab === t ? primaryCls : btnCls}
            onClick={() => setTab(t)}>
            {t === 'help' ? 'Help centre' : t === 'status' ? 'System status'
              : t === 'support' ? 'Support tickets' : 'Changelog'}
          </button>
        ))}
      </div>

      {error && (
        <div role="alert" className="rounded border border-red-800 bg-red-950/40 p-3 text-sm text-red-200">{error}</div>
      )}
      {notice && (
        <div role="status" aria-live="polite" className="rounded border border-emerald-800 bg-emerald-950/40 p-3 text-sm text-emerald-200">{notice}</div>
      )}

      {tab === 'help' && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <input className={`${inputCls} max-w-md`} placeholder="Search help…"
              value={query} onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') loadHelp(query, category); }}  aria-label="Search help"/>
            <select className={`${inputCls} max-w-xs`} value={category}
              onChange={(e) => { setCategory(e.target.value); loadHelp(query, e.target.value); }} aria-label="Category">
              <option value="">All categories</option>
              {(help?.categories ?? []).map((c: string) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <button className={primaryCls} onClick={() => loadHelp(query, category)}>
              Search
            </button>
          </div>
          {(help?.articles ?? []).map((a: any) => (
            <div key={a.id} className={cardCls}>
              <button className="text-left" onClick={() =>
                setOpenArticle(openArticle === a.id ? null : a.id)}>
                <div className="font-medium text-white">{a.title}</div>
                <div className="text-xs text-slate-500">{a.category}</div>
                <div className="text-sm text-slate-400">{a.summary}</div>
              </button>
              {openArticle === a.id && a.body.map((para: string, i: number) => (
                <p key={i} className="text-sm text-slate-300">{para}</p>
              ))}
            </div>
          ))}
          {help && help.articles.length === 0 && (
            <p className="text-sm text-slate-500">No articles match that search.</p>
          )}
        </div>
      )}

      {tab === 'status' && (
        <div className="space-y-4">
          <button className={btnCls} onClick={loadStatus}>Refresh status</button>
          {status ? (
            <>
              <div className={`rounded border p-3 text-sm ${
                status.degraded
                  ? 'border-amber-700 bg-amber-950/40 text-amber-200'
                  : 'border-emerald-800 bg-emerald-950/40 text-emerald-200'}`}>
                Overall: <strong>{status.status}</strong>
                {(status.degradedReasons ?? []).map((r: string) => (
                  <div key={r}>{r}</div>
                ))}
                <div className="text-xs opacity-80">
                  Checked {new Date(status.timestamp).toLocaleString()} · {status.note}
                </div>
              </div>
              <div className={cardCls}>
                <div className={labelCls}>Database</div>
                <div className="text-sm">
                  Mode: {status.database.mode} · Provider: {status.database.provider} ·
                  Configured: {String(status.database.configured)}
                </div>
                <div className={labelCls}>Providers (configuration only)</div>
                {Object.entries(status.providers || {}).map(([name, ok]: any) => (
                  <div key={name} className="flex flex-wrap items-center gap-2 text-sm">
                    <span className={`rounded px-2 py-0.5 text-xs ${
                      ok ? 'bg-emerald-950 text-emerald-200' : 'bg-slate-800 text-slate-400'}`}>
                      {ok ? 'configured' : 'not configured'}
                    </span>
                    <span className="font-medium text-white">{name}</span>
                    {status.providerNotes?.[name] && (
                      <span className="text-slate-400">{status.providerNotes[name]}</span>
                    )}
                  </div>
                ))}
                <div className={labelCls}>Durable queue (your organisation)</div>
                {status.queue?.available ? (
                  <div className="text-sm">
                    Total jobs: {status.queue.total}
                    {Object.entries(status.queue.byStatus || {}).map(([s, n]: any) => (
                      <span key={s} className="ml-2 rounded bg-slate-800 px-2 py-0.5 text-xs">
                        {s}: {n}
                      </span>
                    ))}
                    {status.queue.note && (
                      <div className="text-xs text-slate-500">{status.queue.note}</div>
                    )}
                  </div>
                ) : (
                  <div className="text-sm text-amber-200">{status.queue?.note}</div>
                )}
              </div>
            </>
          ) : (
            <p className="text-sm text-slate-500">Status unavailable.</p>
          )}
        </div>
      )}

      {tab === 'support' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className={cardCls}>
            <div className={labelCls}>New support ticket (in-app only, no email sent)</div>
            {tickets?.storeAvailable === false && (
              <p className="text-sm text-amber-200">{tickets.note}</p>
            )}
            <input className={inputCls} placeholder="Subject" value={subject}
              onChange={(e) => setSubject(e.target.value)}  aria-label="Subject"/>
            <div className="flex gap-2">
              <select className={inputCls} value={ticketCategory}
                onChange={(e) => setTicketCategory(e.target.value)} aria-label="Ticket category">
                {(tickets?.categories ?? ['general']).map((c: string) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
              <select className={inputCls} value={priority}
                onChange={(e) => setPriority(e.target.value)} aria-label="Priority">
                {(tickets?.priorities ?? ['normal']).map((p: string) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </div>
            <textarea className={inputCls} placeholder="Describe the issue, including any error code…"
              value={message} onChange={(e) => setMessage(e.target.value)}  aria-label="Describe the issue, including any error code"/>
            <button className={primaryCls}
              onClick={() => act(async () => {
                const result = await post('/api/support/tickets', {
                  subject, category: ticketCategory, priority, message,
                });
                setSubject(''); setMessage('');
                return result;
              }, 'Ticket created (in-app only; no email sent).')}>
              Create ticket
            </button>
          </div>

          <div className={cardCls}>
            <div className={labelCls}>Tickets</div>
            {(tickets?.tickets ?? []).map((t: any) => (
              <button key={t.id} className="block w-full text-left"
                onClick={() => openTicketDetail(t.id)}>
                <span className="font-medium text-white">{t.subject}</span>{' '}
                <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">{t.status}</span>{' '}
                <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">{t.priority}</span>{' '}
                <span className="text-xs text-slate-500">
                  {t.category} · {t.messageCount} messages · {t.createdByEmail}
                </span>
              </button>
            ))}
            {(tickets?.tickets ?? []).length === 0 && (
              <p className="text-sm text-slate-500">No tickets yet.</p>
            )}

            {openTicket?.ticket && (
              <div className="border-t border-slate-800 pt-3 space-y-3">
                <div className="font-medium text-white">
                  {openTicket.ticket.subject}{' '}
                  <span className="rounded bg-slate-800 px-2 py-0.5 text-xs">
                    {openTicket.ticket.status}
                  </span>
                </div>
                {openTicket.messages.map((m: any) => (
                  <div key={m.id} className="text-sm">
                    <span className="text-slate-500">
                      {m.authorEmail}{m.isInternal ? ' (internal note)' : ''}:
                    </span>{' '}
                    <span className="text-slate-300">{m.body}</span>
                  </div>
                ))}
                <textarea className={inputCls} placeholder="Reply…"
                  value={reply} onChange={(e) => setReply(e.target.value)}  aria-label="Reply"/>
                <label className="flex items-center gap-2 text-sm text-slate-400">
                  <input type="checkbox" checked={replyInternal}
                    onChange={(e) => setReplyInternal(e.target.checked)} />
                  Internal note (admins only; ignored for non-admins)
                </label>
                <div className="flex flex-wrap gap-2">
                  <button className={primaryCls}
                    onClick={() => act(async () => {
                      const result = await post(
                        `/api/support/tickets/${openTicket.ticket.id}/messages`,
                        { body: reply, isInternal: replyInternal });
                      setReply('');
                      await openTicketDetail(openTicket.ticket.id);
                      return result;
                    }, 'Reply added.')}>
                    Add reply
                  </button>
                  {(tickets?.statuses ?? []).map((s: string) => (
                    <button key={s} className={btnCls}
                      onClick={() => act(async () => {
                        const result = await patch(
                          `/api/support/tickets/${openTicket.ticket.id}`, { status: s });
                        await openTicketDetail(openTicket.ticket.id);
                        return result;
                      }, `Ticket moved to ${s} (admin workflow).`)}>
                      {s}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-slate-500">
                  Status changes require the support.manage permission (director/manager).
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'changelog' && (
        <div className="space-y-4">
          {(help?.changelog ?? []).map((entry: any) => (
            <div key={entry.sprint} className={cardCls}>
              <div className="font-medium text-white">
                {entry.sprint} — {entry.title}
              </div>
              <ul className="list-disc space-y-1 pl-5 text-sm text-slate-300">
                {entry.items.map((item: string) => <li key={item}>{item}</li>)}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
