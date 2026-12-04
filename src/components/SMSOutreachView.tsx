import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Lead, SMSMessage, SMSType, LeadSMSUnreadInfo } from '../types';
import {
  getSMSMessages,
  getOptOutRegistry,
  messageMatchesLead,
} from '../services/messagingService';
import { SMSComposerModal } from './SMSComposerModal';
import { SMSConversationView } from './SMSConversationView';
import {
  MessageSquare,
  Search,
  Filter,
  Phone,
  Building2,
  Sparkles,
  Send,
  ShieldAlert,
  CheckCircle2,
  Clock,
  ArrowUpRight,
  ArrowDownLeft,
  Users,
  Flame,
  X,
  Plus,
} from 'lucide-react';

interface SMSOutreachViewProps {
  leads: Lead[];
  unreadSmsByLead?: Record<string, LeadSMSUnreadInfo>;
  onSelectLead: (lead: Lead) => void;
  onRefreshLeads?: () => void;
}

function getMessageTimestampMs(msg: SMSMessage): number {
  const raw = msg.received_at || msg.sent_at || msg.created_at;
  const ts = raw ? new Date(raw).getTime() : 0;
  return Number.isFinite(ts) ? ts : 0;
}

export const SMSOutreachView: React.FC<SMSOutreachViewProps> = ({
  leads,
  unreadSmsByLead = {},
  onSelectLead,
  onRefreshLeads,
}) => {
  const [messages, setMessages] = useState<SMSMessage[]>([]);

  useEffect(() => {
    let cancelled = false;
    async function fetchMessages() {
      const msgs = await getSMSMessages(undefined, true);
      if (!cancelled) {
        setMessages(msgs);
      }
    }
    fetchMessages();
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        fetchMessages();
      }
    }, 10000); // pick up inbound replies from the webhook
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchMessages();
      }
    };
    const onExternalUpdate = () => {
      fetchMessages();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onExternalUpdate);
    window.addEventListener('sms-messages-updated', onExternalUpdate);
    window.addEventListener('sms-unread-changed', onExternalUpdate);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onExternalUpdate);
      window.removeEventListener('sms-messages-updated', onExternalUpdate);
      window.removeEventListener('sms-unread-changed', onExternalUpdate);
    };
  }, []);
  const [optOuts, setOptOuts] = useState(() => getOptOutRegistry());
  const [searchQuery, setSearchQuery] = useState('');
  const [filterTab, setFilterTab] = useState<'ALL' | 'OUTBOUND' | 'INBOUND' | 'OPTED_OUT'>('ALL');
  const [activeThreadLead, setActiveThreadLead] = useState<Lead | null>(null);
  const [composerLead, setComposerLead] = useState<Lead | null>(null);
  const [composerPrefill, setComposerPrefill] = useState<string | undefined>(undefined);
  const [composerStepType, setComposerStepType] = useState<SMSType | undefined>(undefined);

  // Refresh data
  async function refreshData() {
    setMessages(await getSMSMessages(undefined, true));
    setOptOuts(getOptOutRegistry());
    if (onRefreshLeads) onRefreshLeads();
  }

  const isMessageUnread = useCallback(
    (msg: SMSMessage): boolean => {
      if (msg.direction !== 'INBOUND') return false;
      if (msg.is_read === false) return true;
      if (msg.is_read === true) return false;
      const leadUnread =
        unreadSmsByLead?.[msg.lead_id] ||
        (msg.metadata?.leadDbId !== undefined ? unreadSmsByLead?.[String(msg.metadata.leadDbId)] : undefined);
      return Boolean(leadUnread && leadUnread.unreadCount > 0);
    },
    [unreadSmsByLead]
  );

  // Summary Metrics
  const metrics = useMemo(() => {
    const total = messages.length;
    const outbound = messages.filter((m) => m.direction === 'OUTBOUND').length;
    const inbound = messages.filter((m) => m.direction === 'INBOUND').length;
    const unreadInbound = messages.filter((m) => isMessageUnread(m)).length;
    const uniqueLeads = new Set(messages.map((m) => m.lead_id)).size;
    const optOutCount = optOuts.length;
    const optOutRate = outbound > 0 ? ((optOutCount / outbound) * 100).toFixed(1) : '0.0';

    return {
      total,
      outbound,
      inbound,
      unreadInbound,
      uniqueLeads,
      optOutCount,
      optOutRate,
    };
  }, [messages, optOuts, isMessageUnread]);

  // Filtered & WhatsApp-style sorted Messages:
  // 1) All unread received (inbound) SMS pinned at the very top (newest first)
  // 2) All other messages sorted newest first by received_at / sent_at / created_at
  const filteredMessages = useMemo(() => {
    const filtered = messages.filter((m) => {
      // Tab filter
      if (filterTab === 'OUTBOUND' && m.direction !== 'OUTBOUND') return false;
      if (filterTab === 'INBOUND' && m.direction !== 'INBOUND') return false;
      if (filterTab === 'OPTED_OUT' && !m.opt_out_status && m.status !== 'OPTED_OUT') return false;

      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchBiz = m.business_name?.toLowerCase().includes(q);
        const matchPhone = m.phone_number?.toLowerCase().includes(q) || m.phone_e164?.includes(q);
        const matchText = m.content.toLowerCase().includes(q);
        const matchIntent = m.reply_analysis?.intent.toLowerCase().includes(q);
        return matchBiz || matchPhone || matchText || matchIntent;
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      if (filterTab === 'INBOUND' || filterTab === 'ALL') {
        const aUnread = isMessageUnread(a) ? 1 : 0;
        const bUnread = isMessageUnread(b) ? 1 : 0;
        if (aUnread !== bUnread) return bUnread - aUnread;
      }
      const tsDiff = getMessageTimestampMs(b) - getMessageTimestampMs(a);
      if (tsDiff !== 0) return tsDiff;
      return Number(b.db_id || 0) - Number(a.db_id || 0);
    });
  }, [messages, filterTab, searchQuery, isMessageUnread]);

  function handleOpenComposer(lead: Lead, prefill?: string, stepType?: SMSType) {
    setComposerLead(lead);
    setComposerPrefill(prefill);
    setComposerStepType(stepType);
  }

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6 animate-fadeIn">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5 mb-1">
            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-sky-500/20 text-sky-300 border border-sky-500/30 flex items-center gap-1.5">
              <MessageSquare className="w-3.5 h-3.5" />
              MCA Outreach Suite
            </span>
          </div>
          <h1 className="text-2xl font-bold text-white tracking-tight">
            AI SMS Outreach & Compliance
          </h1>
          <p className="text-xs text-slate-400 mt-1">
            Personalized 1-on-1 SMS campaigns powered by Sophia with built-in opt-out & E.164 compliance.
          </p>
        </div>

        <div className="flex items-center gap-3">
          {leads.length > 0 && (
            <button
              id="new-sms-btn"
              onClick={() => handleOpenComposer(leads[0])}
              className="px-4 py-2 rounded-xl bg-gradient-to-r from-sky-600 to-blue-600 hover:from-sky-500 hover:to-blue-500 text-white text-xs font-bold shadow-lg shadow-sky-600/20 flex items-center gap-2 transition-all"
            >
              <Plus className="w-4 h-4" />
              <span>Compose New SMS</span>
            </button>
          )}
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3.5">
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-slate-400 text-xs mb-1">
            <span>Total Messages</span>
            <MessageSquare className="w-4 h-4 text-sky-400" />
          </div>
          <div className="text-xl font-bold text-white font-mono">{metrics.total}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">Across {metrics.uniqueLeads} contractors</div>
        </div>

        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-slate-400 text-xs mb-1">
            <span>Sent Outbound</span>
            <ArrowUpRight className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="text-xl font-bold text-emerald-400 font-mono">{metrics.outbound}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">Sophia outreach scripts</div>
        </div>

        <button
          type="button"
          onClick={() => setFilterTab('INBOUND')}
          className={`text-left bg-slate-900/80 border rounded-xl p-4 transition-colors cursor-pointer ${
            filterTab === 'INBOUND'
              ? 'border-sky-500 ring-1 ring-sky-500/40 bg-sky-950/30'
              : 'border-slate-800 hover:border-sky-500/50'
          }`}
        >
          <div className="flex items-center justify-between text-slate-400 text-xs mb-1">
            <span className="flex items-center gap-1.5">
              Inbound Replies
              {metrics.unreadInbound > 0 && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-sky-500 text-white">
                  {metrics.unreadInbound} new
                </span>
              )}
            </span>
            <ArrowDownLeft className="w-4 h-4 text-sky-400" />
          </div>
          <div className="text-xl font-bold text-sky-400 font-mono">{metrics.inbound}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {metrics.unreadInbound > 0 ? 'Unread pinned at top' : 'Analyzed by Sophia'}
          </div>
        </button>

        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between text-slate-400 text-xs mb-1">
            <span>Opt-Out Registry</span>
            <ShieldAlert className="w-4 h-4 text-rose-400" />
          </div>
          <div className="text-xl font-bold text-rose-400 font-mono">{metrics.optOutCount}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">Enforced suppression</div>
        </div>

        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4 col-span-2 sm:col-span-1">
          <div className="flex items-center justify-between text-slate-400 text-xs mb-1">
            <span>Opt-Out Rate</span>
            <CheckCircle2 className="w-4 h-4 text-slate-400" />
          </div>
          <div className="text-xl font-bold text-slate-200 font-mono">{metrics.optOutRate}%</div>
          <div className="text-[11px] text-slate-400 mt-0.5">Within safe industry standards</div>
        </div>
      </div>

      {/* Main Content Layout: Table + Live Thread Inspection */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Messages Table & Filters */}
        <div className={`${activeThreadLead ? 'lg:col-span-7' : 'lg:col-span-12'} space-y-4`}>
          {/* Controls Bar */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-3 flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="flex items-center gap-1.5 w-full sm:w-auto overflow-x-auto">
              {(['ALL', 'OUTBOUND', 'INBOUND', 'OPTED_OUT'] as const).map((tab) => (
                <button
                  key={tab}
                  onClick={() => setFilterTab(tab)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors flex items-center gap-1.5 ${
                    filterTab === tab
                      ? 'bg-sky-600 text-white'
                      : 'text-slate-400 hover:text-white hover:bg-slate-800'
                  }`}
                >
                  <span>
                    {tab === 'ALL'
                      ? `All (${metrics.total})`
                      : tab === 'OUTBOUND'
                      ? `Outbound (${metrics.outbound})`
                      : tab === 'INBOUND'
                      ? `Inbound Replies (${metrics.inbound})`
                      : `Opted Out (${metrics.optOutCount})`}
                  </span>
                  {tab === 'INBOUND' && metrics.unreadInbound > 0 && (
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold leading-none ${
                        filterTab === 'INBOUND'
                          ? 'bg-white text-sky-700'
                          : 'bg-sky-500 text-white'
                      }`}
                    >
                      {metrics.unreadInbound}
                    </span>
                  )}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder="Search business, phone, text..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500"
              />
            </div>
          </div>

          {/* Messages Feed Table */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-lg">
            {filteredMessages.length === 0 ? (
              <div className="p-12 text-center text-slate-500">
                <MessageSquare className="w-8 h-8 text-slate-600 mx-auto mb-2" />
                <p className="text-sm font-semibold text-slate-300">No messages match your filter</p>
                <p className="text-xs text-slate-400 mt-1">
                  Adjust your search or send a new SMS to initiate outreach.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-800/80">
                {filteredMessages.map((msg) => {
                  const lead = leads.find((l) => messageMatchesLead(msg, l));
                  const isOutbound = msg.direction === 'OUTBOUND';
                  const isFailed = msg.status === 'FAILED';
                  const unread = isMessageUnread(msg);
                  const displayTime = msg.received_at || msg.sent_at || msg.created_at;

                  return (
                    <div
                      key={msg.sms_id}
                      onClick={() => lead && setActiveThreadLead(lead)}
                      className={`p-4 hover:bg-slate-800/50 transition-colors cursor-pointer flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 ${
                        activeThreadLead && lead && activeThreadLead.lead_id === lead.lead_id
                          ? 'bg-slate-800/70 border-l-2 border-sky-500'
                          : unread
                          ? 'bg-sky-500/10 border-l-2 border-sky-400'
                          : ''
                      }`}
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          {unread && (
                            <span
                              className="w-2 h-2 rounded-full bg-sky-400 shrink-0"
                              title="Unread SMS"
                            />
                          )}
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase flex items-center gap-1 ${
                              isFailed
                                ? 'bg-rose-500/20 text-rose-300'
                                : isOutbound
                                ? 'bg-emerald-500/20 text-emerald-300'
                                : 'bg-sky-500/20 text-sky-300'
                            }`}
                          >
                            {isOutbound ? (
                              <>
                                <ArrowUpRight className="w-3 h-3" />
                                {isFailed ? 'Failed Outbound' : 'Outbound'}
                              </>
                            ) : (
                              <>
                                <ArrowDownLeft className="w-3 h-3" />
                                Inbound
                              </>
                            )}
                          </span>

                          <span className="font-bold text-xs text-white truncate">
                            {msg.business_name || lead?.business_name || 'Contractor'}
                          </span>

                          {unread && (
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase bg-sky-500 text-white">
                              UNREAD
                            </span>
                          )}

                          {msg.reply_analysis?.intent && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-500/20 text-purple-300 border border-purple-500/30">
                              {msg.reply_analysis.intent}
                            </span>
                          )}

                          {msg.opt_out_status && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-500/20 text-rose-300">
                              OPTED OUT
                            </span>
                          )}
                        </div>

                        <p
                          className={`text-xs line-clamp-2 leading-relaxed ${
                            unread ? 'text-white font-medium' : 'text-slate-300'
                          }`}
                        >
                          "{msg.content}"
                        </p>

                        <div className="flex items-center gap-3 mt-1.5 text-[11px] text-slate-400">
                          <span className="font-mono text-slate-400">{msg.phone_number}</span>
                          <span>•</span>
                          <span className={unread ? 'text-sky-300 font-semibold' : ''}>
                            {new Date(displayTime).toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                          </span>
                          {msg.segments_count && (
                            <>
                              <span>•</span>
                              <span>{msg.segments_count} {msg.segments_count === 1 ? 'seg' : 'segs'}</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {lead && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectLead(lead);
                            }}
                            className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[11px] font-medium transition-colors"
                          >
                            Lead CRM
                          </button>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            if (lead) handleOpenComposer(lead);
                          }}
                          className="px-2.5 py-1 rounded bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/30 text-sky-300 text-[11px] font-semibold transition-colors"
                        >
                          Reply
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Live Conversation Inspector Side Panel */}
        {activeThreadLead && (
          <div className="lg:col-span-5 space-y-3 sticky top-6">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-400">
                Conversation Thread
              </span>
              <button
                onClick={() => setActiveThreadLead(null)}
                className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <SMSConversationView
              lead={activeThreadLead}
              messages={messages}
              unreadSmsCount={
                unreadSmsByLead?.[activeThreadLead.lead_id]?.unreadCount ||
                (activeThreadLead.id ? unreadSmsByLead?.[String(activeThreadLead.id)]?.unreadCount : 0) ||
                0
              }
              onOpenComposer={(prefill, stepType) => handleOpenComposer(activeThreadLead, prefill, stepType)}
              onMessageChange={refreshData}
            />
          </div>
        )}
      </div>

      {/* SMS Composer Modal */}
      {composerLead && (
        <SMSComposerModal
          lead={composerLead}
          isOpen={Boolean(composerLead)}
          initialType={composerStepType}
          prefillContent={composerPrefill}
          onClose={() => {
            setComposerLead(null);
            setComposerPrefill(undefined);
            setComposerStepType(undefined);
          }}
          onSMSSent={() => {
            refreshData();
          }}
        />
      )}
    </div>
  );
};
