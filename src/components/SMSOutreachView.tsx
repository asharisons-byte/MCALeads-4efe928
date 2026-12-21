import React, { useState, useEffect, useMemo, useCallback, useRef, Suspense } from 'react';
import { QueueStatusChip } from './a11y';
import {
  Lead,
  SMSMessage,
  SMSType,
  LeadSMSUnreadInfo,
  SophiaSmsConversationAnalysis,
} from '../types';
import {
  getSMSMessages,
  getCachedSMSMessages,
  subscribeSharedSmsPoller,
  getOptOutRegistry,
  messageMatchesLead,
  normalizePhoneLast10,
  markLeadSMSAsRead,
  markAllSMSAsRead,
  getLatestSMSMessageTimestampMs,
  isSMSMessageUnread,
  sortSMSMessages,
  fetchNoReplySmsArchiveSummary,
  fetchSmsCounts,
  loadMoreSMSMessages,
  searchSMSMessagesServer,
  SMS_PAGE_SIZE,
  refreshSMSMessages,
  SmsCounts,
  runNoReplySmsArchive,
  updateNoReplySmsArchiveSettings,
  NoReplySmsArchiveSummary,
  isSmsFailureStatus,
} from '../services/messagingService';
import { lazyNamed } from '../utils/lazyRetry';
import { normalizeSmsTextForDedupe } from '../utils/smsTextNormalize';
const SMSComposerModal = lazyNamed(() => import('./SMSComposerModal'), 'SMSComposerModal');
const SMSExportModal = lazyNamed(() => import('./SMSExportModal'), 'SMSExportModal');
import { SMSConversationView } from './SMSConversationView';
const SophiaSmsAnalyzerPanel = lazyNamed(
  () => import('./SophiaSmsAnalyzerPanel'),
  'SophiaSmsAnalyzerPanel'
);
import { SMSMediaAttachments } from './SMSMediaAttachments';
import { formatMmsPreviewText } from '../utils/smsMedia';
import { countOptOuts } from '../services/metricDefinitions';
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
  CheckCheck,
  Clock,
  ArrowUpRight,
  ArrowDownLeft,
  Users,
  Flame,
  X,
  Plus,
  Archive,
  RefreshCw,
  AlertCircle,
  Download,
} from 'lucide-react';

interface SMSOutreachViewProps {
  leads: Lead[];
  unreadSmsByLead?: Record<string, LeadSMSUnreadInfo>;
  onSelectLead: (lead: Lead) => void;
  onRefreshLeads?: () => void;
  initialThreadLead?: { lead: Lead; nonce: number } | null;
  currentUserRole?: string | null;
}

function isUnlinkedSmsRecord(msg: SMSMessage, resolvedLead?: Lead): boolean {
  if (resolvedLead) return false;
  return Boolean(
    msg.is_unlinked ||
      !msg.lead_id ||
      String(msg.lead_id).startsWith('unlinked:')
  );
}

function buildFallbackLeadFromMessage(msg: SMSMessage): Lead {
  const phone = msg.phone_e164 || msg.phone_number || msg.raw_phone || '';
  const last10 = phone.replace(/\D/g, '').slice(-10);
  const isUnlinked = isUnlinkedSmsRecord(msg);
  const leadId =
    msg.lead_id ||
    (msg.metadata?.leadDbId !== undefined
      ? String(msg.metadata.leadDbId)
      : last10.length >= 10
      ? `unlinked:${last10}`
      : msg.sms_id);
  return {
    id: typeof msg.metadata?.leadDbId === 'number' ? msg.metadata.leadDbId : undefined,
    lead_id: leadId,
    business_name:
      msg.business_name ||
      (isUnlinked ? msg.phone_number || msg.phone_e164 || 'Unknown Number' : msg.phone_number || 'Contractor'),
    contact_name: msg.contact_name,
    phone,
    phone_e164: msg.phone_e164 || undefined,
    city: '',
    niche: 'Contractor',
    pipeline_stage: 'Contacted',
    lead_score: 0,
    gaps: [],
    sms_opt_out: Boolean(msg.opt_out_status),
  } as Lead;
}

function buildFallbackLeadFromAnalysis(item: SophiaSmsConversationAnalysis): Lead {
  const isOptedOut = item.category === 'Opted Out' || Boolean(item.doNotContact);
  return {
    id: item.leadId ?? undefined,
    lead_id: item.publicLeadId || (item.leadId !== null ? String(item.leadId) : item.conversationKey),
    business_name: item.businessName || item.phone || 'Unlinked Prospect',
    contact_name: item.contactName || undefined,
    phone: item.phone,
    city: item.city || '',
    niche: item.niche || 'Contractor',
    pipeline_stage: (item.pipelineStage as Lead['pipeline_stage']) || 'Contacted',
    lead_score: item.leadScore ?? 0,
    gaps: [],
    do_not_contact: isOptedOut,
    sms_opt_out: isOptedOut,
    sms_eligibility: isOptedOut ? 'OPTED_OUT' : undefined,
  } as Lead;
}

