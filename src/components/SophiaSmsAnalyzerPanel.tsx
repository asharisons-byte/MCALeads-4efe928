import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Lead,
  SophiaSmsAnalyzerFilter,
  SophiaSmsAnalyzerOverview,
  SophiaSmsAnalyzerRunReport,
  SophiaSmsCategory,
  SophiaSmsConversationAnalysis,
} from '../types';
import {
  fetchSmsAnalyzerConversationDetail,
  fetchSmsAnalyzerOverview,
  runSmsAnalyzerJob,
} from '../services/smsAnalyzerService';
import {
  Sparkles,
  RefreshCw,
  Play,
  History,
  RotateCw,
  MessageSquare,
  ExternalLink,
  Search,
  AlertCircle,
  CheckSquare,
  Square,
  ShieldAlert,
  ChevronDown,
  ChevronUp,
  Eye,
  X,
  Send,
  UserCheck,
  UserX,
  ArrowUpRight,
  ArrowDownLeft,
} from 'lucide-react';

interface SophiaSmsAnalyzerPanelProps {
  leads: Lead[];
  onOpenConversation: (analysis: SophiaSmsConversationAnalysis, matchedLead?: Lead) => void;
  onSelectLead: (lead: Lead) => void;
  onUseSuggestedReply: (
    analysis: SophiaSmsConversationAnalysis,
    matchedLead?: Lead
  ) => void;
}

const FILTER_OPTIONS: { id: SophiaSmsAnalyzerFilter; label: string }[] = [
  { id: 'ALL', label: 'All Conversations' },
  { id: 'UNLINKED', label: 'Unknown Numbers' },
  { id: 'POTENTIAL_LEADS', label: 'Potential Leads' },
  { id: 'VERY_HIGH_POTENTIAL', label: 'Very High Potential' },
  { id: 'READY_TO_BUY', label: 'Ready to Buy' },
  { id: 'INTERESTED', label: 'Interested' },
  { id: 'FOLLOW_UP_REQUIRED', label: 'Follow-Up Required' },
  { id: 'ALL_ANALYZED', label: 'All Analyzed' },
  { id: 'NOT_INTERESTED', label: 'Not Interested' },
  { id: 'WRONG_NUMBER', label: 'Wrong Number' },
  { id: 'OPTED_OUT', label: 'Opted Out' },
  { id: 'UNCLASSIFIED', label: 'Unclassified' },
];

function getScoreBadgeClasses(score: number, category: SophiaSmsCategory): string {
  if (category === 'Opted Out' || category === 'Wrong Number' || category === 'Not Interested') {
    return 'bg-rose-950/60 text-rose-300 border-rose-500/30';
  }
  if (score >= 90) return 'bg-emerald-950/70 text-emerald-300 border-emerald-500/40';
  if (score >= 75) return 'bg-sky-950/70 text-sky-300 border-sky-500/40';
  if (score >= 50) return 'bg-amber-950/60 text-amber-300 border-amber-500/35';
  return 'bg-slate-800/80 text-slate-300 border-slate-700';
}

