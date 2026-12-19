import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sprint 5 batch C UI (MCA-045 AI SMS governance, MCA-047 sequences
 * + unified inbox, MCA-048 workflow builder).
 *
 * Honest labels throughout: AI SMS mode defaults to off; suggest
 * drafts have no send path; approve/auto drafts queue only after
 * confidence + consent + compliance + disclosure gates (queued is
 * not sent — dispatch re-checks); an unconfigured AI provider means
 * drafts are recorded unavailable, never fabricated. Sequence steps
 * re-check gates per step and stop on reply/opt-out. Inbox unread
 * counts are server counts over projected items. Workflow dry-runs
 * have no effects; external actions park for approval unless the
 * action is configured for gates mode; webhook-out is signed or
 * refused.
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

function StoreWarning({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <div className="rounded border border-amber-900 bg-amber-950/40 p-3 text-sm text-amber-200">
      Automation storage is not available yet (database migration 0013 not applied).
      Reads are degraded and changes will be refused until it is applied on staging first.
    </div>
  );
}

// ---------------------------------------------------------------------------
// MCA-045 AI SMS settings + drafts + QA
// ---------------------------------------------------------------------------

export function AiSmsPanel() {
  const { act, banners } = useAction();
  const [data, setData] = useState<any>(null);
  const [mode, setMode] = useState('off');
  const [threshold, setThreshold] = useState('85');
  const [qaRate, setQaRate] = useState('10');
  const [disclosure, setDisclosure] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [knowledgeRefs, setKnowledgeRefs] = useState('[]');
  const [leadId, setLeadId] = useState('');
  const [inboundText, setInboundText] = useState('');
  const [qaScores, setQaScores] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const result = await act(async () => api('/api/automation/ai-sms'));
    if (result) {
      setData(result);
      setMode(result.settings.mode);
      setThreshold(String(result.settings.autoConfidenceThresholdPercent));
      setQaRate(String(result.settings.qaSampleRatePercent));
      setDisclosure(result.settings.aiDisclosureText);
      setSystemPrompt(result.settings.systemPrompt || '');
      setKnowledgeRefs(JSON.stringify(result.settings.knowledgeRefs || [], null, 1));
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const settings = data?.settings;
  return (
    <div className="space-y-4">
      {banners}
      <StoreWarning show={data && !data.storeAvailable} />
      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">AI SMS governance (MCA-045)</h2>
        <p className="text-sm text-slate-400">
          Mode <span className="text-slate-100">{settings?.mode ?? '…'}</span> · config
          version {settings?.configVersion ?? '—'} · provider{' '}
          {settings?.providerConfigured
            ? `configured (${settings.providerName})`
            : 'NOT configured — drafts record unavailable, never fabricated'}.
        </p>
        <p className="text-sm text-slate-400">
          <strong>Off</strong>: no drafts. <strong>Suggest</strong>: draft shown, no send
          path. <strong>Approve</strong>: manager approves before queueing.{' '}
          <strong>Auto</strong>: queues only at/above the confidence threshold AND with
          consent, compliance (quiet hours/caps) and AI-disclosure gates passing —
          otherwise it parks for approval. Queued is not sent; dispatch re-checks gates.
        </p>
        <div className="flex flex-wrap gap-2">
          <select className={inputCls} value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Mode">
            {['off', 'suggest', 'approve', 'auto'].map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
          <label className="text-sm text-slate-400">
            Auto threshold %
            <input className={`${inputCls} ml-1 w-20`} value={threshold}
              onChange={(e) => setThreshold(e.target.value)}  aria-label="Threshold"/>
          </label>
          <label className="text-sm text-slate-400">
            QA sample %
            <input className={`${inputCls} ml-1 w-20`} value={qaRate}
              onChange={(e) => setQaRate(e.target.value)}  aria-label="Qa rate"/>
          </label>
          <input className={inputCls} placeholder="AI disclosure text (required)"
            value={disclosure} onChange={(e) => setDisclosure(e.target.value)}  aria-label="AI disclosure text (required)"/>
        </div>
        <textarea className={`${inputCls} w-full`} rows={2}
          placeholder="System prompt (optional)"
          value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)}  aria-label="System prompt (optional)"/>
        <textarea className={`${inputCls} w-full font-mono text-xs`} rows={3}
          placeholder='Knowledge refs JSON: [{"id":"pricing","title":"Pricing page","url":"https://…"}]'
          value={knowledgeRefs} onChange={(e) => setKnowledgeRefs(e.target.value)}  aria-label="Knowledge refs JSON: [{&quot;id&quot;:&quot;pricing&quot;,&quot;title&quot;:&quot;Pricing page&quot;,&quot;url&quot;:&quot;https://&quot;}]"/>
        <button className={primaryCls} onClick={async () => {
          let refs: any;
          try { refs = JSON.parse(knowledgeRefs || '[]'); } catch {
            await act(async () => { throw new Error('Knowledge refs must be valid JSON'); });
            return;
          }
          await act(async () => {
            await patch('/api/automation/ai-sms/settings', {
              mode,
              autoConfidenceThresholdPercent: Number(threshold),
              qaSampleRatePercent: Number(qaRate),
              aiDisclosureText: disclosure,
              systemPrompt: systemPrompt || null,
              knowledgeRefs: refs,
            });
            await load();
          }, 'AI SMS settings saved (config version incremented).');
        }}>Save settings (manager)</button>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Generate draft</h2>
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Lead ID" value={leadId}
            onChange={(e) => setLeadId(e.target.value)}  aria-label="Lead ID"/>
          <input className={`${inputCls} flex-1`} placeholder="Latest inbound text (optional)"
            value={inboundText} onChange={(e) => setInboundText(e.target.value)}  aria-label="Latest inbound text (optional)"/>
          <button className={btnCls} onClick={async () => {
            const result = await act(async () => post('/api/automation/ai-sms/drafts', {
              leadId: Number(leadId), inboundText: inboundText || undefined,
            }));
            if (result) {
              await act(async () => result, result.note || `Draft ${result.draft.status}.`);
              await load();
            }
          }}>Generate</button>
        </div>
        <p className="text-sm text-slate-400">
          Pending approval: {data?.summary?.pendingApproval ?? 0} · queued:{' '}
          {data?.summary?.queued ?? 0} · QA pending: {data?.summary?.qaPending ?? 0}
        </p>
        {(data?.drafts || []).map((d: any) => (
          <div key={d.id} className="border-t border-slate-800 pt-2 text-sm text-slate-300">
            <div>
              <span className="text-slate-100">#{d.id}</span> lead {d.leadId} · {d.mode} ·{' '}
              <strong>{d.status}</strong>
              {d.intent ? ` · intent ${d.intent}` : ''}
              {d.confidencePercent != null ? ` · confidence ${d.confidencePercent}%` : ''}
              {d.parkReason ? ` · parked: ${d.parkReason}` : ''}
              {d.gateCode && d.gateCode !== 'OK' ? ` · ${d.gateCode}: ${d.gateReason}` : ''}
              {d.externalJobId ? ` · job ${d.externalJobId} (queued, not sent)` : ''}
            </div>
            {d.draftText && <p className="text-slate-400">“{d.draftText}”</p>}
            {(d.knowledgeRefsUsed?.length > 0 || d.ungroundedRefs?.length > 0) && (
              <p className="text-xs text-slate-500">
                grounded refs: {(d.knowledgeRefsUsed || []).join(', ') || 'none'}
                {d.ungroundedRefs?.length ? ` · UNGROUNDED: ${d.ungroundedRefs.join(', ')}` : ''}
                {' '}· model {d.model || 'not reported'} · config v{d.configVersion}
              </p>
            )}
            {d.status === 'pending_approval' && (
              <div className="mt-1 flex gap-2">
                <button className={btnCls} onClick={async () => {
                  await act(async () => {
                    await post(`/api/automation/ai-sms/drafts/${d.id}/decide`, { decision: 'approve' });
                    await load();
                  }, 'Draft approved and queued (dispatch re-checks gates).');
                }}>Approve + queue (manager)</button>
                <button className={btnCls} onClick={async () => {
                  await act(async () => {
                    await post(`/api/automation/ai-sms/drafts/${d.id}/decide`, { decision: 'reject' });
                    await load();
                  }, 'Draft rejected.');
                }}>Reject</button>
              </div>
            )}
          </div>
        ))}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">QA sampling queue</h2>
        {(data?.qaSamples || []).length === 0 && (
          <p className="text-sm text-slate-400">No QA samples yet. Queued drafts are sampled at the configured rate.</p>
        )}
        {(data?.qaSamples || []).map((q: any) => (
          <div key={q.id} className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
            <span>Sample #{q.id} · draft {q.draftId} · {q.sampleReason} · {q.status}
              {q.score ? ` · score ${q.score}/5` : ''}</span>
            {q.status === 'pending' && (
              <>
                <input className={`${inputCls} w-16`} placeholder="1-5"
                  value={qaScores[q.id] || ''}
                  onChange={(e) => setQaScores({ ...qaScores, [q.id]: e.target.value })}  aria-label="1-5"/>
                <button className={btnCls} onClick={async () => {
                  await act(async () => {
                    await post(`/api/automation/ai-sms/qa/${q.id}/review`, {
                      score: Number(qaScores[q.id]),
                    });
                    await load();
                  }, 'QA review recorded.');
                }}>Review</button>
              </>
            )}
          </div>
        ))}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// MCA-047 sequences + inbox
// ---------------------------------------------------------------------------

export function SequencesInboxPanel() {
  const { act, banners } = useAction();
  const [data, setData] = useState<any>(null);
  const [inbox, setInbox] = useState<any>(null);
  const [thread, setThread] = useState<any>(null);
  const [name, setName] = useState('');
  const [stepsJson, setStepsJson] = useState(
    '[{"stepType":"sms","delayMinutes":0,"config":{"template":"Hi {{contactName}}, following up from {{businessName}}."}},{"stepType":"call_task","delayMinutes":1440,"config":{"taskTitle":"Call {{businessName}}"}}]');
  const [exitOnReply, setExitOnReply] = useState(true);
  const [enrolSequenceId, setEnrolSequenceId] = useState('');
  const [enrolLeadIds, setEnrolLeadIds] = useState('');
  const [enrolSegmentId, setEnrolSegmentId] = useState('');
  const [threadLeadId, setThreadLeadId] = useState('');
  const [replyChannel, setReplyChannel] = useState('sms');
  const [replyText, setReplyText] = useState('');
  const [replySubject, setReplySubject] = useState('');
  const [replyFrom, setReplyFrom] = useState('');
  const [assignUserId, setAssignUserId] = useState('');

  const load = useCallback(async () => {
    const [seq, box] = await Promise.all([
      act(async () => api('/api/automation/sequences')),
      act(async () => api('/api/automation/inbox')),
    ]);
    if (seq) setData(seq);
    if (box) setInbox(box);
  }, []);
  useEffect(() => { load(); }, [load]);

  const openThread = async (path: string) => {
    const result = await act(async () => api(path));
    if (result) setThread(result);
  };

  return (
    <div className="space-y-4">
      {banners}
      <StoreWarning show={(data && !data.storeAvailable) || (inbox && !inbox.storeAvailable)} />

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Sequences (MCA-047)</h2>
        <p className="text-sm text-slate-400">
          Steps (SMS / email / call-task) run on the durable queue with delays; every
          step re-checks exit conditions and consent/compliance gates before queueing.
          A reply or opt-out stops the sequence. Call-task creates a task — no call is placed.
        </p>
        {(data?.sequences || []).map((s: any) => (
          <div key={s.id} className="border-t border-slate-800 pt-2 text-sm text-slate-300">
            <span className="text-slate-100">{s.name}</span> · {s.status} · {s.steps.length} step(s)
            {' '}· enrolments {s.enrolments.active} active / {s.enrolments.completed} completed
            {' '}/ {s.enrolments.exited} exited / {s.enrolments.blocked} blocked
            {' '}· exit on reply {s.exitOnReply ? 'yes' : 'no'}, opt-out {s.exitOnOptOut ? 'yes' : 'no'}
            {s.goal ? ` · goal ${s.goal.type}=${s.goal.value}` : ''}
            <div className="mt-1 flex gap-2">
              <button className={btnCls} onClick={() => setEnrolSequenceId(String(s.id))}>
                Enrol into this
              </button>
              <button className={btnCls} onClick={async () => {
                await act(async () => {
                  await patch(`/api/automation/sequences/${s.id}`, {
                    status: s.status === 'active' ? 'paused' : 'active',
                  });
                  await load();
                }, s.status === 'active' ? 'Sequence paused (steps hold).' : 'Sequence re-activated.');
              }}>{s.status === 'active' ? 'Pause' : 'Activate'}</button>
            </div>
          </div>
        ))}
        <div className="space-y-2 border-t border-slate-800 pt-3">
          <input className={inputCls} placeholder="Sequence name" value={name}
            onChange={(e) => setName(e.target.value)}  aria-label="Sequence name"/>
          <textarea className={`${inputCls} w-full font-mono text-xs`} rows={4}
            value={stepsJson} onChange={(e) => setStepsJson(e.target.value)}  aria-label="Steps json"/>
          <label className="flex items-center gap-2 text-sm text-slate-300">
            <input type="checkbox" checked={exitOnReply}
              onChange={(e) => setExitOnReply(e.target.checked)} />
            Exit on reply (recommended)
          </label>
          <button className={primaryCls} onClick={async () => {
            let steps: any;
            try { steps = JSON.parse(stepsJson); } catch {
              await act(async () => { throw new Error('Steps must be valid JSON'); });
              return;
            }
            await act(async () => {
              await post('/api/automation/sequences', { name, steps, exitOnReply });
              await load();
            }, 'Sequence created.');
          }}>Create sequence (manager)</button>
        </div>
        <div className="flex flex-wrap gap-2 border-t border-slate-800 pt-3">
          <input className={inputCls} placeholder="Sequence ID" value={enrolSequenceId}
            onChange={(e) => setEnrolSequenceId(e.target.value)}  aria-label="Sequence ID"/>
          <input className={inputCls} placeholder="Lead IDs (comma separated)"
            value={enrolLeadIds} onChange={(e) => setEnrolLeadIds(e.target.value)}  aria-label="Lead IDs (comma separated)"/>
          <input className={inputCls} placeholder="or Segment ID" value={enrolSegmentId}
            onChange={(e) => setEnrolSegmentId(e.target.value)}  aria-label="or Segment ID"/>
          <button className={btnCls} onClick={async () => {
            const result = await act(async () => post(
              `/api/automation/sequences/${enrolSequenceId}/enrol`,
              enrolSegmentId
                ? { segmentId: Number(enrolSegmentId) }
                : { leadIds: enrolLeadIds.split(/[,\s]+/).filter(Boolean).map(Number) }));
            if (result) {
              await act(async () => result,
                `Enrolled ${result.enrolled} lead(s); ${result.skipped.length} skipped. ${result.note}`);
              await load();
            }
          }}>Enrol</button>
        </div>
        {(data?.enrolments || []).slice(0, 20).map((e: any) => (
          <div key={e.id} className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
            <span>Enrolment #{e.id} · sequence {e.sequenceId} · lead {e.leadId} · {e.status}
              {' '}· step {e.currentStepIndex}{e.exitReason ? ` · ${e.exitReason}` : ''}</span>
            {e.status === 'active' && (
              <>
                <button className={btnCls} onClick={async () => {
                  const result = await act(async () =>
                    post(`/api/automation/sequences/enrolments/${e.id}/advance`));
                  if (result) {
                    await act(async () => result,
                      `Advance: ${result.reason} (enrolment ${result.enrolment.status}).`);
                    await load();
                  }
                }}>Advance now</button>
                <button className={btnCls} onClick={async () => {
                  await act(async () => {
                    await post(`/api/automation/sequences/enrolments/${e.id}/cancel`);
                    await load();
                  }, 'Enrolment cancelled.');
                }}>Cancel</button>
              </>
            )}
          </div>
        ))}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">
          Unified inbox · {inbox?.totalUnread ?? 0} unread (server count)
        </h2>
        <p className="text-sm text-slate-400">
          Threaded per lead across SMS (inbound webhook + replies sent here), email
          attempts, inbound calls, voicemail metadata (audio stays at Telnyx) and
          Sophia call syncs. Historical SMS rows are not backfilled. Replies queue
          through the gated senders — queued is not sent.
        </p>
        <div className="flex flex-wrap gap-2">
          <input className={inputCls} placeholder="Open thread by Lead ID"
            value={threadLeadId} onChange={(e) => setThreadLeadId(e.target.value)}  aria-label="Open thread by Lead ID"/>
          <button className={btnCls}
            onClick={() => openThread(`/api/automation/inbox/lead/${threadLeadId}`)}>
            Open / sync thread
          </button>
        </div>
        {(inbox?.conversations || []).map((c: any) => (
          <button key={c.id} className="block w-full text-left text-sm text-slate-300 hover:text-slate-100"
            onClick={() => openThread(`/api/automation/inbox/${c.id}`)}>
            {c.businessName || `Lead ${c.leadId}`}
            {c.unreadCount ? ` · ${c.unreadCount} unread` : ''}
            {c.assignedUserId ? ` · assigned to user ${c.assignedUserId}` : ' · unassigned'}
            {c.lastChannel ? ` · last ${c.lastChannel}` : ''}
            {c.lastPreview ? ` — ${c.lastPreview}` : ''}
          </button>
        ))}
        {thread && (
          <div className="space-y-2 border-t border-slate-800 pt-3">
            <p className="text-sm text-slate-100">
              {thread.lead.businessName || `Lead ${thread.lead.id}`} · {thread.lead.pipelineStage || 'no stage'}
              {' '}· {thread.conversation.unreadCount} unread
              {thread.conversation.assignedUserId
                ? ` · assigned to user ${thread.conversation.assignedUserId}` : ' · unassigned'}
            </p>
            {thread.items.map((i: any) => (
              <div key={i.id} className="text-sm text-slate-300">
                <span className="text-slate-500">
                  {i.occurredAt ? new Date(i.occurredAt).toLocaleString() : ''} · {i.channel} · {i.direction}
                  {i.status ? ` · ${i.status}` : ''}
                  {i.direction === 'inbound' && !i.readAt ? ' · UNREAD' : ''}
                </span>
                {i.subject && <div className="text-slate-100">{i.subject}</div>}
                <div>{i.body}</div>
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <button className={btnCls} onClick={async () => {
                await act(async () => {
                  await post(`/api/automation/inbox/${thread.conversation.id}/read`);
                  await openThread(`/api/automation/inbox/${thread.conversation.id}`);
                  await load();
                }, 'Marked read.');
              }}>Mark read</button>
              <input className={inputCls} placeholder="Assign user ID (blank = unassign)"
                value={assignUserId} onChange={(e) => setAssignUserId(e.target.value)}  aria-label="Assign user ID (blank = unassign)"/>
              <button className={btnCls} onClick={async () => {
                await act(async () => {
                  await patch(`/api/automation/inbox/${thread.conversation.id}/assign`, {
                    assignedUserId: assignUserId ? Number(assignUserId) : null,
                  });
                  await openThread(`/api/automation/inbox/${thread.conversation.id}`);
                  await load();
                }, 'Assignment saved.');
              }}>Assign</button>
            </div>
            <div className="flex flex-wrap gap-2">
              <select className={inputCls} value={replyChannel}
                onChange={(e) => setReplyChannel(e.target.value)} aria-label="Reply channel">
                <option value="sms">SMS reply</option>
                <option value="email">Email reply</option>
              </select>
              {replyChannel === 'email' && (
                <>
                  <input className={inputCls} placeholder="From (verified domain)"
                    value={replyFrom} onChange={(e) => setReplyFrom(e.target.value)}  aria-label="From (verified domain)"/>
                  <input className={inputCls} placeholder="Subject"
                    value={replySubject} onChange={(e) => setReplySubject(e.target.value)}  aria-label="Subject"/>
                </>
              )}
              <input className={`${inputCls} flex-1`} placeholder="Reply text"
                value={replyText} onChange={(e) => setReplyText(e.target.value)}  aria-label="Reply text"/>
              <button className={primaryCls} onClick={async () => {
                const result = await act(async () => post(
                  `/api/automation/inbox/${thread.conversation.id}/reply`, {
                    channel: replyChannel, content: replyText,
                    subject: replySubject || undefined,
                    fromEmail: replyFrom || undefined,
                  }));
                if (result) {
                  setReplyText('');
                  await act(async () => result, result.note || 'Reply queued.');
                  await openThread(`/api/automation/inbox/${thread.conversation.id}`);
                }
              }}>Queue reply</button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// MCA-048 workflows
// ---------------------------------------------------------------------------

export function WorkflowsPanel() {
  const { act, banners } = useAction();
  const [data, setData] = useState<any>(null);
  const [name, setName] = useState('');
  const [definitionJson, setDefinitionJson] = useState(JSON.stringify({
    trigger: { type: 'reply_received', config: {} },
    conditions: [{ field: 'reply_text', operator: 'contains', value: 'price' }],
    actions: [
      { type: 'create_task', config: { taskTitle: 'Reply mentioned price — follow up' } },
      { type: 'send_sms', config: { template: 'Thanks {{contactName}} — sending pricing shortly.', approvalMode: 'approval' } },
    ],
  }, null, 1));
  const [triggerLeadId, setTriggerLeadId] = useState('');
  const [triggerType, setTriggerType] = useState('lead_created');
  const [dryRun, setDryRun] = useState(true);
  const [runDetail, setRunDetail] = useState<any>(null);

  const load = useCallback(async () => {
    const result = await act(async () => api('/api/automation/workflows'));
    if (result) setData(result);
  }, []);
  useEffect(() => { load(); }, [load]);

  const parseDefinition = async () => {
    try {
      return JSON.parse(definitionJson);
    } catch {
      await act(async () => { throw new Error('Definition must be valid JSON'); });
      return null;
    }
  };

  return (
    <div className="space-y-4">
      {banners}
      <StoreWarning show={data && !data.storeAvailable} />
      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Workflow builder (MCA-048)</h2>
        <p className="text-sm text-slate-400">
          Versioned definitions (draft → publish → rollback; published versions are
          immutable). Triggers: {(data?.triggerTypes || []).join(', ')}. Internal actions
          run in-process; external actions (SMS/email/AI call/webhook) park for manager
          approval unless configured <code>approvalMode: "gates"</code>. Webhook-out is{' '}
          {data?.webhookSigningConfigured
            ? 'HMAC-signed (secret configured)'
            : 'REFUSED until WORKFLOW_WEBHOOK_SIGNING_SECRET is set — never unsigned'}.
          Dry-runs evaluate and report planned actions with no effects.
        </p>
        {(data?.workflows || []).map((w: any) => (
          <div key={w.id} className="border-t border-slate-800 pt-2 text-sm text-slate-300">
            <span className="text-slate-100">{w.name}</span> · {w.status}
            {' '}· published {w.publishedVersion ? `v${w.publishedVersion}` : 'none'}
            {w.versions.map((v: any) => (
              <div key={v.id} className="ml-3 flex flex-wrap items-center gap-2">
                <span>v{v.version} · {v.status} · trigger {v.definition?.trigger?.type}
                  {' '}· {(v.definition?.actions || []).length} action(s)</span>
                {v.status !== 'published' && (
                  <button className={btnCls} onClick={async () => {
                    await act(async () => {
                      await post(`/api/automation/workflows/${w.id}/versions/${v.id}/publish`);
                      await load();
                    }, v.status === 'superseded'
                      ? `Rolled back to v${v.version}.` : `Published v${v.version}.`);
                  }}>{v.status === 'superseded' ? 'Rollback to this' : 'Publish'}</button>
                )}
              </div>
            ))}
            <div className="mt-1 flex gap-2">
              <button className={btnCls} onClick={async () => {
                const definition = await parseDefinition();
                if (!definition) return;
                await act(async () => {
                  await post(`/api/automation/workflows/${w.id}/versions`, { definition });
                  await load();
                }, 'New draft version created from the definition below.');
              }}>New draft from definition below</button>
              <button className={btnCls} onClick={async () => {
                await act(async () => {
                  await patch(`/api/automation/workflows/${w.id}`, {
                    status: w.status === 'active' ? 'paused' : 'active',
                  });
                  await load();
                }, w.status === 'active' ? 'Workflow paused.' : 'Workflow re-activated.');
              }}>{w.status === 'active' ? 'Pause' : 'Activate'}</button>
            </div>
          </div>
        ))}
        <div className="space-y-2 border-t border-slate-800 pt-3">
          <input className={inputCls} placeholder="Workflow name" value={name}
            onChange={(e) => setName(e.target.value)}  aria-label="Workflow name"/>
          <textarea className={`${inputCls} w-full font-mono text-xs`} rows={10}
            value={definitionJson} onChange={(e) => setDefinitionJson(e.target.value)}  aria-label="Definition json"/>
          <button className={primaryCls} onClick={async () => {
            const definition = await parseDefinition();
            if (!definition) return;
            await act(async () => {
              await post('/api/automation/workflows', { name, definition });
              await load();
            }, 'Workflow created as draft v1 — publish it to go live.');
          }}>Create workflow (manager)</button>
        </div>
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">Emit trigger / dry-run</h2>
        <p className="text-sm text-slate-400">
          Reply triggers also fire automatically from the inbound SMS webhook; the
          no-reply timer runs from cron. Other triggers emit here or via the API with
          an idempotency key — duplicates never re-execute.
        </p>
        <div className="flex flex-wrap gap-2">
          <select className={inputCls} value={triggerType}
            onChange={(e) => setTriggerType(e.target.value)} aria-label="Trigger type">
            {(data?.triggerTypes || ['lead_created']).map((t: string) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
          <input className={inputCls} placeholder="Lead ID" value={triggerLeadId}
            onChange={(e) => setTriggerLeadId(e.target.value)}  aria-label="Lead ID"/>
          <label className="flex items-center gap-2 text-sm text-slate-300">
            <input type="checkbox" checked={dryRun}
              onChange={(e) => setDryRun(e.target.checked)} />
            Dry-run (no effects)
          </label>
          <button className={btnCls} onClick={async () => {
            const result = await act(async () => post('/api/automation/workflows/trigger', {
              triggerType, leadId: Number(triggerLeadId), dryRun,
              idempotencyKey: `ui:${triggerType}:${triggerLeadId}:${Date.now()}`,
              context: {},
            }));
            if (result) {
              await act(async () => result,
                `${result.runs.length} run(s) queued, ${result.skipped.length} skipped. Execute a run below to see its log.`);
              await load();
            }
          }}>Emit</button>
          <button className={btnCls} onClick={async () => {
            const result = await act(async () =>
              post('/api/automation/workflows/no-reply-sweep'));
            if (result) {
              await act(async () => result,
                `No-reply sweep: checked ${result.checked}, emitted ${result.emitted}, duplicates ${result.duplicates}.`);
              await load();
            }
          }}>Run no-reply sweep (manager)</button>
        </div>
        {(data?.runs || []).slice(0, 20).map((r: any) => (
          <div key={r.id} className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
            <span>Run #{r.id} · workflow {r.workflowId} v{r.version ?? '—'} · lead {r.leadId}
              {' '}· {r.triggerType}{r.dryRun ? ' · DRY-RUN' : ''} · <strong>{r.status}</strong>
              {r.error ? ` · ${r.error}` : ''}</span>
            <button className={btnCls} onClick={async () => {
              const result = await act(async () =>
                post(`/api/automation/workflows/runs/${r.id}/execute`));
              if (result) {
                setRunDetail(result);
                await load();
              }
            }}>Execute / log</button>
          </div>
        ))}
        {runDetail && (
          <pre className="max-h-80 overflow-auto rounded bg-slate-950 p-3 text-xs text-slate-300">
            {JSON.stringify(runDetail, null, 1)}
          </pre>
        )}
      </section>

      <section className={cardCls}>
        <h2 className="font-medium text-slate-100">External-action approvals</h2>
        {(data?.approvals || []).filter((a: any) => a.status === 'pending').length === 0 && (
          <p className="text-sm text-slate-400">No pending approvals.</p>
        )}
        {(data?.approvals || []).map((a: any) => (
          <div key={a.id} className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
            <span>Approval #{a.id} · {a.actionType} · run {a.workflowRunId} · {a.status}
              {a.externalJobId ? ` · job ${a.externalJobId} (queued, not sent)` : ''}</span>
            {a.status === 'pending' && (
              <>
                <button className={btnCls} onClick={async () => {
                  const result = await act(async () =>
                    post(`/api/automation/workflows/approvals/${a.id}/decide`, { decision: 'approve' }));
                  if (result) {
                    await act(async () => result, result.executed
                      ? 'Approved and queued through the gated sender.'
                      : `Approved but execution failed: ${result.error || 'see log'}`);
                    await load();
                  }
                }}>Approve (manager)</button>
                <button className={btnCls} onClick={async () => {
                  await act(async () => {
                    await post(`/api/automation/workflows/approvals/${a.id}/decide`, { decision: 'reject' });
                    await load();
                  }, 'Approval rejected; run failed at the gate.');
                }}>Reject</button>
              </>
            )}
          </div>
        ))}
      </section>
    </div>
  );
}