export const SMSOutreachView: React.FC<SMSOutreachViewProps> = ({
  leads,
  unreadSmsByLead = {},
  onSelectLead,
  onRefreshLeads,
  initialThreadLead = null,
  currentUserRole = null,
}) => {
  const [messages, setMessages] = useState<SMSMessage[]>(() => getCachedSMSMessages());
  const [isMarkingAllRead, setIsMarkingAllRead] = useState(false);
  const [archiveSummary, setArchiveSummary] = useState<NoReplySmsArchiveSummary | null>(null);
  const [loadingArchiveSummary, setLoadingArchiveSummary] = useState(false);
  const [runningArchiveMode, setRunningArchiveMode] = useState<'all' | '3d' | 'toggle' | null>(null);
  const [confirmArchiveMode, setConfirmArchiveMode] = useState<'all' | '3d' | null>(null);
  const [archiveNotice, setArchiveNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [serverCounts, setServerCounts] = useState<SmsCounts | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const canManageAutoArchive = useMemo(() => {
    const roleUpper = String(currentUserRole || '').trim().toUpperCase().replace(/\s+/g, '_');
    return (
      !currentUserRole ||
      ['AGENCY_DIRECTOR', 'SALES_MANAGER', 'OPERATIONS_ANALYST', 'DIRECTOR', 'ADMIN', 'MANAGER', 'SUPER_ADMIN', 'AGENCY_OWNER'].includes(roleUpper)
    );
  }, [currentUserRole]);

  const loadArchiveSummary = useCallback(async () => {
    setLoadingArchiveSummary(true);
    try {
      const summary = await fetchNoReplySmsArchiveSummary();
      if (summary) setArchiveSummary(summary);
    } catch {
      // ignore initial preview error if auth token not ready yet
    } finally {
      setLoadingArchiveSummary(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    const syncLocalMessages = () => {
      if (!cancelled) {
        setMessages(getCachedSMSMessages());
      }
    };

    const unsubscribe = subscribeSharedSmsPoller(
      () => {
        syncLocalMessages();
      },
      { syncMessages: true, immediate: true }
    );

    const onMcaNewSmsNoop = () => {
      // Compatibility no-op listener after SSE removal
    };
    const onCacheUpdated = () => {
      syncLocalMessages();
    };
    const onUnreadChanged = () => {
      syncLocalMessages();
    };

    window.addEventListener('mca-new-sms', onMcaNewSmsNoop);
    window.addEventListener('sms-messages-updated', onCacheUpdated);
    window.addEventListener('sms-unread-changed', onUnreadChanged);
    // Low-usage: archive summary loads only on button click, not page load.
    void fetchSmsCounts().then((c) => { if (c && !cancelled) setServerCounts(c); });
    return () => {
      cancelled = true;
      unsubscribe();
      window.removeEventListener('mca-new-sms', onMcaNewSmsNoop);
      window.removeEventListener('sms-messages-updated', onCacheUpdated);
      window.removeEventListener('sms-unread-changed', onUnreadChanged);
    };
  }, []);
  const [optOuts, setOptOuts] = useState(() => getOptOutRegistry());
  const [searchQuery, setSearchQuery] = useState('');
  const [filterTab, setFilterTab] = useState<'ALL' | 'OUTBOUND' | 'INBOUND' | 'UNLINKED' | 'OPTED_OUT'>('ALL');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [serverSearchResults, setServerSearchResults] = useState<SMSMessage[] | null>(null);
  const [searchingServer, setSearchingServer] = useState(false);
  const isServerFilterActive = searchQuery.trim().length > 0 || filterTab !== 'ALL' || unreadOnly;
  useEffect(() => {
    if (!isServerFilterActive) { setServerSearchResults(null); return; }
    let cancelled = false;
    setSearchingServer(true);
    const timer = setTimeout(() => {
      void searchSMSMessagesServer({
        q: searchQuery,
        direction: filterTab === 'INBOUND' ? 'inbound' : filterTab === 'OUTBOUND' ? 'outbound' : undefined,
        unreadOnly,
        unlinkedOnly: filterTab === 'UNLINKED',
        optedOutOnly: filterTab === 'OPTED_OUT',
      }).then((rows) => { if (!cancelled) setServerSearchResults(rows); })
        .finally(() => { if (!cancelled) setSearchingServer(false); });
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [searchQuery, filterTab, unreadOnly, isServerFilterActive]);
  const [activeThreadLead, setActiveThreadLead] = useState<Lead | null>(null);
  const [composerLead, setComposerLead] = useState<Lead | null>(null);
  const [composerPrefill, setComposerPrefill] = useState<string | undefined>(undefined);
  const [composerStepType, setComposerStepType] = useState<SMSType | undefined>(undefined);
  const leadsRef = useRef(leads);
  leadsRef.current = leads;
  const handledThreadNonceRef = useRef<number | null>(null);

  useEffect(() => {
    if (!initialThreadLead?.lead) return;
    if (handledThreadNonceRef.current === initialThreadLead.nonce) return;
    handledThreadNonceRef.current = initialThreadLead.nonce;

    const currentLeads = leadsRef.current;
    const resolved =
      currentLeads.find((l) => String(l.lead_id) === String(initialThreadLead.lead.lead_id)) ||
      (initialThreadLead.lead.id !== undefined
        ? currentLeads.find(
            (l) => l.id !== undefined && String(l.id) === String(initialThreadLead.lead.id)
          )
        : undefined) ||
      initialThreadLead.lead;
    setActiveThreadLead(resolved);
  }, [initialThreadLead]);

  // Refresh data
  async function refreshData() {
    setMessages(getCachedSMSMessages());
    const fresh = await getSMSMessages(undefined, true);
    setMessages(fresh);
    setOptOuts(getOptOutRegistry());
    const c = await fetchSmsCounts(true);
    if (c) setServerCounts(c);
    // No full leads refetch after own actions: local state already updated.
  }

  async function handleRunNoReplyArchive(mode: 'all' | '3d') {
    if (runningArchiveMode) return;
    setRunningArchiveMode(mode);
    setArchiveNotice(null);
    setConfirmArchiveMode(null);
    try {
      const days = mode === '3d' ? (archiveSummary?.settings?.afterDays ?? 3) : 0;
      const result = await runNoReplySmsArchive({ minAgeDays: days });
      if (result.summary) {
        setArchiveSummary(result.summary);
      } else {
        await loadArchiveSummary();
      }
      if (onRefreshLeads) {
        await onRefreshLeads();
      }
      setArchiveNotice({
        type: 'success',
        text:
          result.archivedCount > 0
            ? `Archived ${result.archivedCount} lead${result.archivedCount === 1 ? '' : 's'} with no SMS reply after 1st SMS.`
            : 'No eligible no-reply leads needed archiving right now.',
      });
    } catch (err: any) {
      setArchiveNotice({
        type: 'error',
        text: err?.message || 'Failed to archive no-reply SMS leads.',
      });
    } finally {
      setRunningArchiveMode(null);
    }
  }

  async function handleToggleAutoArchive() {
    if (runningArchiveMode || !archiveSummary) return;
    setRunningArchiveMode('toggle');
    setArchiveNotice(null);
    try {
      const nextEnabled = !archiveSummary.settings.enabled;
      const res = await updateNoReplySmsArchiveSettings({
        enabled: nextEnabled,
        afterDays: archiveSummary.settings.afterDays || 3,
        applyNow: nextEnabled,
      });
      if (res.summary) {
        setArchiveSummary(res.summary);
      } else {
        await loadArchiveSummary();
      }
      if (nextEnabled && res.autoArchivedCount > 0 && onRefreshLeads) {
        await onRefreshLeads();
      }
      setArchiveNotice({
        type: 'success',
        text: nextEnabled
          ? `3-day auto-archive enabled${res.autoArchivedCount > 0 ? ` (${res.autoArchivedCount} overdue leads archived now)` : ''}.`
          : '3-day auto-archive paused.',
      });
    } catch (err: any) {
      setArchiveNotice({
        type: 'error',
        text: err?.message || 'Failed to update auto-archive setting.',
      });
    } finally {
      setRunningArchiveMode(null);
    }
  }

  const leadIndex = useMemo(() => {
    const byLeadId = new Map<string, Lead>();
    const byDbId = new Map<string, Lead>();
    const byPhoneLast10 = new Map<string, Lead>();
    for (const l of leads) {
      if (l.lead_id && !byLeadId.has(String(l.lead_id))) {
        byLeadId.set(String(l.lead_id), l);
      }
      if (l.id !== undefined && !byDbId.has(String(l.id))) {
        byDbId.set(String(l.id), l);
      }
      const p10 = normalizePhoneLast10(l.phone_e164 || l.phone);
      if (p10 && p10.length >= 10 && !byPhoneLast10.has(p10)) {
        byPhoneLast10.set(p10, l);
      }
    }
    return { byLeadId, byDbId, byPhoneLast10 };
  }, [leads]);

  const resolveLeadForMessage = useCallback(
    (msg: SMSMessage): Lead | undefined => {
      if (msg.lead_id) {
        const key = String(msg.lead_id);
        const exact = leadIndex.byLeadId.get(key) || leadIndex.byDbId.get(key);
        if (exact) return exact;
      }
      if (msg.metadata?.leadDbId !== undefined) {
        const byDbId = leadIndex.byDbId.get(String(msg.metadata.leadDbId));
        if (byDbId) return byDbId;
      }
      const msgLast10 = normalizePhoneLast10(msg.phone_e164 || msg.phone_number || msg.raw_phone);
      if (msgLast10 && msgLast10.length >= 10) {
        return leadIndex.byPhoneLast10.get(msgLast10);
      }
      return undefined;
    },
    [leadIndex]
  );

  const isMessageUnread = useCallback(
    (msg: SMSMessage): boolean => isSMSMessageUnread(msg, unreadSmsByLead),
    [unreadSmsByLead]
  );

  const handleMarkMessageRead = useCallback(
    async (msg: SMSMessage, matchedLead?: Lead) => {
      if (!isMessageUnread(msg)) return;
      const phone =
        msg.phone_e164 || msg.phone_number || msg.raw_phone || matchedLead?.phone_e164 || matchedLead?.phone;
      const messageIds = typeof msg.db_id === 'number' ? [msg.db_id] : undefined;
      const primaryLeadId = msg.lead_id || matchedLead?.lead_id || undefined;
      const nowIso = new Date().toISOString();

      // Immediate UI update so the clicked SMS never appears stuck
      setMessages((prev) =>
        prev.map((m) => {
          if (m.direction !== 'INBOUND' || m.is_read === true) return m;
          const sameMsg =
            m.sms_id === msg.sms_id ||
            (typeof msg.db_id === 'number' && m.db_id === msg.db_id);
          const sameLead =
            (primaryLeadId && String(m.lead_id) === String(primaryLeadId)) ||
            (matchedLead && messageMatchesLead(m, matchedLead));
          if (sameMsg || sameLead) {
            return { ...m, is_read: true, read_at: m.read_at || nowIso };
          }
          return m;
        })
      );

      await markLeadSMSAsRead(primaryLeadId, messageIds, phone);
      if (matchedLead?.lead_id && primaryLeadId && String(matchedLead.lead_id) !== String(primaryLeadId)) {
        await markLeadSMSAsRead(matchedLead.lead_id, messageIds, phone);
      }
      setMessages(getCachedSMSMessages());
    },
    [isMessageUnread]
  );

  const handleOpenMessageRow = useCallback(
    (msg: SMSMessage, matchedLead?: Lead) => {
      const targetLead = matchedLead || buildFallbackLeadFromMessage(msg);
      setActiveThreadLead(targetLead);
      if (isMessageUnread(msg)) {
        void handleMarkMessageRead(msg, matchedLead);
      }
    },
    [isMessageUnread, handleMarkMessageRead]
  );

  const handleMarkAllRead = useCallback(async () => {
    if (isMarkingAllRead) return;
    setIsMarkingAllRead(true);
    try {
      const nowIso = new Date().toISOString();
      setMessages((prev) =>
        prev.map((m) =>
          m.direction === 'INBOUND' && m.is_read !== true
            ? { ...m, is_read: true, read_at: m.read_at || nowIso }
            : m
        )
      );
      await markAllSMSAsRead();
      setMessages(getCachedSMSMessages());
    } finally {
      setIsMarkingAllRead(false);
    }
  }, [isMarkingAllRead]);

  // Deduplicate messages cleanly so duplicate keys/rows never appear stuck
  const uniqueMessages = useMemo(() => {
    const seen = new Set<string>();
    const out: SMSMessage[] = [];
    for (const m of messages) {
      const ts = new Date(m.sent_at || m.received_at || m.created_at).getTime();
      const keys = [
        ...(typeof m.db_id === 'number' ? [`db:${m.db_id}`] : []),
        ...(m.provider_message_id ? [`pid:${m.provider_message_id}`] : []),
        ...((m.metadata as any)?.client_message_id
          ? [`cid:${(m.metadata as any).client_message_id}`]
          : []),
        ...(normalizeSmsTextForDedupe(m.content) && Number.isFinite(ts)
          ? [`txt:${m.direction}:${normalizePhoneLast10(m.phone_e164 || m.phone_number || m.raw_phone)}:${Math.floor(ts / 120000)}:${normalizeSmsTextForDedupe(m.content)}`]
          : [`id:${m.sms_id}`]),
      ];
      if (keys.some((k) => seen.has(k))) continue;
      keys.forEach((k) => seen.add(k));
      out.push(m);
    }
    return out;
  }, [messages]);

  // Summary Metrics (single pass)
  const metrics = useMemo(() => {
    const total = uniqueMessages.length;
    let outbound = 0;
    let inbound = 0;
    let unlinked = 0;
    let unreadInbound = 0;
    const uniqueLeadIds = new Set<string>();

    for (const m of uniqueMessages) {
      if (m.direction === 'OUTBOUND' && !isSmsFailureStatus(m.status)) outbound++;
      else if (m.direction === 'INBOUND') inbound++;
      if (isUnlinkedSmsRecord(m, resolveLeadForMessage(m))) unlinked++;
      if (isMessageUnread(m)) unreadInbound++;
      if (m.lead_id) uniqueLeadIds.add(m.lead_id);
    }

    // Union of registry + opted-out messages + opted-out leads (deduped by
    // phone) — registry alone undercounts server-side STOPs.
    const optOutCount = countOptOuts({
      registryPhones: optOuts.map((o) => o.phone_e164 || o.phone),
      leads,
      messagePhones: uniqueMessages
        .filter((m) => m.opt_out_status || m.status === 'OPTED_OUT')
        .map((m) => m.phone_e164 || m.phone_number || m.raw_phone),
    });
    // Truthful totals from server aggregate; loaded page is only a window.
    const s = serverCounts;
    const finalOutbound = s ? s.outbound : outbound;
    const finalOptOut = s ? Math.max(s.optOutCount, optOutCount) : optOutCount;
    const optOutRate = finalOutbound > 0 ? ((finalOptOut / finalOutbound) * 100).toFixed(1) : '0.0';
    return {
      total: s ? s.total : total,
      outbound: finalOutbound,
      inbound: s ? s.inbound : inbound,
      unlinked: s ? s.unlinked : unlinked,
      unreadInbound: s ? s.unreadInbound : unreadInbound,
      uniqueLeads: s ? s.uniqueContractors : uniqueLeadIds.size,
      optOutCount: finalOptOut,
      optOutRate,
    };
  }, [uniqueMessages, optOuts, leads, isMessageUnread, resolveLeadForMessage, serverCounts]);

  // Filtered & WhatsApp-style sorted Messages:
  // 1) All unread received (inbound) SMS pinned at the very top (newest first)
  // 2) All other messages sorted newest first by created_at / sent_at / db_id
  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const digitsQuery = searchQuery.replace(/\D/g, '');
    const sourceMessages = serverSearchResults ?? uniqueMessages;
    const filtered = sourceMessages.filter((m) => {
      const resolvedLead = resolveLeadForMessage(m);
      const isUnlinked = isUnlinkedSmsRecord(m, resolvedLead);

      // Tab filter (exclude failed/timeout attempts from Outbound)
      if (filterTab === 'OUTBOUND' && (m.direction !== 'OUTBOUND' || isSmsFailureStatus(m.status))) return false;
      if (filterTab === 'INBOUND' && m.direction !== 'INBOUND') return false;
      if (filterTab === 'UNLINKED' && !isUnlinked) return false;
      if (filterTab === 'OPTED_OUT' && !m.opt_out_status && m.status !== 'OPTED_OUT') return false;

      // Unread filter
      if (unreadOnly && !isMessageUnread(m)) return false;

      // Search query
      if (q) {
        const matchBiz =
          m.business_name?.toLowerCase().includes(q) ||
          resolvedLead?.business_name?.toLowerCase().includes(q);
        const phoneDigits = `${m.phone_e164 || ''}${m.phone_number || ''}${m.raw_phone || ''}`.replace(/\D/g, '');
        const matchPhone =
          m.phone_number?.toLowerCase().includes(q) ||
          m.phone_e164?.toLowerCase().includes(q) ||
          (digitsQuery.length >= 3 && phoneDigits.includes(digitsQuery));
        const matchText = m.content.toLowerCase().includes(q);
        const matchIntent = m.reply_analysis?.intent.toLowerCase().includes(q);
        const matchMedia =
          (m.media_urls && m.media_urls.length > 0 && 'mms attachment'.includes(q)) ||
          Boolean(
            m.media_urls?.some(
              (att) =>
                att.filename?.toLowerCase().includes(q) ||
                att.content_type?.toLowerCase().includes(q)
            )
          );
        return Boolean(matchBiz || matchPhone || matchText || matchIntent || matchMedia);
      }
      return true;
    });

    return sortSMSMessages(filtered, {
      unreadSmsByLead,
      prioritizeUnread: filterTab === 'INBOUND' || filterTab === 'ALL' || filterTab === 'UNLINKED',
    });
  }, [uniqueMessages, serverSearchResults, filterTab, unreadOnly, isMessageUnread, searchQuery, unreadSmsByLead, resolveLeadForMessage]);

  function handleOpenComposer(lead: Lead, prefill?: string, stepType?: SMSType) {
    setComposerLead(lead);
    setComposerPrefill(prefill);
    setComposerStepType(stepType);
  }

  return (
    <div className="p-3 sm:p-6 max-w-7xl mx-auto space-y-4 sm:space-y-6 animate-fadeIn">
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
          <button
            type="button"
            disabled={refreshing}
            onClick={async () => {
              setRefreshing(true);
              try {
                await refreshSMSMessages();
                setMessages(getCachedSMSMessages());
                const c = await fetchSmsCounts(true);
                if (c) setServerCounts(c);
              } finally { setRefreshing(false); }
            }}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 hover:text-white text-xs font-bold shadow-md flex items-center gap-2 transition-all disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 text-sky-400 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => setIsExportModalOpen(true)}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 hover:text-white text-xs font-bold shadow-md flex items-center gap-2 transition-all"
          >
            <Download className="w-4 h-4 text-sky-400" />
            <span>Export SMS</span>
          </button>
          {leads.length > 0 && (
            <button
              id="new-sms-btn"
              onClick={() => handleOpenComposer(leads[0])}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-gradient-to-r from-sky-600 to-blue-600 hover:from-sky-500 hover:to-blue-500 text-white text-xs font-bold shadow-lg shadow-sky-600/20 flex items-center gap-2 transition-all"
            >
              <Plus className="w-4 h-4" />
              <span>Compose New SMS</span>
            </button>
          )}
        </div>
      </div>

      {/* No-Reply SMS Archive & 3-Day Auto-Archive Rule Bar */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="p-2 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-300 shrink-0 mt-0.5">
            <Archive className="w-4 h-4" />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-bold text-white">No-Reply SMS Auto-Archive</span>
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${
                  archiveSummary?.settings?.enabled ?? true
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : 'bg-slate-800 text-slate-400 border-slate-700'
                }`}
              >
                {(archiveSummary?.settings?.enabled ?? true)
                  ? `Auto after ${archiveSummary?.settings?.afterDays ?? 3} days: ON`
                  : 'Auto-Archive: OFF'}
              </span>
              {loadingArchiveSummary && (
                <RefreshCw className="w-3 h-3 text-slate-400 animate-spin" />
              )}
            </div>
            <p className="text-[11px] text-slate-400">
              {archiveSummary ? (
                <>
                  <span className="text-slate-200 font-semibold">{archiveSummary.allNoReplyCount}</span>{' '}
                  lead{archiveSummary.allNoReplyCount === 1 ? '' : 's'} sent 1st SMS with no reply yet
                  {' · '}
                  <span className="text-amber-300 font-semibold">{archiveSummary.autoEligibleCount}</span>{' '}
                  overdue ({archiveSummary.settings.afterDays}+ days no response). Inbound replies are always kept active.
                </>
              ) : (
                'Automatically moves leads to Archived if no inbound SMS reply is received 3 days after your 1st outbound SMS.'
              )}
            </p>
            {archiveNotice && (
              <div
                className={`flex items-center gap-1.5 text-[11px] font-medium pt-0.5 ${
                  archiveNotice.type === 'success' ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                {archiveNotice.type === 'success' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{archiveNotice.text}</span>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {!archiveSummary && (
            <button type="button" onClick={() => void loadArchiveSummary()} disabled={loadingArchiveSummary}
              className="min-h-[44px] px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold disabled:opacity-50">
              {loadingArchiveSummary ? 'Loading…' : 'Load archive status'}
            </button>
          )}
          {canManageAutoArchive && archiveSummary && (
            <button
              type="button"
              onClick={handleToggleAutoArchive}
              disabled={runningArchiveMode !== null}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 hover:text-white text-xs font-semibold transition-colors disabled:opacity-50"
            >
              {archiveSummary.settings.enabled ? 'Pause 3-Day Auto' : 'Enable 3-Day Auto'}
            </button>
          )}

          {(archiveSummary?.autoEligibleCount ?? 0) > 0 &&
            (confirmArchiveMode === '3d' ? (
              <div className="flex items-center gap-1.5 bg-slate-950 border border-amber-500/40 rounded-lg px-2 py-1">
                <span className="text-[11px] text-amber-200">
                  Archive {archiveSummary?.autoEligibleCount} overdue?
                </span>
                <button
                  type="button"
                  onClick={() => handleRunNoReplyArchive('3d')}
                  disabled={runningArchiveMode !== null}
                  className="px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-500 text-white text-[11px] font-bold"
                >
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmArchiveMode(null)}
                  className="px-1.5 py-0.5 rounded text-slate-400 hover:text-white text-[11px]"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmArchiveMode('3d')}
                disabled={runningArchiveMode !== null}
                className="px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-200 text-xs font-semibold transition-colors disabled:opacity-50 flex items-center gap-1.5"
              >
                <Clock className="w-3.5 h-3.5" />
                <span>Archive 3+ Days ({archiveSummary?.autoEligibleCount})</span>
              </button>
            ))}

          {confirmArchiveMode === 'all' ? (
            <div className="flex items-center gap-1.5 bg-slate-950 border border-rose-500/40 rounded-lg px-2 py-1">
              <span className="text-[11px] text-rose-200">
                Archive all {archiveSummary?.allNoReplyCount ?? 0} no-reply leads?
              </span>
              <button
                type="button"
                onClick={() => handleRunNoReplyArchive('all')}
                disabled={runningArchiveMode !== null}
                className="px-2 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold"
              >
                {runningArchiveMode === 'all' ? 'Archiving...' : 'Confirm All'}
              </button>
              <button
                type="button"
                onClick={() => setConfirmArchiveMode(null)}
                className="px-1.5 py-0.5 rounded text-slate-400 hover:text-white text-[11px]"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmArchiveMode('all')}
              disabled={runningArchiveMode !== null || (archiveSummary?.allNoReplyCount ?? 0) === 0}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 hover:text-white text-xs font-semibold transition-colors disabled:opacity-50 flex items-center gap-1.5"
              title="Archive all leads that have no inbound SMS reply after your 1st outbound SMS"
            >
              <Archive className="w-3.5 h-3.5 text-amber-400" />
              <span>
                {runningArchiveMode === 'all'
                  ? 'Archiving...'
                  : `Archive All No-Reply (${archiveSummary?.allNoReplyCount ?? 0})`}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Sophia AI Analyzer – SMS Swarm Inbox Intelligence */}
      <Suspense
        fallback={
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 text-xs text-slate-400">
            Loading Sophia SMS Analyzer…
          </div>
        }
      >
        <SophiaSmsAnalyzerPanel
          leads={leads}
          onOpenConversation={(analysis, matchedLead) => {
            const targetLead = matchedLead || buildFallbackLeadFromAnalysis(analysis);
            setActiveThreadLead(targetLead);
            if (analysis.leadId !== null || analysis.phone) {
              void markLeadSMSAsRead(
                analysis.publicLeadId || (analysis.leadId !== null ? String(analysis.leadId) : undefined),
                undefined,
                analysis.phone
              );
            }
          }}
          onSelectLead={onSelectLead}
          onUseSuggestedReply={(analysis, matchedLead) => {
            if (analysis.category === 'Opted Out' || analysis.doNotContact) return;
            const targetLead = matchedLead || buildFallbackLeadFromAnalysis(analysis);
            handleOpenComposer(targetLead, analysis.suggestedFollowUpMessage || undefined, 'Follow-Up');
          }}
        />
      </Suspense>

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
            <div role="group" aria-label="Message filters" className="flex items-center gap-1.5 w-full sm:w-auto overflow-x-auto">
              {(['ALL', 'OUTBOUND', 'INBOUND', 'UNLINKED', 'OPTED_OUT'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  aria-pressed={filterTab === tab}
                  onClick={() => setFilterTab(tab)}
                  className={`min-h-[44px] px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors flex items-center gap-1.5 ${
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
                      : tab === 'UNLINKED'
                      ? `Unknown Numbers (${metrics.unlinked})`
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

            <div className="flex items-center gap-2 w-full sm:w-auto flex-wrap sm:flex-nowrap">
              <button
                type="button"
                aria-pressed={unreadOnly}
                onClick={() => {
                  const next = !unreadOnly;
                  setUnreadOnly(next);
                  if (next && filterTab === 'OUTBOUND') {
                    setFilterTab('ALL');
                  }
                }}
                className={`min-h-[44px] px-2.5 py-1.5 rounded-lg border text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 transition-colors ${
                  unreadOnly
                    ? 'bg-sky-600 hover:bg-sky-500 border-sky-500 text-white shadow-sm shadow-sky-600/30'
                    : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300 hover:text-white'
                }`}
                title={unreadOnly ? 'Show all messages' : 'Show only unread messages'}
              >
                <Filter className="w-3.5 h-3.5" />
                <span>Unread Only</span>
                {metrics.unreadInbound > 0 && (
                  <span
                    className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold leading-none ${
                      unreadOnly ? 'bg-white text-sky-700' : 'bg-sky-500 text-white'
                    }`}
                  >
                    {metrics.unreadInbound}
                  </span>
                )}
              </button>
              {metrics.unreadInbound > 0 && (
                <button
                  type="button"
                  onClick={handleMarkAllRead}
                  disabled={isMarkingAllRead}
                  className="min-h-[44px] px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-300 hover:text-white text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 transition-colors disabled:opacity-50"
                  title="Mark all unread inbound SMS as read"
                >
                  <CheckCheck className="w-3.5 h-3.5" />
                  <span>Mark all read</span>
                </button>
              )}
              <div className="relative flex-1 sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  placeholder="Search business, phone, text..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="min-h-[44px] w-full bg-slate-950 border border-slate-700 rounded-lg pl-8 pr-3 py-1.5 text-base sm:text-xs text-white placeholder-slate-400 focus:outline-none focus:border-sky-500"
                 aria-label="Search business, phone, text"/>
              </div>
            </div>
          </div>

          {/* Messages Feed Table */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-lg">
            {filteredMessages.length === 0 ? (
              <div role="status" className="p-8 sm:p-12 text-center text-slate-400">
                <MessageSquare className="w-8 h-8 text-slate-600 mx-auto mb-2" />
                <p className="text-sm font-semibold text-slate-300">
                  {unreadOnly ? 'No unread messages' : 'No messages match your filter'}
                </p>
                <p className="text-xs text-slate-400 mt-1">
                  {unreadOnly
                    ? 'You are all caught up. Turn off Unread Only to view all messages.'
                    : 'Adjust your search or send a new SMS to initiate outreach.'}
                </p>
                {unreadOnly && (
                  <button
                    type="button"
                    onClick={() => setUnreadOnly(false)}
                    className="mt-3 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-300 hover:text-white text-xs font-semibold transition-colors"
                  >
                    Show All Messages
                  </button>
                )}
              </div>
            ) : (
              <div className="divide-y divide-slate-800/80">
                {filteredMessages.map((msg) => {
                  const lead = resolveLeadForMessage(msg);
                  const isUnlinked = isUnlinkedSmsRecord(msg, lead);
                  const isOutbound = msg.direction === 'OUTBOUND';
                  const isFailed = isSmsFailureStatus(msg.status);
                  const isTimeout = String(msg.status || '').toUpperCase() === 'TIMEOUT';
                  const unread = isMessageUnread(msg);
                  const displayMs = getLatestSMSMessageTimestampMs(msg);
                  const displayTimeLabel =
                    displayMs > 0
                      ? new Date(displayMs).toLocaleDateString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                      : 'Unknown date';
                  const isActiveThread =
                    activeThreadLead &&
                    ((lead && activeThreadLead.lead_id === lead.lead_id) ||
                      (msg.lead_id && activeThreadLead.lead_id === msg.lead_id));
                  const rowTitle =
                    lead?.business_name ||
                    msg.business_name ||
                    (isUnlinked ? msg.phone_number || msg.phone_e164 || 'Unknown Number' : 'Contractor');

                  return (
                    <div
                      key={msg.db_id ? `db-${msg.db_id}` : msg.sms_id}
                      onClick={() => handleOpenMessageRow(msg, lead)}
                      className={`p-4 hover:bg-slate-800/50 transition-colors cursor-pointer flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 ${
                        isActiveThread
                          ? 'bg-slate-800/70 border-l-2 border-sky-500'
                          : unread
                          ? 'bg-sky-500/10 border-l-2 border-sky-400'
                          : ''
                      }`}
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center flex-wrap gap-2 mb-1">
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
                                {isTimeout
                                  ? 'Timeout Outbound'
                                  : isFailed
                                  ? 'Failed Outbound'
                                  : 'Outbound'}
                                {isFailed && msg.error_code ? ` (${msg.error_code})` : ''}
                              </>
                            ) : (
                              <>
                                <ArrowDownLeft className="w-3 h-3" />
                                Inbound
                              </>
                            )}
                          </span>

                          <span className="font-bold text-xs text-white truncate">
                            {rowTitle}
                          </span>

                          {isUnlinked && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                              Unknown Number
                            </span>
                          )}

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

                          {msg.media_urls && msg.media_urls.length > 0 && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-violet-500/20 text-violet-300 border border-violet-500/30">
                              MMS
                            </span>
                          )}

                          {msg.opt_out_status && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-500/20 text-rose-300">
                              OPTED OUT
                            </span>
                          )}
                        </div>

                        {msg.content && msg.content.trim() ? (
                          <p
                            className={`text-xs line-clamp-2 leading-relaxed ${
                              unread ? 'text-white font-medium' : 'text-slate-300'
                            }`}
                          >
                            "{msg.content}"
                          </p>
                        ) : msg.media_urls && msg.media_urls.length > 0 ? (
                          <p
                            className={`text-xs leading-relaxed ${
                              unread ? 'text-white font-medium' : 'text-slate-300'
                            }`}
                          >
                            {formatMmsPreviewText('', msg.media_urls)}
                          </p>
                        ) : (
                          <p className="text-xs italic text-slate-500">(Empty message)</p>
                        )}

                        {msg.media_urls && msg.media_urls.length > 0 && (
                          <SMSMediaAttachments
                            media={msg.media_urls}
                            smsDbId={msg.db_id}
                            variant="compact"
                            isOutbound={isOutbound}
                          />
                        )}

                        <div className="flex items-center gap-3 mt-1.5 text-[11px] text-slate-400">
                          <span className="font-mono text-slate-400">{msg.phone_number}</span>
                          <span>•</span>
                          <span className={unread ? 'text-sky-300 font-semibold' : ''}>
                            {displayTimeLabel}
                          </span>
                          {msg.media_urls && msg.media_urls.length > 0 ? (
                            <>
                              <span>•</span>
                              <span>{msg.media_urls.length} {msg.media_urls.length === 1 ? 'media' : 'media files'}</span>
                            </>
                          ) : typeof msg.segments_count === 'number' && msg.segments_count > 0 ? (
                            <>
                              <span>•</span>
                              <span>{msg.segments_count} {msg.segments_count === 1 ? 'seg' : 'segs'}</span>
                            </>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {isOutbound && !isFailed && (
                          <QueueStatusChip status={msg.status} />
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenMessageRow(msg, lead);
                          }}
                          aria-label={`Open conversation with ${rowTitle}`}
                          className="min-h-[44px] px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-[11px] font-semibold transition-colors"
                        >
                          Open thread
                        </button>
                        {unread && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleMarkMessageRead(msg, lead);
                            }}
                            className="min-h-[44px] px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-300 hover:text-white text-[11px] font-medium flex items-center gap-1 transition-colors"
                            title="Mark as read"
                          >
                            <CheckCheck className="w-3 h-3" />
                            <span>Mark Read</span>
                          </button>
                        )}
                        {lead && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              if (unread) void handleMarkMessageRead(msg, lead);
                              onSelectLead(lead);
                            }}
                            className="min-h-[44px] px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[11px] font-medium transition-colors"
                          >
                            Lead CRM
                          </button>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            if (unread) void handleMarkMessageRead(msg, lead);
                            handleOpenComposer(lead || buildFallbackLeadFromMessage(msg));
                          }}
                          className="min-h-[44px] px-2.5 py-1 rounded bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/30 text-sky-300 text-[11px] font-semibold transition-colors"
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
          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-[11px] text-slate-400">
              {isServerFilterActive
                ? `Showing ${filteredMessages.length} matching messages (server search, max ${SMS_PAGE_SIZE}) of ${metrics.total} total${searchingServer ? ' · searching…' : ''}`
                : uniqueMessages.length <= SMS_PAGE_SIZE
                  ? `Showing last ${uniqueMessages.length} of ${metrics.total} messages`
                  : `Showing last ${SMS_PAGE_SIZE} + ${uniqueMessages.length - SMS_PAGE_SIZE} older loaded (${uniqueMessages.length} loaded) of ${metrics.total} messages`}
            </span>
            {!isServerFilterActive && uniqueMessages.length < metrics.total && (
              <button
                type="button"
                disabled={loadingMore}
                onClick={async () => {
                  setLoadingMore(true);
                  try { await loadMoreSMSMessages(); setMessages(getCachedSMSMessages()); }
                  finally { setLoadingMore(false); }
                }}
                className="min-h-[44px] px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold disabled:opacity-50"
              >
                {loadingMore ? 'Loading…' : `Load older ${SMS_PAGE_SIZE}`}
              </button>
            )}
          </div>
        </div>

        {/* Live Conversation Inspector Side Panel */}
        {activeThreadLead && (
          <div className="order-first space-y-3 lg:order-none lg:col-span-5 lg:sticky lg:top-6">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-400">
                Conversation Thread
              </span>
              <button
                onClick={() => setActiveThreadLead(null)}
                className="mca-touch flex items-center justify-center rounded text-slate-400 hover:text-white hover:bg-slate-800"
               aria-label="Close conversation thread">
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
        <Suspense fallback={null}>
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
        </Suspense>
      )}

      {/* SMS Export Modal */}
      {isExportModalOpen && (
        <Suspense fallback={null}>
          <SMSExportModal
            isOpen={isExportModalOpen}
            onClose={() => setIsExportModalOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
};
