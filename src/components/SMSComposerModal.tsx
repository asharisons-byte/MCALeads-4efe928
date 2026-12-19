import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Lead,
  SMSType,
  PersonalizationLevel,
  SMSMessage,
} from '../types';
import {
  validateAndNormalizePhone,
  checkSMSEligibility,
  detectSMSType,
  detectSMSPersonalizationLevel,
  generateSophiaSMS,
  sendOutboundSMS,
  calculateSmsSegments,
  getLeadSMSHistory,
  generateSmsIdempotencyKey,
  isSmsFailureStatus,
} from '../services/messagingService';
import { SMSMediaAttachments } from './SMSMediaAttachments';
import {
  X,
  Sparkles,
  RefreshCw,
  Send,
  Copy,
  Check,
  AlertTriangle,
  CheckCircle2,
  ShieldAlert,
  Phone,
  Building2,
  Flame,
  Info,
  History,
  ArrowUpRight,
  ArrowDownLeft,
  CheckCheck,
  AlertCircle,
  Clock,
  Search,
  ArrowUpDown,
  MessageSquare,
} from 'lucide-react';

interface SMSComposerModalProps {
  lead: Lead;
  isOpen: boolean;
  onClose: () => void;
  onSMSSent?: (message: SMSMessage) => void;
  initialType?: SMSType;
  prefillContent?: string;
}

type ModalView = 'compose' | 'history';
type HistoryFilter = 'ALL' | 'OUTGOING' | 'INCOMING' | 'FAILED';