function getCategoryStyle(category: SophiaSmsCategory): string {
  switch (category) {
    case 'Ready to Buy':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
    case 'Potential Lead':
      return 'bg-sky-500/15 text-sky-300 border-sky-500/35';
    case 'Interested – Follow Up':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/35';
    case 'Opted Out':
      return 'bg-rose-500/20 text-rose-300 border-rose-500/40';
    case 'Wrong Number':
      return 'bg-rose-950/60 text-rose-300 border-rose-500/30';
    case 'Not Interested':
      return 'bg-slate-800 text-slate-400 border-slate-700';
    case 'Uncertain':
    case 'Unclassified':
    default:
      return 'bg-slate-800/80 text-slate-300 border-slate-700';
  }
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return 'Not yet run';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not yet run';
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const SophiaSmsAnalyzerPanel: React.FC<SophiaSmsAnalyzerPanelProps> = ({
  leads,
  onOpenConversation,
  onSelectLead,
  onUseSuggestedReply,
}) => {
  const [overview, setOverview] = useState<SophiaSmsAnalyzerOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false); // lazy: no fetch on SMS page load
  const [runningMode, setRunningMode] = useState<'new' | 'historical' | 'selected' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastRunReport, setLastRunReport] = useState<SophiaSmsAnalyzerRunReport | null>(null);

  const [activeFilter, setActiveFilter] = useState<SophiaSmsAnalyzerFilter>('POTENTIAL_LEADS');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [isCollapsed, setIsCollapsed] = useState(true); // collapsed until user opens (low-usage)
  const [showLimit, setShowLimit] = useState(8);

  // Detail modal state
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [detailData, setDetailData] = useState<SophiaSmsConversationAnalysis | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const loadSummary = useCallback(async () => {
    try {
      setError(null);
      const data = await fetchSmsAnalyzerOverview();
      setOverview(data);
    } catch (err: any) {
      setError(err?.message || 'Unable to load Sophia SMS Analyzer.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!hasLoaded) return; // manual/lazy only
    const onMessagesChanged = () => { loadSummary(); };
    window.addEventListener('sms-messages-updated', onMessagesChanged);
    return () => {
      window.removeEventListener('sms-messages-updated', onMessagesChanged);
    };
  }, [loadSummary, hasLoaded]);

  const leadMaps = useMemo(() => {
    const byPublicId = new Map<string, Lead>();
    const byDbId = new Map<number, Lead>();
    for (const l of leads) {
      if (l.lead_id && !byPublicId.has(String(l.lead_id))) {
        byPublicId.set(String(l.lead_id), l);
      }
      if (l.id !== undefined) {
        const numId = Number(l.id);
        if (Number.isFinite(numId) && !byDbId.has(numId)) {
          byDbId.set(numId, l);
        }
      }
    }
    return { byPublicId, byDbId };
  }, [leads]);

  const resolveMatchedLead = useCallback(
    (item: SophiaSmsConversationAnalysis): Lead | undefined => {
      if (!item.isLinkedToLead) return undefined;
      if (item.publicLeadId) {
        const byPublic = leadMaps.byPublicId.get(String(item.publicLeadId));
        if (byPublic) return byPublic;
      }
      if (item.leadId !== null) {
        const byDbId = leadMaps.byDbId.get(Number(item.leadId));
        if (byDbId) return byDbId;
      }
      return undefined;
    },
    [leadMaps]
  );

  async function handleRunAnalysis(
    mode: 'new' | 'historical' | 'selected',
    explicitKeys?: string[]
  ) {
    if (runningMode) return;
    const keys = explicitKeys || Array.from(selectedKeys);
    if (mode === 'selected' && keys.length === 0) return;

    setRunningMode(mode);
    setError(null);
    setLastRunReport(null);
    try {
      const { report, overview: nextOverview } = await runSmsAnalyzerJob({
        mode,
        conversationKeys: mode === 'selected' ? keys : undefined,
      });
      setOverview(nextOverview);
      setLastRunReport(report);
      if (mode === 'selected') {
        setSelectedKeys(new Set());
      }
      if (detailKey && report.conversationKeysProcessed.includes(detailKey)) {
        const freshDetail = await fetchSmsAnalyzerConversationDetail(detailKey).catch(() => null);
        if (freshDetail) setDetailData(freshDetail);
      }
    } catch (err: any) {
      setError(err?.message || 'Analysis failed.');
    } finally {
      setRunningMode(null);
    }
  }

  async function handleOpenDetails(item: SophiaSmsConversationAnalysis) {
    setDetailKey(item.conversationKey);
    setDetailData(item);
    setDetailLoading(true);
    try {
      const full = await fetchSmsAnalyzerConversationDetail(item.conversationKey);
      setDetailData(full);
    } catch (err: any) {
      setError(err?.message || 'Failed to load conversation details.');
    } finally {
      setDetailLoading(false);
    }
  }

  const metrics = overview?.metrics || {
    totalConversations: 0,
    totalAnalyzed: 0,
    potentialLeadsCount: 0,
    highPotentialCount: 0,
    interestedCount: 0,
    followUpCount: 0,
    readyToBuyCount: 0,
    notInterestedCount: 0,
    wrongNumberCount: 0,
    optedOutCount: 0,
    unclassifiedCount: 0,
    awaitingAnalysisCount: 0,
    pendingCount: 0,
    failedCount: 0,
    newMessagesAwaitingCount: 0,
    lastAnalysisAt: null,
  };

  const conversations = overview?.conversations || [];

  const filterCounts = useMemo(() => {
    const counts: Record<SophiaSmsAnalyzerFilter, number> = {
      ALL: conversations.length,
      UNLINKED: 0,
      ALL_ANALYZED: 0,
      POTENTIAL_LEADS: 0,
      VERY_HIGH_POTENTIAL: 0,
      INTERESTED: 0,
      READY_TO_BUY: 0,
      FOLLOW_UP_REQUIRED: 0,
      NOT_INTERESTED: 0,
      WRONG_NUMBER: 0,
      OPTED_OUT: 0,
      UNCLASSIFIED: 0,
    };

    for (const c of conversations) {
      if (!c.isLinkedToLead) {
        counts.UNLINKED += 1;
      }
      if (c.analysisVersion > 0 || c.processingStatus === 'COMPLETED') {
        counts.ALL_ANALYZED += 1;
      }
      if (
        c.category === 'Potential Lead' ||
        c.category === 'Ready to Buy' ||
        c.category === 'Interested – Follow Up'
      ) {
        counts.POTENTIAL_LEADS += 1;
        if (c.leadPotentialScore >= 90) {
          counts.VERY_HIGH_POTENTIAL += 1;
        }
      }
      if (c.category === 'Potential Lead') counts.INTERESTED += 1;
      if (c.category === 'Ready to Buy') counts.READY_TO_BUY += 1;
      if (c.category === 'Interested – Follow Up') counts.FOLLOW_UP_REQUIRED += 1;
      if (c.category === 'Not Interested') counts.NOT_INTERESTED += 1;
      if (c.category === 'Wrong Number') counts.WRONG_NUMBER += 1;
      if (c.category === 'Opted Out') counts.OPTED_OUT += 1;
      if (c.category === 'Uncertain' || c.category === 'Unclassified') {
        counts.UNCLASSIFIED += 1;
      }
    }
    return counts;
  }, [conversations]);

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const digitsQuery = searchQuery.replace(/\D/g, '');
    return conversations.filter((c) => {
      if (q) {
        const phoneDigits = `${c.phone || ''}${c.phoneLast10 || ''}`.replace(/\D/g, '');
        const matchBiz = c.businessName.toLowerCase().includes(q);
        const matchPhone =
          c.phone.toLowerCase().includes(q) ||
          (digitsQuery.length >= 3 && phoneDigits.includes(digitsQuery));
        const matchService = c.identifiedServiceOpportunity.toLowerCase().includes(q);
        const matchLatest = (c.latestIncomingMessage || '').toLowerCase().includes(q);
        const matchReason = c.reasonSummary.toLowerCase().includes(q);
        const matchCategory = c.category.toLowerCase().includes(q);
        const matchKey = c.conversationKey.toLowerCase().includes(q);
        return (
          matchBiz ||
          matchPhone ||
          matchService ||
          matchLatest ||
          matchReason ||
          matchCategory ||
          matchKey
        );
      }

      if (activeFilter === 'ALL') {
        return true;
      } else if (activeFilter === 'UNLINKED') {
        return !c.isLinkedToLead;
      } else if (activeFilter === 'ALL_ANALYZED') {
        if (c.analysisVersion === 0 && c.processingStatus !== 'COMPLETED') return false;
      } else if (activeFilter === 'POTENTIAL_LEADS') {
        if (
          c.category !== 'Potential Lead' &&
          c.category !== 'Ready to Buy' &&
          c.category !== 'Interested – Follow Up'
        ) {
          return false;
        }
      } else if (activeFilter === 'VERY_HIGH_POTENTIAL') {
        const isPositive =
          c.category === 'Potential Lead' ||
          c.category === 'Ready to Buy' ||
          c.category === 'Interested – Follow Up';
        if (!isPositive || c.leadPotentialScore < 90) return false;
      } else if (activeFilter === 'INTERESTED') {
        if (c.category !== 'Potential Lead') return false;
      } else if (activeFilter === 'READY_TO_BUY') {
        if (c.category !== 'Ready to Buy') return false;
      } else if (activeFilter === 'FOLLOW_UP_REQUIRED') {
        if (c.category !== 'Interested – Follow Up') return false;
      } else if (activeFilter === 'NOT_INTERESTED') {
        if (c.category !== 'Not Interested') return false;
      } else if (activeFilter === 'WRONG_NUMBER') {
        if (c.category !== 'Wrong Number') return false;
      } else if (activeFilter === 'OPTED_OUT') {
        if (c.category !== 'Opted Out') return false;
      } else if (activeFilter === 'UNCLASSIFIED') {
        if (c.category !== 'Uncertain' && c.category !== 'Unclassified') return false;
      }

      return true;
    });
  }, [conversations, activeFilter, searchQuery]);

  const visibleConversations = useMemo(
    () => filteredConversations.slice(0, showLimit),
    [filteredConversations, showLimit]
  );

  function toggleSelection(convKey: string) {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(convKey)) next.delete(convKey);
      else next.add(convKey);
      return next;
    });
  }

  function toggleSelectAllVisible() {
    const visibleKeys = visibleConversations.map((c) => c.conversationKey);
    const allSelected = visibleKeys.length > 0 && visibleKeys.every((k) => selectedKeys.has(k));
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const k of visibleKeys) next.delete(k);
      } else {
        for (const k of visibleKeys) next.add(k);
      }
      return next;
    });
  }

  const metricTiles: {
    label: string;
    value: number;
    tone: string;
    filter?: SophiaSmsAnalyzerFilter;
  }[] = [
    { label: 'All Threads', value: conversations.length, tone: 'text-white', filter: 'ALL' },
    { label: 'Unknown Numbers', value: filterCounts.UNLINKED, tone: 'text-amber-300', filter: 'UNLINKED' },
    { label: 'Analyzed', value: metrics.totalAnalyzed, tone: 'text-slate-100', filter: 'ALL_ANALYZED' },
    { label: 'Potential Leads', value: metrics.potentialLeadsCount, tone: 'text-sky-400', filter: 'POTENTIAL_LEADS' },
    { label: 'High-Potential (75+)', value: metrics.highPotentialCount, tone: 'text-emerald-400', filter: 'VERY_HIGH_POTENTIAL' },
    { label: 'Interested', value: metrics.interestedCount, tone: 'text-sky-300', filter: 'INTERESTED' },
    { label: 'Follow-Up', value: metrics.followUpCount, tone: 'text-amber-300', filter: 'FOLLOW_UP_REQUIRED' },
    { label: 'Ready to Buy', value: metrics.readyToBuyCount, tone: 'text-emerald-300', filter: 'READY_TO_BUY' },
    { label: 'Not Interested', value: metrics.notInterestedCount, tone: 'text-slate-400', filter: 'NOT_INTERESTED' },
    { label: 'Wrong Numbers', value: metrics.wrongNumberCount, tone: 'text-rose-300', filter: 'WRONG_NUMBER' },
    { label: 'Opted Out', value: metrics.optedOutCount, tone: 'text-rose-400', filter: 'OPTED_OUT' },
    { label: 'Unclassified', value: metrics.unclassifiedCount, tone: 'text-slate-300', filter: 'UNCLASSIFIED' },
    { label: 'Awaiting Analysis', value: metrics.awaitingAnalysisCount, tone: 'text-amber-400' },
  ];

  return (
    <section
      aria-label="Sophia AI Analyzer"
      className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden"
    >
      {/* Top Bar */}
      <div className="p-4 sm:p-5 border-b border-slate-800 bg-slate-950/60 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <Sparkles className="w-4 h-4 text-sky-400 shrink-0" />
            <h2 className="text-base font-bold text-white tracking-tight">
              Sophia AI Analyzer — SMS Swarm Intelligence
            </h2>
            <button
              type="button"
              onClick={() => { const next = !isCollapsed; setIsCollapsed(next); if (!next && !hasLoaded) { setHasLoaded(true); setLoading(true); void loadSummary(); } }}
              className="ml-1 p-1 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              title={isCollapsed ? 'Expand analyzer panel' : 'Collapse analyzer panel'}
             aria-label={isCollapsed ? 'Expand analyzer panel' : 'Collapse analyzer panel'}>
              {isCollapsed ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400 font-mono tabular-nums">
            <span>Last run: <strong className="text-slate-200 font-sans">{formatDateTime(metrics.lastAnalysisAt)}</strong></span>
            <span>Analyzed: <strong className="text-white">{metrics.totalAnalyzed}</strong>/{metrics.totalConversations}</span>
            <span>Pending: <strong className="text-amber-300">{metrics.pendingCount}</strong></span>
            <span>Failed: <strong className={metrics.failedCount > 0 ? 'text-rose-400' : 'text-slate-300'}>{metrics.failedCount}</strong></span>
            <span>New msgs awaiting: <strong className="text-sky-300">{metrics.newMessagesAwaitingCount}</strong></span>
          </div>
        </div>

        {/* Analyzer Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => handleRunAnalysis('historical')}
            disabled={Boolean(runningMode)}
            className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-50"
          >
            {runningMode === 'historical' ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <History className="w-3.5 h-3.5" />
            )}
            <span>Analyze All Historical Conversations</span>
          </button>

          <button
            type="button"
            onClick={() => handleRunAnalysis('new')}
            disabled={Boolean(runningMode)}
            className="px-3 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 text-xs font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-50"
          >
            {runningMode === 'new' ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            <span>Analyze New Messages</span>
            {metrics.awaitingAnalysisCount > 0 && (
              <span className="font-mono tabular-nums text-[11px] text-emerald-200">
                ({metrics.awaitingAnalysisCount})
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => handleRunAnalysis('selected')}
            disabled={Boolean(runningMode) || selectedKeys.size === 0}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-40"
          >
            {runningMode === 'selected' ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <RotateCw className="w-3.5 h-3.5" />
            )}
            <span>Re-analyze Selected ({selectedKeys.size})</span>
          </button>

          <button
            type="button"
            onClick={loadSummary}
            disabled={loading || Boolean(runningMode)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 hover:text-white text-xs font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50"
            title="Refresh persisted analysis counts from database without calling Gemini"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh Analysis</span>
          </button>
        </div>
      </div>

      {/* Feedback Banners */}
      {error && (
        <div className="px-4 py-2.5 bg-rose-950/50 border-b border-rose-500/30 text-rose-300 text-xs flex items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </span>
          <button type="button" onClick={() => setError(null)} className="text-rose-300 hover:text-white" aria-label="Close">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {lastRunReport && (
        <div className="px-4 py-2 bg-slate-950/80 border-b border-slate-800 text-xs text-slate-300 flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
          <span>
            Run complete: <strong className="text-emerald-400">{lastRunReport.processedCount}</strong> analyzed •{' '}
            <strong className="text-slate-200">{lastRunReport.skippedUnchangedCount}</strong> unchanged skipped (0 AI calls) •{' '}
            <strong className={lastRunReport.failedCount > 0 ? 'text-rose-400' : 'text-slate-400'}>
              {lastRunReport.failedCount}
            </strong>{' '}
            failed
          </span>
          <button
            type="button"
            onClick={() => setLastRunReport(null)}
            className="text-slate-500 hover:text-slate-300 font-sans text-[11px]"
          >
            Dismiss
          </button>
        </div>
      )}

      {!isCollapsed && (
        <div className="p-4 sm:p-5 space-y-5">
          {/* 11-Metric Dashboard Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-11 gap-2.5">
            {metricTiles.map((tile) => {
              const isActive = tile.filter && activeFilter === tile.filter;
              const Tag = tile.filter ? 'button' : 'div';
              return (
                <Tag
                  key={tile.label}
                  {...(tile.filter
                    ? {
                        type: 'button' as const,
                        onClick: () => {
                          setActiveFilter(tile.filter!);
                          setShowLimit(8);
                        },
                      }
                    : {})}
                  className={`text-left rounded-lg border p-2.5 transition-colors ${
                    isActive
                      ? 'bg-sky-950/40 border-sky-500/60'
                      : 'bg-slate-950/60 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div className="text-[10px] font-medium text-slate-400 truncate" title={tile.label}>
                    {tile.label}
                  </div>
                  <div className={`text-lg font-bold font-mono tabular-nums mt-0.5 ${tile.tone}`}>
                    {tile.value}
                  </div>
                </Tag>
              );
            })}
          </div>

          {/* Filter & Search Bar */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pt-1">
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {FILTER_OPTIONS.map((opt) => {
                const count = filterCounts[opt.id] ?? 0;
                const active = activeFilter === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setActiveFilter(opt.id);
                      setShowLimit(8);
                    }}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap border transition-colors flex items-center gap-1.5 ${
                      active
                        ? 'bg-sky-600 border-sky-500 text-white'
                        : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:text-white hover:border-slate-700'
                    }`}
                  >
                    <span>{opt.label}</span>
                    <span
                      className={`font-mono tabular-nums text-[10px] ${
                        active ? 'text-sky-100' : 'text-slate-500'
                      }`}
                    >
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {visibleConversations.length > 0 && (
                <button
                  type="button"
                  onClick={toggleSelectAllVisible}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 text-xs font-medium flex items-center gap-1.5"
                >
                  {visibleConversations.every((c) => selectedKeys.has(c.conversationKey)) ? (
                    <CheckSquare className="w-3.5 h-3.5 text-sky-400" />
                  ) : (
                    <Square className="w-3.5 h-3.5 text-slate-400" />
                  )}
                  <span>Select Visible</span>
                </button>
              )}

              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setShowLimit(8);
                  }}
                  placeholder="Search all SMS, phone, text..."
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500"
                 aria-label="Search all SMS, phone, text"/>
              </div>
            </div>
          </div>

          {searchQuery.trim() && (
            <div className="px-3 py-1.5 rounded-lg bg-sky-950/40 border border-sky-500/30 text-[11px] text-sky-200 flex items-center justify-between gap-2">
              <span>
                Searching across all <strong className="text-white">{conversations.length}</strong> conversations —{' '}
                <strong className="text-sky-300">{filteredConversations.length}</strong> match{filteredConversations.length === 1 ? '' : 'es'}
              </span>
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="text-sky-300 hover:text-white font-semibold"
              >
                Clear search
              </button>
            </div>
          )}

          {/* Sophia's Potential Leads & Analyzed Conversations */}
          {loading && !overview ? (
            <div className="p-8 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
              <RefreshCw className="w-4 h-4 animate-spin text-sky-400" />
              <span>Loading persisted Sophia SMS intelligence...</span>
            </div>
          ) : filteredConversations.length === 0 ? (
            <div className="p-8 text-center border border-dashed border-slate-800 rounded-xl bg-slate-950/40">
              <p className="text-sm font-semibold text-slate-300">
                {conversations.length === 0
                  ? 'No SMS conversations found yet'
                  : metrics.totalAnalyzed === 0 && metrics.awaitingAnalysisCount > 0
                  ? `${metrics.awaitingAnalysisCount} conversation(s) awaiting initial Sophia analysis`
                  : 'No analyzed conversations match this filter'}
              </p>
              <p className="text-xs text-slate-400 mt-1">
                {metrics.awaitingAnalysisCount > 0
                  ? 'Click "Analyze All Historical Conversations" or "Analyze New Messages" above to classify prospects and score buying intent.'
                  : 'Switch filter tabs or clear your search query to inspect other conversations.'}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {visibleConversations.map((item) => {
                const matchedLead = resolveMatchedLead(item);
                const isSelected = selectedKeys.has(item.conversationKey);
                const isSuppressed =
                  item.category === 'Opted Out' ||
                  item.category === 'Wrong Number' ||
                  Boolean(item.doNotContact);

                return (
                  <div
                    key={item.conversationKey}
                    className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3 hover:border-slate-700 transition-colors"
                  >
                    {/* Card Header */}
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <button
                          type="button"
                          onClick={() => toggleSelection(item.conversationKey)}
                          className="mt-0.5 text-slate-400 hover:text-sky-400 shrink-0"
                          aria-label={`Select ${item.businessName}`}
                        >
                          {isSelected ? (
                            <CheckSquare className="w-4 h-4 text-sky-400" />
                          ) : (
                            <Square className="w-4 h-4" />
                          )}
                        </button>

                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-white truncate">
                              {item.businessName}
                            </span>
                            <span className="text-xs font-mono text-slate-400">
                              {item.phone}
                            </span>
                            {item.isLinkedToLead ? (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-800 text-slate-300 border border-slate-700">
                                <UserCheck className="w-3 h-3 text-emerald-400" />
                                CRM Lead
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-950/40 text-amber-300 border border-amber-500/30">
                                <UserX className="w-3 h-3" />
                                Unknown Number
                              </span>
                            )}
                            {item.needsReanalysis && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                                {item.processingStatus === 'FAILED' ? 'Failed — Retry Needed' : 'New Message Pending'}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            <span
                              className={`px-2 py-0.5 rounded font-semibold border ${getCategoryStyle(
                                item.category
                              )}`}
                            >
                              {item.category}
                            </span>
                            <span className="text-slate-400">
                              Intent: <strong className="text-slate-200">{item.buyingIntent}</strong>
                            </span>
                            <span className="text-slate-600">•</span>
                            <span className="text-slate-400">
                              Sentiment: <strong className="text-slate-200">{item.sentiment}</strong>
                            </span>
                            <span className="text-slate-600">•</span>
                            <span className="text-slate-400">
                              Service: <strong className="text-sky-300">{item.identifiedServiceOpportunity}</strong>
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Score Badge */}
                      <div
                        className={`shrink-0 px-3 py-1.5 rounded-lg border text-right font-mono tabular-nums ${getScoreBadgeClasses(
                          item.leadPotentialScore,
                          item.category
                        )}`}
                      >
                        <div className="text-base font-bold leading-none">
                          {item.leadPotentialScore}/100
                        </div>
                        <div className="text-[10px] font-sans font-semibold mt-0.5 opacity-90">
                          {item.scoreTier}
                        </div>
                      </div>
                    </div>

                    {/* Evidence & Reasoning Grid */}
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
                      <div className="rounded-lg bg-slate-900/90 border border-slate-800 p-3 space-y-1.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                          Latest Incoming Message & Reason
                        </div>
                        {item.latestIncomingMessage ? (
                          <p className="text-slate-100 italic">
                            "{item.latestIncomingMessage}"
                          </p>
                        ) : (
                          <p className="text-slate-500 italic">No incoming message yet.</p>
                        )}
                        <p className="text-slate-300 leading-relaxed">{item.reasonSummary}</p>
                      </div>

                      <div className="rounded-lg bg-slate-900/90 border border-slate-800 p-3 space-y-1.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                          Recommended Next Action & Draft
                        </div>
                        <p className="text-slate-200 font-medium">{item.recommendedNextAction}</p>
                        {item.suggestedFollowUpMessage && !isSuppressed ? (
                          <p className="text-sky-300/90 bg-slate-950/70 border border-slate-800 rounded p-2 text-[11px]">
                            Suggested Reply: "{item.suggestedFollowUpMessage}"
                          </p>
                        ) : item.category === 'Opted Out' ? (
                          <p className="text-rose-300 text-[11px] flex items-center gap-1.5">
                            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                            <span>Opt-out enforced. Outreach permanently suppressed.</span>
                          </p>
                        ) : null}
                      </div>
                    </div>

                    {/* Card Actions */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                        {item.totalMessageCount} msgs • Analyzed: {formatDateTime(item.lastAnalyzedAt)}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleOpenDetails(item)}
                          className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-semibold flex items-center gap-1.5 transition-colors"
                        >
                          <Eye className="w-3 h-3" />
                          <span>View Analysis Details</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => onOpenConversation(item, matchedLead)}
                          className="px-2.5 py-1 rounded-lg bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/35 text-sky-300 text-[11px] font-semibold flex items-center gap-1.5 transition-colors"
                        >
                          <MessageSquare className="w-3 h-3" />
                          <span>Open SMS Conversation</span>
                        </button>

                        {matchedLead && (
                          <button
                            type="button"
                            onClick={() => onSelectLead(matchedLead)}
                            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-semibold flex items-center gap-1.5 transition-colors"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>Lead CRM</span>
                          </button>
                        )}

                        {item.suggestedFollowUpMessage && !isSuppressed && (
                          <button
                            type="button"
                            onClick={() => onUseSuggestedReply(item, matchedLead)}
                            className="px-2.5 py-1 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/35 text-emerald-300 text-[11px] font-semibold flex items-center gap-1.5 transition-colors"
                            title="Opens composer with Sophia's draft (never auto-sends)"
                          >
                            <Send className="w-3 h-3" />
                            <span>Use Reply Draft</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}

              {filteredConversations.length > showLimit && (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    onClick={() => setShowLimit((n) => n + 15)}
                    className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200"
                  >
                    Show More ({filteredConversations.length - showLimit} remaining)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Analysis Details Modal */}
      {detailKey && detailData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm">
          <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl overflow-hidden">
            <div className="p-4 sm:p-5 border-b border-slate-800 bg-slate-950/70 flex items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-base font-bold text-white">{detailData.businessName}</h3>
                  <span
                    className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${getCategoryStyle(
                      detailData.category
                    )}`}
                  >
                    {detailData.category}
                  </span>
                  <span className="text-xs font-mono text-sky-300 font-bold tabular-nums">
                    Score: {detailData.leadPotentialScore}/100 ({detailData.scoreTier})
                  </span>
                </div>
                <p className="text-xs text-slate-400 font-mono mt-1">
                  {detailData.phone} • Version {detailData.analysisVersion} • Last analyzed: {formatDateTime(detailData.lastAnalyzedAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setDetailKey(null);
                  setDetailData(null);
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
               aria-label="Close">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-1">
                  <div className="text-[10px] font-semibold uppercase text-slate-400">
                    Buying Intent & Sentiment
                  </div>
                  <div className="text-slate-100 font-semibold">{detailData.buyingIntent}</div>
                  <div className="text-slate-400">Sentiment: {detailData.sentiment}</div>
                </div>
                <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-1">
                  <div className="text-[10px] font-semibold uppercase text-slate-400">
                    Identified Service Opportunity
                  </div>
                  <div className="text-sky-300 font-semibold">
                    {detailData.identifiedServiceOpportunity}
                  </div>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-1.5">
                <div className="text-[10px] font-semibold uppercase text-slate-400">
                  Reason & Evidence from Messages
                </div>
                <p className="text-slate-200 leading-relaxed">{detailData.reasonSummary}</p>
                {detailData.evidenceMessages.length > 0 && (
                  <ul className="space-y-1 pt-1">
                    {detailData.evidenceMessages.map((ev, i) => (
                      <li
                        key={i}
                        className="text-slate-300 bg-slate-900 border border-slate-800 rounded px-2.5 py-1.5 italic"
                      >
                        "{ev}"
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-1.5">
                <div className="text-[10px] font-semibold uppercase text-slate-400">
                  Recommended Next Action & Draft Follow-Up
                </div>
                <p className="text-slate-100 font-medium">{detailData.recommendedNextAction}</p>
                {detailData.suggestedFollowUpMessage && !detailData.doNotContact && (
                  <p className="text-sky-300 bg-slate-900 border border-slate-800 rounded p-2.5">
                    {detailData.suggestedFollowUpMessage}
                  </p>
                )}
              </div>

              <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2">
                <div className="text-[10px] font-semibold uppercase text-slate-400 flex items-center justify-between">
                  <span>Complete Chronological Conversation</span>
                  {detailLoading && <RefreshCw className="w-3 h-3 animate-spin text-sky-400" />}
                </div>
                <div className="space-y-2 max-h-60 overflow-y-auto">
                  {(detailData.messages || []).map((m, idx) => (
                    <div
                      key={`${m.id}-${idx}`}
                      className={`p-2.5 rounded-lg border text-xs ${
                        m.direction === 'INBOUND'
                          ? 'bg-slate-800/90 border-slate-700 text-slate-100'
                          : 'bg-sky-950/30 border-sky-500/25 text-slate-200'
                      }`}
                    >
                      <div className="flex items-center justify-between text-[10px] text-slate-400 mb-1">
                        <span className="font-semibold flex items-center gap-1">
                          {m.direction === 'INBOUND' ? (
                            <ArrowDownLeft className="w-3 h-3 text-sky-400" />
                          ) : (
                            <ArrowUpRight className="w-3 h-3 text-emerald-400" />
                          )}
                          {m.direction}
                        </span>
                        <span className="font-mono">{formatDateTime(m.timestamp)}</span>
                      </div>
                      <p className="whitespace-pre-wrap">{m.content}</p>
                    </div>
                  ))}
                  {(!detailData.messages || detailData.messages.length === 0) && !detailLoading && (
                    <p className="text-slate-500 italic">No transcript messages loaded.</p>
                  )}
                </div>
              </div>
            </div>

            <div className="p-4 border-t border-slate-800 bg-slate-950/70 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => handleRunAnalysis('selected', [detailData.conversationKey])}
                disabled={Boolean(runningMode)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
              >
                <RotateCw className={`w-3.5 h-3.5 ${runningMode === 'selected' ? 'animate-spin' : ''}`} />
                <span>Re-analyze Conversation</span>
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const matchedLead = resolveMatchedLead(detailData);
                    onOpenConversation(detailData, matchedLead);
                    setDetailKey(null);
                    setDetailData(null);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold flex items-center gap-1.5"
                >
                  <MessageSquare className="w-3.5 h-3.5" />
                  <span>Open SMS Conversation</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDetailKey(null);
                    setDetailData(null);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
