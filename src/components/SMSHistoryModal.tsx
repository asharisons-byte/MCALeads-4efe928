import React, { useState, useEffect, useMemo } from 'react';
import { Lead, SMSMessage } from '../types';
import { getLeadSMSHistory, validateAndNormalizePhone, isSmsFailureStatus } from '../services/messagingService';
import { SMSMediaAttachments } from './SMSMediaAttachments';
import {
  X,
  History,
  ArrowUpRight,
  ArrowDownLeft,
  Check,
  CheckCheck,
  AlertCircle,
  ShieldAlert,
  Clock,
  RefreshCw,
  Search,
  Phone,
  ArrowUpDown,
} from 'lucide-react';

interface SMSHistoryModalProps {
  lead: Lead;
  isOpen: boolean;
  onClose: () => void;
}

type HistoryFilter = 'ALL' | 'OUTGOING' | 'INCOMING' | 'FAILED';

export const SMSHistoryModal: React.FC<SMSHistoryModalProps> = ({
  lead,
  isOpen,
  onClose,
}) => {
  const [messages, setMessages] = useState<SMSMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [filter, setFilter] = useState<HistoryFilter>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [newestFirst, setNewestFirst] = useState(false);

  const phoneVal = validateAndNormalizePhone(lead.phone_e164 || lead.phone);

  async function loadHistory() {
    setIsLoading(true);
    try {
      const history = await getLeadSMSHistory(lead, true);
      setMessages(history);
    } finally {
      setIsLoading(false);
    }
  }

  useEffect(() => {
    if (!isOpen) return;
    loadHistory();
  }, [isOpen, lead.lead_id]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const counts = useMemo(() => {
    let outgoing = 0;
    let incoming = 0;
    let failed = 0;
    for (const m of messages) {
      if (isSmsFailureStatus(m.status)) {
        failed += 1;
      } else if (m.direction === 'INBOUND') {
        incoming += 1;
      } else {
        outgoing += 1;
      }
    }
    return {
      total: messages.length,
      outgoing,
      incoming,
      failed,
    };
  }, [messages]);

  const filteredMessages = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const list = messages.filter((m) => {
      const isFailure = isSmsFailureStatus(m.status);
      if (filter === 'OUTGOING' && (m.direction !== 'OUTBOUND' || isFailure)) return false;
      if (filter === 'INCOMING' && m.direction !== 'INBOUND') return false;
      if (filter === 'FAILED' && !isFailure) return false;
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
  }, [messages, filter, searchTerm, newestFirst]);

  if (!isOpen) return null;

  const formatTimestamp = (iso?: string) => {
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
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 animate-fadeIn"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="sms-history-modal-title"
    >
      <div
        className="w-full max-w-3xl max-h-[88vh] bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 bg-slate-950/80 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center shrink-0">
              <History className="w-4 h-4 text-sky-400" />
            </div>
            <div className="min-w-0">
              <h2
                id="sms-history-modal-title"
                className="text-sm font-bold text-white truncate"
              >
                SMS History — {lead.business_name}
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400 mt-0.5">
                <span className="inline-flex items-center gap-1">
                  <Phone className="w-3 h-3 text-slate-500" />
                  {phoneVal.valid ? phoneVal.display : lead.phone || 'No phone on file'}
                </span>
                <span>•</span>
                <span className="font-mono text-slate-500">{lead.lead_id}</span>
                <span>•</span>
                <span className="text-slate-300 font-medium">
                  Stage: {lead.pipeline_stage}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={loadHistory}
              disabled={isLoading}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium flex items-center gap-1.5 border border-slate-700/70 transition-colors disabled:opacity-50"
              title="Refresh SMS history from database"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin text-sky-400' : ''}`} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close SMS History"
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Filter & Search Bar */}
        <div className="px-5 py-3 border-b border-slate-800 bg-slate-900/95 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="flex items-center gap-1.5 overflow-x-auto">
            {(
              [
                { key: 'ALL', label: `All (${counts.total})` },
                { key: 'OUTGOING', label: `Outgoing (${counts.outgoing})` },
                { key: 'INCOMING', label: `Incoming (${counts.incoming})` },
                { key: 'FAILED', label: `Failed (${counts.failed})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setFilter(tab.key)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold whitespace-nowrap transition-colors ${
                  filter === tab.key
                    ? tab.key === 'FAILED'
                      ? 'bg-rose-600 text-white'
                      : 'bg-sky-600 text-white'
                    : 'bg-slate-800/80 text-slate-400 hover:text-white hover:bg-slate-800'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <div className="relative flex-1 sm:w-48">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search history..."
                className="w-full bg-slate-950 border border-slate-700/80 rounded-lg pl-8 pr-2.5 py-1 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500"
               aria-label="Search history"/>
            </div>

            <button
              type="button"
              onClick={() => setNewestFirst((v) => !v)}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-medium flex items-center gap-1 border border-slate-700/60 whitespace-nowrap"
              title="Toggle chronological sort order"
             aria-label="Toggle chronological sort order">
              <ArrowUpDown className="w-3 h-3 text-sky-400" />
              <span>{newestFirst ? 'Newest First' : 'Oldest First'}</span>
            </button>
          </div>
        </div>

        {/* Chronological Timeline List */}
        <div className="flex-1 overflow-y-auto p-5 space-y-3 bg-slate-950/40">
          {isLoading && messages.length === 0 ? (
            <div className="py-16 flex flex-col items-center justify-center text-slate-400 gap-2">
              <RefreshCw className="w-6 h-6 animate-spin text-sky-400" />
              <p className="text-xs">Loading complete SMS history...</p>
            </div>
          ) : filteredMessages.length === 0 ? (
            <div className="py-14 text-center text-slate-500">
              <History className="w-8 h-8 text-slate-600 mx-auto mb-2" />
              <p className="text-sm font-semibold text-slate-300">
                {messages.length === 0 ? 'No SMS history recorded for this lead' : 'No messages match this filter'}
              </p>
              <p className="text-xs text-slate-400 mt-1">
                {messages.length === 0
                  ? 'Outbound, inbound, and failed SMS records linked by lead ID or phone will appear here.'
                  : 'Try switching filters or clearing the search term.'}
              </p>
            </div>
          ) : (
            filteredMessages.map((msg, index) => {
              const isInbound = msg.direction === 'INBOUND';
              const isFailed = isSmsFailureStatus(msg.status);
              const isTimeout = String(msg.status || '').toUpperCase() === 'TIMEOUT';
              const isOptOut = msg.status === 'OPTED_OUT' || msg.opt_out_status;
              const isDelivered = String(msg.status || '').toUpperCase() === 'DELIVERED';
              const primaryTs = isInbound
                ? msg.received_at || msg.created_at
                : msg.sent_at || msg.created_at;

              return (
                <div
                  key={msg.sms_id || `${msg.db_id || index}-${msg.created_at}`}
                  className={`rounded-xl border p-3.5 transition-colors ${
                    isFailed
                      ? 'bg-rose-950/25 border-rose-500/40'
                      : isOptOut
                      ? 'bg-rose-950/35 border-rose-500/50'
                      : isInbound
                      ? 'bg-slate-900/90 border-emerald-500/30'
                      : 'bg-slate-900/90 border-sky-500/30'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {/* Direction Badge */}
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${
                          isFailed
                            ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                            : isInbound
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                            : 'bg-sky-500/20 text-sky-300 border border-sky-500/30'
                        }`}
                      >
                        {isFailed ? (
                          <>
                            <AlertCircle className="w-3 h-3" />
                            {isTimeout ? 'Outgoing SMS • Timeout' : 'Outgoing SMS • Failed'}
                            {msg.error_code ? ` (${msg.error_code})` : ''}
                          </>
                        ) : isInbound ? (
                          <>
                            <ArrowDownLeft className="w-3 h-3" />
                            Incoming SMS
                          </>
                        ) : (
                          <>
                            <ArrowUpRight className="w-3 h-3" />
                            Outgoing SMS
                          </>
                        )}
                      </span>

                      {/* Delivery Status Badge */}
                      {!isFailed && (
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold ${
                            isOptOut
                              ? 'bg-rose-500/20 text-rose-300'
                              : isDelivered
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : isInbound
                              ? 'bg-indigo-500/20 text-indigo-300'
                              : 'bg-sky-500/15 text-sky-300'
                          }`}
                        >
                          {isOptOut ? (
                            <>
                              <ShieldAlert className="w-3 h-3" />
                              Opted Out
                            </>
                          ) : isDelivered ? (
                            <>
                              <CheckCheck className="w-3 h-3" />
                              Delivered
                            </>
                          ) : isInbound ? (
                            <>
                              <Check className="w-3 h-3" />
                              Received
                            </>
                          ) : (
                            <>
                              <Check className="w-3 h-3" />
                              {msg.status || 'Sent'}
                            </>
                          )}
                        </span>
                      )}

                      {msg.sms_type && (
                        <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] font-medium">
                          {msg.sms_type}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 text-[11px] text-slate-400 font-mono">
                      <Clock className="w-3 h-3 text-slate-500" />
                      <span>{formatTimestamp(primaryTs)}</span>
                    </div>
                  </div>

                  {msg.media_urls && msg.media_urls.length > 0 && (
                    <div className="bg-slate-950/60 rounded-lg p-2.5 border border-slate-800/80 mb-2">
                      <SMSMediaAttachments
                        media={msg.media_urls}
                        smsDbId={msg.db_id}
                        variant="bubble"
                        isOutbound={!isInbound}
                      />
                    </div>
                  )}

                  {msg.content && msg.content.trim() ? (
                    <p className="text-xs text-slate-100 whitespace-pre-wrap leading-relaxed bg-slate-950/60 rounded-lg p-2.5 border border-slate-800/80">
                      {msg.content}
                    </p>
                  ) : (!msg.media_urls || msg.media_urls.length === 0) ? (
                    <p className="text-xs text-slate-500 italic bg-slate-950/60 rounded-lg p-2.5 border border-slate-800/80">
                      (Empty message)
                    </p>
                  ) : null}

                  {isFailed && msg.metadata?.error && (
                    <div className="mt-2 text-[11px] text-rose-300 flex items-center gap-1.5">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>Error: {String(msg.metadata.error)}</span>
                    </div>
                  )}

                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>{msg.phone_number || msg.phone_e164}</span>
                      {msg.media_urls && msg.media_urls.length > 0 ? (
                        <>
                          <span>•</span>
                          <span>MMS • {msg.media_urls.length} {msg.media_urls.length === 1 ? 'file' : 'files'}</span>
                        </>
                      ) : typeof msg.segments_count === 'number' && msg.segments_count > 0 ? (
                        <>
                          <span>•</span>
                          <span>
                            {msg.segments_count} {msg.segments_count === 1 ? 'segment' : 'segments'}
                          </span>
                        </>
                      ) : null}
                      {msg.delivered_at && msg.delivered_at !== primaryTs && (
                        <>
                          <span>•</span>
                          <span className="text-emerald-400">
                            Delivered: {formatTimestamp(msg.delivered_at)}
                          </span>
                        </>
                      )}
                    </div>
                    {msg.provider_message_id && (
                      <span className="font-mono text-slate-500 truncate max-w-[220px]">
                        ID: {msg.provider_message_id}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-800 bg-slate-950/80 flex items-center justify-between text-[11px] text-slate-400">
          <span>
            Showing {filteredMessages.length} of {counts.total} SMS records for {lead.business_name}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs transition-colors"
          >
            Back to Conversation
          </button>
        </div>
      </div>
    </div>
  );
};