export const SMSComposerModal: React.FC<SMSComposerModalProps> = ({
  lead,
  isOpen,
  onClose,
  onSMSSent,
  initialType,
  prefillContent,
}) => {
  const [activeView, setActiveView] = useState<ModalView>('compose');
  const [smsType, setSmsType] = useState<SMSType>(initialType || 'Initial Outreach');
  const [personalizationLevel, setPersonalizationLevel] = useState<PersonalizationLevel>(
    detectSMSPersonalizationLevel(lead)
  );
  const [content, setContent] = useState<string>(prefillContent || '');
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    idempotencyKeyRef.current = null;
  }, [lead.lead_id, content, smsType, isOpen]);

  // Embedded SMS History state
  const [historyMessages, setHistoryMessages] = useState<SMSMessage[]>([]);
  const [isHistoryLoading, setIsHistoryLoading] = useState(false);
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('ALL');
  const [historySearch, setHistorySearch] = useState('');
  const [newestFirst, setNewestFirst] = useState(false);

  // Confirm-First 3-step flow
  type ConfirmStep = 'step1' | 'step2' | 'step3' | 'step3b';
  const CONFIRM_FIRST_TYPES: SMSType[] = ['Confirm Contact', 'Website Hook', 'Website Pitch', 'Objection Handler'];
  const isConfirmFirstType = (t?: SMSType) => !!t && CONFIRM_FIRST_TYPES.includes(t);

  const TYPE_TO_STEP: Partial<Record<SMSType, ConfirmStep>> = {
    'Confirm Contact': 'step1',
    'Website Hook': 'step2',
    'Website Pitch': 'step3',
    'Objection Handler': 'step3b',
  };

  const [confirmFirstMode, setConfirmFirstMode] = useState(() => isConfirmFirstType(initialType));
  const [confirmStep, setConfirmStep] = useState<ConfirmStep>(
    () => (initialType && TYPE_TO_STEP[initialType]) || 'step1'
  );

  const CONFIRM_STEP_TYPE: Record<ConfirmStep, SMSType> = {
    step1: 'Confirm Contact',
    step2: 'Website Hook',
    step3: 'Website Pitch',
    step3b: 'Objection Handler',
  };

  const CONFIRM_STEP_LABEL: Record<ConfirmStep, string> = {
    step1: 'Step 1 — Confirm Contact',
    step2: 'Step 2 — Website Hook',
    step3: 'Step 3 — Pitch',
    step3b: 'Step 3B — Objection Handler',
  };

  function activateConfirmFirst() {
    setConfirmFirstMode(true);
    setConfirmStep('step1');
    setSmsType('Confirm Contact');
    setContent('');
    handleGenerate('Confirm Contact');
  }

  function deactivateConfirmFirst() {
    setConfirmFirstMode(false);
    setSmsType('Initial Outreach');
    setContent('');
  }

  function advanceStep() {
    const next: Record<ConfirmStep, ConfirmStep> = {
      step1: 'step2', step2: 'step3', step3: 'step3b', step3b: 'step3b',
    };
    const nextStep = next[confirmStep];
    setConfirmStep(nextStep);
    setContent('');
    setSmsType(CONFIRM_STEP_TYPE[nextStep]);
    handleGenerate(CONFIRM_STEP_TYPE[nextStep]);
  }

  function jumpToObjection() {
    setConfirmStep('step3b');
    setContent('');
    setSmsType('Objection Handler');
    handleGenerate('Objection Handler');
  }

  // Phone validation & eligibility check
  const phoneVal = validateAndNormalizePhone(lead.phone);
  const eligibility = checkSMSEligibility(lead, phoneVal);

  const { characterCount, segmentsCount } = calculateSmsSegments(content);

  async function loadSmsHistory(): Promise<SMSMessage[]> {
    setIsHistoryLoading(true);
    try {
      const history = await getLeadSMSHistory(lead, true);
      setHistoryMessages(history);
      return history;
    } finally {
      setIsHistoryLoading(false);
    }
  }

  useEffect(() => {
    if (!isOpen) return;
    setActiveView('compose');
    setHistoryFilter('ALL');
    setHistorySearch('');
  }, [isOpen, lead.lead_id]);

  // Load history first, then resolve async initial SMS type & auto-generate on open if empty
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    async function initTypeAndDraft() {
      const loadedHistory = await loadSmsHistory();
      if (cancelled) return;

      let resolvedType = initialType;
      if (!resolvedType) {
        try {
          resolvedType = await detectSMSType(lead);
        } catch {
          resolvedType = 'Initial Outreach';
        }
      }
      if (cancelled) return;
      setSmsType(resolvedType);
      if (!content && eligibility.canSend) {
        if (isConfirmFirstType(resolvedType)) {
          handleGenerate(resolvedType, loadedHistory);
        } else {
          handleGenerate(resolvedType, loadedHistory);
        }
      }
    }
    initTypeAndDraft();
    return () => {
      cancelled = true;
    };
  }, [isOpen, lead.lead_id]);

  const historyCounts = useMemo(() => {
    let outgoing = 0;
    let incoming = 0;
    let failed = 0;
    for (const m of historyMessages) {
      if (isSmsFailureStatus(m.status)) {
        failed += 1;
      } else if (m.direction === 'INBOUND') {
        incoming += 1;
      } else {
        outgoing += 1;
      }
    }
    return {
      total: historyMessages.length,
      outgoing,
      incoming,
      failed,
    };
  }, [historyMessages]);

  const filteredHistoryMessages = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    const list = historyMessages.filter((m) => {
      const isFailure = isSmsFailureStatus(m.status);
      if (historyFilter === 'OUTGOING' && (m.direction !== 'OUTBOUND' || isFailure)) return false;
      if (historyFilter === 'INCOMING' && m.direction !== 'INBOUND') return false;
      if (historyFilter === 'FAILED' && !isFailure) return false;
      if (q) {
        const contentMatch = m.content.toLowerCase().includes(q);
        const statusMatch = m.status.toLowerCase().includes(q);
        const typeMatch = (m.sms_type || '').toLowerCase().includes(q);
        const phoneMatch = (m.phone_number || m.phone_e164 || '').toLowerCase().includes(q);
        return contentMatch || statusMatch || typeMatch || phoneMatch;
      }
      return true;
    });
    return newestFirst ? [...list].reverse() : list;
  }, [historyMessages, historyFilter, historySearch, newestFirst]);

  if (!isOpen) return null;

  async function handleGenerate(overrideSmsType?: SMSType, overrideHistory?: SMSMessage[]) {
    setIsGenerating(true);
    setErrorMessage(null);
    try {
      const result = await generateSophiaSMS(lead, {
        smsType: overrideSmsType ?? smsType,
        personalizationLevel,
        conversationHistory: overrideHistory ?? historyMessages,
      });
      setContent(result.content);
    } catch (err: any) {
      console.error('Generation error', err);
      setErrorMessage('Failed to generate SMS. Please try again.');
    } finally {
      setIsGenerating(false);
    }
  }

  function handleCopy() {
    if (!content) return;
    navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  async function handleConfirmSend() {
    if (!eligibility.canSend || !content.trim() || isSending) return;

    setIsSending(true);
    setErrorMessage(null);
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = generateSmsIdempotencyKey(`composer_${lead.lead_id}`);
    }

    try {
      const result = await sendOutboundSMS({
        lead,
        content: content.trim(),
        smsType,
        personalizationLevel,
        recipientPhone: phoneVal.e164 || phoneVal.display,
        idempotencyKey: idempotencyKeyRef.current,
        allowResend: true,
      });

      idempotencyKeyRef.current = null;
      setShowConfirm(false);
      await loadSmsHistory();
      if (onSMSSent) {
        onSMSSent(result.message);
      }
      onClose();
    } catch (err: any) {
      console.error('Send SMS error', err);
      if (err?.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500 && err.httpStatus !== 429) {
        idempotencyKeyRef.current = null;
      }
      setErrorMessage(err.message || 'Failed to send SMS.');
      setShowConfirm(false);
      await loadSmsHistory();
    } finally {
      setIsSending(false);
    }
  }

  const formatHistoryTimestamp = (iso?: string) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString([], {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm overflow-y-auto">
      <div className="relative w-full max-w-2xl max-h-[92vh] flex flex-col bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl overflow-hidden my-4">
        {/* Header with Lead Context & Direct Compose/History Switcher */}
        <div className="p-5 border-b border-slate-800 bg-slate-950/60 shrink-0">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-sky-500/20 text-sky-300 border border-sky-500/30">
                  SMS Outreach • Sophia AI
                </span>
                {lead.is_hot_target && (
                  <span className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30">
                    <Flame className="w-3 h-3" />
                    Hot Lead ({lead.lead_score})
                  </span>
                )}
              </div>
              <h2 className="text-lg font-bold text-white flex items-center gap-2 truncate">
                <Building2 className="w-5 h-5 text-sky-400 shrink-0" />
                <span className="truncate">{lead.business_name}</span>
              </h2>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-xs text-slate-400">
                {lead.contact_name && (
                  <span>
                    Contact: <strong className="text-slate-200">{lead.contact_name}</strong>
                  </span>
                )}
                <span>
                  Location: <strong className="text-slate-200">{lead.city || 'Oregon'}, OR</strong>
                </span>
                {lead.niche && (
                  <span>
                    Trade: <strong className="text-slate-200">{lead.niche}</strong>
                  </span>
                )}
                {lead.recommended_service && (
                  <span>
                    Service: <strong className="text-sky-300">{lead.recommended_service}</strong>
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                id="sms-modal-history-header-btn"
                type="button"
                onClick={() => setActiveView(activeView === 'history' ? 'compose' : 'history')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition-colors ${
                  activeView === 'history'
                    ? 'bg-sky-600/25 text-sky-200 border-sky-500/40'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
                }`}
                title="View complete SMS conversation history for this lead"
               aria-label="View complete SMS conversation history for this lead">
                <History className="w-3.5 h-3.5 text-sky-400" />
                <span>{activeView === 'history' ? 'Compose SMS' : 'SMS History'}</span>
                <span className="px-1.5 py-0.2 rounded bg-slate-950/70 text-[10px] font-mono font-bold text-sky-300">
                  {historyCounts.total}
                </span>
              </button>

              <button
                id="close-sms-modal-btn"
                onClick={onClose}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
               aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>
        </div>

        {activeView === 'history' ? (
          <>
            {/* Embedded Complete SMS History Toolbar */}
            <div className="px-5 py-3 border-b border-slate-800 bg-slate-900/95 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                {(
                  [
                    { id: 'ALL', label: `All (${historyCounts.total})` },
                    { id: 'OUTGOING', label: `Outgoing (${historyCounts.outgoing})` },
                    { id: 'INCOMING', label: `Incoming (${historyCounts.incoming})` },
                    { id: 'FAILED', label: `Failed (${historyCounts.failed})` },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setHistoryFilter(item.id)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors ${
                      historyFilter === item.id
                        ? 'bg-sky-500/20 text-sky-300 border-sky-500/40'
                        : 'bg-slate-800/70 text-slate-400 border-slate-700/60 hover:text-slate-200'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    placeholder="Search SMS history..."
                    className="pl-7 pr-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-sky-500/50 w-40 sm:w-48"
                   aria-label="Search SMS history"/>
                </div>
                <button
                  type="button"
                  onClick={() => setNewestFirst((v) => !v)}
                  className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-medium flex items-center gap-1 border border-slate-700/60"
                  title="Toggle chronological sort order"
                 aria-label="Toggle chronological sort order">
                  <ArrowUpDown className="w-3 h-3" />
                  <span>{newestFirst ? 'Newest' : 'Oldest'}</span>
                </button>
                <button
                  type="button"
                  onClick={loadSmsHistory}
                  disabled={isHistoryLoading}
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/60 disabled:opacity-50"
                  title="Refresh SMS history from database"
                 aria-label="Refresh SMS history from database">
                  <RefreshCw className={`w-3.5 h-3.5 ${isHistoryLoading ? 'animate-spin text-sky-400' : ''}`} />
                </button>
              </div>
            </div>

            {/* Embedded Chronological SMS History List */}
            <div className="flex-1 overflow-y-auto p-5 space-y-3 bg-slate-950/30 min-h-[260px]">
              {isHistoryLoading && historyMessages.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center">
                  <RefreshCw className="w-5 h-5 text-sky-400 animate-spin mb-2" />
                  <p className="text-xs text-slate-400">Loading SMS history from Neon database...</p>
                </div>
              ) : filteredHistoryMessages.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center border border-dashed border-slate-800 rounded-xl bg-slate-900/40">
                  <History className="w-7 h-7 text-slate-600 mb-2" />
                  <p className="text-sm font-semibold text-slate-300">
                    {historyMessages.length === 0
                      ? 'No SMS history found for this lead'
                      : 'No SMS messages match the selected filter'}
                  </p>
                  <p className="text-xs text-slate-500 mt-1 max-w-md">
                    {historyMessages.length === 0
                      ? 'All outgoing SMS campaigns, manual replies, incoming customer responses, and failed send attempts will appear here chronologically.'
                      : 'Try clearing the search box or switching back to the All filter.'}
                  </p>
                </div>
              ) : (
                filteredHistoryMessages.map((msg) => {
                  const isInbound = msg.direction === 'INBOUND';
                  const isFailed = isSmsFailureStatus(msg.status);
                  const isTimeout = String(msg.status || '').toUpperCase() === 'TIMEOUT';
                  const isOptOut = msg.status === 'OPTED_OUT' || msg.opt_out_status;
                  const eventTimestamp = msg.sent_at || msg.received_at || msg.created_at;

                  return (
                    <div
                      key={msg.sms_id || `${msg.db_id}-${msg.created_at}`}
                      className={`p-3.5 rounded-xl border transition-colors ${
                        isFailed
                          ? 'bg-rose-950/25 border-rose-500/30'
                          : isOptOut
                          ? 'bg-rose-950/20 border-rose-500/35'
                          : isInbound
                          ? 'bg-slate-800/80 border-slate-700/70'
                          : 'bg-sky-950/20 border-sky-500/25'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider border ${
                              isInbound
                                ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30'
                                : 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                            }`}
                          >
                            {isInbound ? (
                              <ArrowDownLeft className="w-3 h-3" />
                            ) : (
                              <ArrowUpRight className="w-3 h-3" />
                            )}
                            {isInbound ? 'Incoming' : 'Outgoing'}
                          </span>

                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider border ${
                              isFailed
                                ? 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                                : isOptOut
                                ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                                : msg.status === 'DELIVERED'
                                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                : msg.status === 'RECEIVED'
                                ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                                : 'bg-slate-700/60 text-slate-300 border-slate-600'
                            }`}
                          >
                            {isFailed ? (
                              <AlertCircle className="w-3 h-3" />
                            ) : isOptOut ? (
                              <ShieldAlert className="w-3 h-3" />
                            ) : msg.status === 'DELIVERED' ? (
                              <CheckCheck className="w-3 h-3" />
                            ) : (
                              <Check className="w-3 h-3" />
                            )}
                            {isTimeout ? 'TIMEOUT' : msg.status}
                            {msg.error_code ? ` (${msg.error_code})` : ''}
                          </span>

                          {msg.sms_type && (
                            <span className="text-[10px] px-2 py-0.5 rounded bg-slate-900/70 text-slate-400 border border-slate-800">
                              {msg.sms_type}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5 text-[11px] font-mono text-slate-400">
                          <Clock className="w-3 h-3 text-slate-500" />
                          <span>{formatHistoryTimestamp(eventTimestamp)}</span>
                        </div>
                      </div>

                      {msg.media_urls && msg.media_urls.length > 0 && (
                        <SMSMediaAttachments
                          media={msg.media_urls}
                          smsDbId={msg.db_id}
                          variant="bubble"
                          isOutbound={!isInbound}
                        />
                      )}

                      {msg.content && msg.content.trim() ? (
                        <p className="text-xs text-slate-100 leading-relaxed whitespace-pre-wrap">
                          {msg.content}
                        </p>
                      ) : (!msg.media_urls || msg.media_urls.length === 0) ? (
                        <p className="text-xs text-slate-500 italic">(Empty message)</p>
                      ) : null}

                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
                        <span>
                          {isInbound ? 'From:' : 'To:'}{' '}
                          <span className="font-mono text-slate-400">
                            {msg.phone_number || msg.phone_e164 || lead.phone || '—'}
                          </span>
                        </span>
                        <span>
                          {msg.media_urls && msg.media_urls.length > 0
                            ? `MMS • ${msg.media_urls.length} ${msg.media_urls.length === 1 ? 'file' : 'files'}`
                            : `${msg.segments_count || 1} ${(msg.segments_count || 1) === 1 ? 'segment' : 'segments'}`}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* History Footer */}
            <div className="p-4 border-t border-slate-800 bg-slate-950/70 flex items-center justify-between gap-3 shrink-0">
              <span className="text-[11px] text-slate-400">
                Showing {filteredHistoryMessages.length} of {historyCounts.total} SMS records
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveView('compose')}
                  className="px-3.5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold flex items-center gap-1.5 transition-colors"
                >
                  <MessageSquare className="w-3.5 h-3.5" />
                  <span>Compose SMS</span>
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-200 transition-colors"
                >
                  Close
                </button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="p-5 space-y-4 overflow-y-auto flex-1">
              {/* Eligibility & Phone Status Banner */}
              <div
                className={`p-3.5 rounded-xl border flex items-start gap-3 ${
                  eligibility.status === 'ALLOWED'
                    ? 'bg-emerald-950/20 border-emerald-500/30 text-emerald-300'
                    : eligibility.status === 'OPTED_OUT'
                    ? 'bg-rose-950/30 border-rose-500/40 text-rose-300'
                    : 'bg-amber-950/20 border-amber-500/30 text-amber-300'
                }`}
              >
                {eligibility.status === 'ALLOWED' ? (
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                ) : eligibility.status === 'OPTED_OUT' ? (
                  <ShieldAlert className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                )}

                <div className="flex-1 text-xs">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <div className="flex items-center gap-2">
                      <Phone className="w-3.5 h-3.5" />
                      <span className="font-semibold text-slate-100">
                        {phoneVal.valid ? phoneVal.display : 'No Verified Phone'}
                      </span>
                      {phoneVal.e164 && (
                        <span className="font-mono text-[11px] text-slate-400">
                          [{phoneVal.e164}]
                        </span>
                      )}
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider ${
                        eligibility.status === 'ALLOWED'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : eligibility.canSend
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-rose-500/20 text-rose-300'
                      }`}
                    >
                      {eligibility.status}
                    </span>
                  </div>
                  <p className="text-slate-300 leading-relaxed">{eligibility.reason}</p>
                </div>
              </div>

              {errorMessage && (
                <div className="p-3 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-300 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{errorMessage}</span>
                </div>
              )}

              {/* Confirm-First Mode Toggle */}
              <div className="flex items-center justify-between p-3 rounded-xl border border-slate-700 bg-slate-950/60">
                <div>
                  <p className="text-xs font-semibold text-slate-200">Confirm-First Mode</p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Sends "Hi, is this [Business]?" first — pitches only after they reply.
                  </p>
                </div>
                <button
                  onClick={() => confirmFirstMode ? deactivateConfirmFirst() : activateConfirmFirst()}
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                    confirmFirstMode ? 'bg-sky-600' : 'bg-slate-700'
                  }`}
                >
                  <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    confirmFirstMode ? 'translate-x-6' : 'translate-x-1'
                  }`} />
                </button>
              </div>

              {/* Step Progress Indicator — Confirm-First only */}
              {confirmFirstMode && (
                <div className="p-3 rounded-xl border border-sky-500/30 bg-sky-950/20">
                  <p className="text-[11px] font-bold text-sky-300 uppercase tracking-wider mb-2">
                    {CONFIRM_STEP_LABEL[confirmStep]}
                  </p>
                  <div className="flex items-center gap-1.5">
                    {(['step1','step2','step3','step3b'] as ConfirmStep[]).map((s, i) => (
                      <div key={s} className={`h-1.5 flex-1 rounded-full transition-colors ${
                        s === confirmStep ? 'bg-sky-500'
                        : i < (['step1','step2','step3','step3b'] as ConfirmStep[]).indexOf(confirmStep)
                        ? 'bg-sky-800' : 'bg-slate-700'
                      }`} />
                    ))}
                  </div>
                  <div className="flex justify-between mt-1 text-[10px] text-slate-500">
                    <span>Confirm</span><span>Hook</span><span>Pitch</span><span>Objection</span>
                  </div>
                </div>
              )}

              {/* Controls: SMS Type & Personalization */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Outreach Objective / Type
                  </label>
                  <select
                    id="sms-type-select"
                    value={smsType}
                    onChange={(e) => setSmsType(e.target.value as SMSType)}
                    disabled={!eligibility.canSend || isGenerating || confirmFirstMode}
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-sky-500 transition-colors"
                   aria-label="Sms type">
                    <option value="Loom Video Offer">🎬 Loom Video Offer (Recommended — 1st Contact)</option>
                    <option value="Initial Outreach">Initial Outreach (First Contact)</option>
                    <option value="Follow-Up">Follow-Up (Previous Note)</option>
                    <option value="Audit Follow-Up">Audit Follow-Up (Visibility Breakdown)</option>
                    <option value="Information Follow-Up">Information Follow-Up</option>
                    <option value="Proposal Follow-Up">Proposal Follow-Up</option>
                    <option value="Re-Engagement">Re-Engagement (Cold Pipeline)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Personalization Level
                  </label>
                  <select
                    id="sms-personalization-select"
                    value={personalizationLevel}
                    onChange={(e) => setPersonalizationLevel(e.target.value as PersonalizationLevel)}
                    disabled={!eligibility.canSend || isGenerating}
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-sky-500 transition-colors"
                   aria-label="Personalization level">
                    <option value="High">High (Reputation, Gaps & Opportunity)</option>
                    <option value="Medium">Medium (Business & City Context)</option>
                    <option value="Low">Low (Direct Greeting)</option>
                  </select>
                </div>
              </div>

              {/* Textarea & Live Segment Counter */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                    <span>Message Content</span>
                    <span className="text-[11px] font-normal text-slate-400">
                      (Sophia Grounded Draft)
                    </span>
                  </label>

                  <div className="flex items-center gap-2 text-[11px]">
                    <span
                      className={`font-mono font-medium ${
                        characterCount > 320
                          ? 'text-rose-400'
                          : characterCount > 160
                          ? 'text-amber-400'
                          : 'text-emerald-400'
                      }`}
                    >
                      {characterCount} chars
                    </span>
                    <span className="text-slate-500">•</span>
                    <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono font-semibold">
                      {segmentsCount} {segmentsCount === 1 ? 'Segment' : 'Segments'}
                    </span>
                  </div>
                </div>

                <textarea
                  id="sms-content-textarea"
                  rows={4}
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  disabled={!eligibility.canSend || isGenerating}
                  placeholder={
                    eligibility.canSend
                      ? 'Generating grounded SMS from Sophia...'
                      : 'Outreach disabled due to contact eligibility status.'
                  }
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl p-3 text-sm text-white focus:outline-none focus:border-sky-500 transition-colors resize-none leading-relaxed"
                 aria-label="Content"/>

                {characterCount > 320 && (
                  <p className="mt-1 text-[11px] text-rose-400 flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3" />
                    Message exceeds 320 characters. For high mobile deliverability, consider shortening.
                  </p>
                )}
              </div>

              {/* Safety Notice */}
              <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-400 flex items-start gap-2">
                <Info className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
                <span>
                  <strong>Compliance & Safety:</strong> Sophia sends 1-on-1 human-reviewed messages. Opt-out requests (e.g. STOP) are automatically honored and logged into the compliance registry.
                </span>
              </div>
            </div>

            {/* Footer Actions */}
            <div className="p-5 border-t border-slate-800 bg-slate-950/60 flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  id="sms-generate-btn"
                  onClick={() => handleGenerate()}
                  disabled={!eligibility.canSend || isGenerating}
                  className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-50"
                >
                  {isGenerating ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-sky-400" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 text-sky-400" />
                  )}
                  <span>{content ? 'Regenerate' : 'Generate with Sophia'}</span>
                </button>

                {content && (
                  <button
                    id="sms-copy-btn"
                    onClick={handleCopy}
                    className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition-colors"
                  >
                    {copied ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5 text-slate-400" />
                    )}
                    <span>{copied ? 'Copied' : 'Copy'}</span>
                  </button>
                )}

                <button
                  id="sms-modal-history-footer-btn"
                  type="button"
                  onClick={() => setActiveView('history')}
                  className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-sky-300 text-xs font-semibold flex items-center gap-1.5 border border-slate-700 transition-colors"
                >
                  <History className="w-3.5 h-3.5" />
                  <span>View SMS History ({historyCounts.total})</span>
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button
                  id="sms-cancel-btn"
                  onClick={onClose}
                  className="px-4 py-2 rounded-lg text-xs font-semibold text-slate-300 hover:text-white hover:bg-slate-800 transition-colors"
                >
                  Cancel
                </button>

                {confirmFirstMode && confirmStep !== 'step1' && confirmStep !== 'step3b' && (
                  <button
                    onClick={jumpToObjection}
                    className="px-3 py-2 rounded-lg bg-amber-600/20 hover:bg-amber-600/30 border border-amber-500/30 text-amber-300 text-xs font-semibold transition-colors"
                  >
                    Objection → 3B
                  </button>
                )}
                {confirmFirstMode && confirmStep !== 'step3b' && (
                  <button
                    onClick={advanceStep}
                    disabled={!content.trim()}
                    className="px-3 py-2 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-emerald-300 text-xs font-semibold transition-colors disabled:opacity-40"
                  >
                    They Replied ✓ → Next
                  </button>
                )}

                <button
                  id="sms-send-trigger-btn"
                  onClick={() => setShowConfirm(true)}
                  disabled={!eligibility.canSend || !content.trim() || isGenerating || isSending}
                  className="px-4 py-2 rounded-lg bg-gradient-to-r from-sky-600 to-blue-600 hover:from-sky-500 hover:to-blue-500 text-white text-xs font-bold shadow-lg shadow-sky-600/20 flex items-center gap-2 transition-all disabled:opacity-50 disabled:pointer-events-none"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Send SMS</span>
                </button>
              </div>
            </div>
          </>
        )}

        {/* Confirmation Modal Overlay */}
        {showConfirm && (
          <div className="absolute inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-6">
            <div className="w-full max-w-md bg-slate-900 border border-slate-700 rounded-xl p-5 shadow-2xl space-y-4">
              <div className="flex items-center gap-2 text-sky-400 font-bold text-sm">
                <Send className="w-4 h-4" />
                Confirm SMS Delivery
              </div>

              <div className="p-3 bg-slate-950 rounded-lg border border-slate-800 text-xs space-y-1.5">
                <div className="flex justify-between text-slate-400">
                  <span>Recipient:</span>
                  <span className="font-semibold text-slate-200">{lead.business_name}</span>
                </div>
                <div className="flex justify-between text-slate-400">
                  <span>Phone Number:</span>
                  <span className="font-mono text-emerald-400">{phoneVal.display}</span>
                </div>
                <div className="flex justify-between text-slate-400">
                  <span>Segments:</span>
                  <span className="text-slate-200">{segmentsCount} ({characterCount} chars)</span>
                </div>
              </div>

              <div>
                <span className="text-[11px] font-semibold text-slate-400 block mb-1">
                  Preview:
                </span>
                <div className="p-3 bg-slate-950/80 rounded-lg border border-slate-800 text-xs text-slate-200 leading-relaxed italic">
                  "{content}"
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  id="sms-confirm-cancel-btn"
                  onClick={() => setShowConfirm(false)}
                  disabled={isSending}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-300 hover:text-white hover:bg-slate-800"
                >
                  Back to Edit
                </button>
                <button
                  id="sms-confirm-send-btn"
                  onClick={handleConfirmSend}
                  disabled={isSending}
                  className="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50"
                >
                  {isSending ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  <span>{isSending ? 'Delivering...' : 'Send Now'}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
