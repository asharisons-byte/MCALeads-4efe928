import React, { useEffect, useRef, useState, useMemo, useCallback } from 'react';
import { Lead, SMSMessage } from '../types';
import { SearchSuggestions } from './SearchSuggestions';
import { ChevronDown, MessageSquare } from 'lucide-react';
import {
  fetchUnreadSMSMessages,
  getCachedSMSMessages,
  markSingleSMSMessageAsRead,
  sortSMSMessages,
  getLatestSMSMessageTimestampMs,
} from '../services/messagingService';
import { formatMmsPreviewText } from '../utils/smsMedia';

interface HeaderProps {
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onOpenSophia: () => void;
  searchResults: Lead[];
  onSelectLead: (lead: Lead) => void;
  notificationsCount: number;
  filters: { stages: string[], locations: string[] };
  onFilterChange: (filters: { stages: string[], locations: string[] }) => void;
  leads: Lead[];
  onOpenSmsConversation?: (msg: SMSMessage) => void;
}

function filterUnreadInboundSms(messages: SMSMessage[]): SMSMessage[] {
  const seen = new Set<string>();
  const unread: SMSMessage[] = [];
  for (const m of sortSMSMessages(messages, { prioritizeUnread: false })) {
    if (String(m.direction || '').toUpperCase() !== 'INBOUND') continue;
    if (m.read_at || m.is_read) continue;
    const key = typeof m.db_id === 'number' ? `db:${m.db_id}` : `id:${m.sms_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unread.push(m);
  }
  return unread;
}

function formatRelativeSmsTime(msg: SMSMessage): string {
  const ms = getLatestSMSMessageTimestampMs(msg);
  if (!ms || !Number.isFinite(ms)) return 'Just now';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/**
 * Header — Stitch "TopBar" (executive-header).
 * Left: omnibox search with Ctrl K chip. Right: glowing "Ask Sophia" action + agency identity.
 */
export const Header: React.FC<HeaderProps> = ({
  searchQuery,
  onSearchChange,
  onOpenSophia,
  searchResults,
  onSelectLead,
  notificationsCount,
  filters,
  onFilterChange,
  leads,
  onOpenSmsConversation,
}) => {
  const [showSearchDropdown, setShowSearchDropdown] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);
  const [unreadSms, setUnreadSms] = useState<SMSMessage[]>([]);
  const [showSmsDropdown, setShowSmsDropdown] = useState(false);
  const [isStageOpen, setIsStageOpen] = useState(false);
  const [isLocationOpen, setIsLocationOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Escape closes any open header dropdown (MCA-055 keyboard parity)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setShowSearchDropdown(false);
      setShowNotifications(false);
      setShowSmsDropdown(false);
      setIsStageOpen(false);
      setIsLocationOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Close dropdowns when clicking outside
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setShowSearchDropdown(false);
        setShowNotifications(false);
        setShowSmsDropdown(false);
        setIsStageOpen(false);
        setIsLocationOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  // Close SMS dropdown on outside click specifically around the SMS notification button/menu
  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowSmsDropdown(false);
        setShowNotifications(false);
      }
    }
    if (showSmsDropdown) document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [showSmsDropdown]);

  // Sync unread SMS badges via the single shared poller in messagingService.ts without duplicate network polling
  useEffect(() => {
    let cancelled = false;

    async function loadUnreadOnDemand() {
      try {
        const unread = await fetchUnreadSMSMessages();
        if (!cancelled) {
          setUnreadSms(filterUnreadInboundSms(unread));
        }
      } catch {
        // Ignore transient fetch errors
      }
    }

    const handleNewSmsNoop = () => {
      // Kept as a compatibility no-op event hook after SSE removal
    };

    const handleUnreadSync = (e: Event) => {
      if (cancelled) return;
      const detail = (e as CustomEvent)?.detail;
      if (Array.isArray(detail?.unreadMessages)) {
        setUnreadSms(filterUnreadInboundSms(detail.unreadMessages));
        return;
      }
      if (detail?.unreadByLead && typeof detail.unreadByLead === 'object') {
        const summaryValues = Object.values(detail.unreadByLead as Record<string, any>);
        if (summaryValues.length === 0 || Number(detail?.totalUnread || 0) === 0) {
          setUnreadSms([]);
          return;
        }
        const cachedUnread = filterUnreadInboundSms(getCachedSMSMessages());
        if (cachedUnread.length > 0) {
          setUnreadSms(cachedUnread);
          return;
        }
        const syntheticPreviews: SMSMessage[] = summaryValues.map((entry: any) => ({
          sms_id: `unread-${entry.leadId}-${entry.latestMessageId || 0}`,
          db_id: typeof entry.latestMessageId === 'number' && entry.latestMessageId > 0 ? entry.latestMessageId : undefined,
          lead_id: String(entry.leadId || ''),
          phone_number: '',
          phone_e164: '',
          direction: 'INBOUND',
          content: String(entry.latestMessage || ''),
          status: 'RECEIVED',
          segments_count: 1,
          character_count: String(entry.latestMessage || '').length,
          created_at: entry.latestAt || new Date().toISOString(),
          updated_at: entry.latestAt || new Date().toISOString(),
          is_read: false,
          read_at: null,
          is_unlinked: Boolean(entry.isUnlinked),
          metadata: entry.leadDbId !== undefined && entry.leadDbId !== null ? { leadDbId: entry.leadDbId } : undefined,
        }));
        setUnreadSms(filterUnreadInboundSms(syntheticPreviews));
      }
    };

    const handleCacheSync = () => {
      if (!cancelled) {
        const cached = getCachedSMSMessages();
        setUnreadSms(filterUnreadInboundSms(cached));
      }
    };

    const cachedInitial = getCachedSMSMessages();
    if (cachedInitial.length > 0) {
      setUnreadSms(filterUnreadInboundSms(cachedInitial));
    } else if (showSmsDropdown) {
      void loadUnreadOnDemand();
    }

    window.addEventListener('mca-new-sms', handleNewSmsNoop);
    window.addEventListener('mca-unread-sms-sync', handleUnreadSync);
    window.addEventListener('sms-messages-updated', handleCacheSync);
    window.addEventListener('sms-unread-changed', handleCacheSync);

    return () => {
      cancelled = true;
      window.removeEventListener('mca-new-sms', handleNewSmsNoop);
      window.removeEventListener('mca-unread-sms-sync', handleUnreadSync);
      window.removeEventListener('sms-messages-updated', handleCacheSync);
      window.removeEventListener('sms-unread-changed', handleCacheSync);
    };
  }, []);

  useEffect(() => {
    if (unreadSms.length === 0) {
      setShowSmsDropdown(false);
    }
  }, [unreadSms.length]);

  const resolveBusinessLabel = useCallback(
    (msg: SMSMessage): string => {
      if (msg.business_name) return msg.business_name;
      const byLeadId = msg.lead_id
        ? leads.find((l) => String(l.lead_id) === String(msg.lead_id))
        : undefined;
      if (byLeadId?.business_name) return byLeadId.business_name;
      const byDbId =
        msg.metadata?.leadDbId !== undefined
          ? leads.find((l) => l.id !== undefined && String(l.id) === String(msg.metadata?.leadDbId))
          : undefined;
      if (byDbId?.business_name) return byDbId.business_name;
      return msg.phone_number || msg.phone_e164 || msg.raw_phone || 'Unknown contact';
    },
    [leads]
  );

  const handleSmsClick = useCallback(
    async (msg: SMSMessage) => {
      setUnreadSms((prev) =>
        prev.filter((m) =>
          typeof msg.db_id === 'number' ? m.db_id !== msg.db_id : m.sms_id !== msg.sms_id
        )
      );
      setShowSmsDropdown(false);

      await markSingleSMSMessageAsRead(msg);
      onOpenSmsConversation?.(msg);
    },
    [onOpenSmsConversation]
  );

  const allStages = useMemo(() => Array.from(new Set(leads.map(l => l.pipeline_stage || 'Unknown'))).sort(), [leads]);
  const allLocations = useMemo(() => Array.from(new Set(leads.map(l => l.city || 'Unknown'))).sort(), [leads]);

  return (
    <header
      id="mca-top-header"
      ref={wrapRef}
      className="min-h-14 border-b border-mca-border bg-mca-surface/80 backdrop-blur px-3 sm:px-6 py-2 sm:py-0 flex items-center justify-between gap-2 z-20 flex-shrink-0 sticky top-0"
      data-purpose="executive-header"
    >
      {/* Left: Omnibox Search + Filters */}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <div className="relative w-full min-w-0 sm:w-96">
          <i aria-hidden="true" className="fa-solid fa-magnifying-glass absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-500 text-xs"></i>
          <label htmlFor="global-search-input" className="sr-only">Search leads</label>
          <input
            id="global-search-input"
            type="text"
            value={searchQuery}
            onChange={(e) => {
              onSearchChange(e.target.value);
              setShowSearchDropdown(e.target.value.trim().length > 0);
            }}
            onFocus={() => {
              if (searchQuery.trim().length > 0) setShowSearchDropdown(true);
            }}
            placeholder="Search business, phone, email, niche, GMB... [Ctrl+K]"
            aria-label="Search leads"
            className="min-h-[44px] sm:min-h-0 w-full bg-mca-void/80 border border-mca-border rounded-lg pl-9 pr-14 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500 transition"/>
          {searchQuery ? (
            <button
              onClick={() => {
                onSearchChange('');
                setShowSearchDropdown(false);
              }}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-white text-xs"
              aria-label="Clear search"
            >
              <i className="fa-solid fa-xmark"></i>
            </button>
          ) : (
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] font-mono text-slate-500 border border-slate-700/60 px-1.5 py-0.5 rounded pointer-events-none">
              Ctrl K
            </span>
          )}

          {/* Global Search Results Dropdown */}
          {showSearchDropdown && (
            <div className="hud-search-results absolute top-full left-0 z-50 w-full max-h-80 overflow-y-auto p-2">
              <div className="text-[10px] font-mono uppercase tracking-wider text-slate-500 font-semibold px-2 py-1">
                Matching CRM Leads ({searchResults.length})
              </div>
              <SearchSuggestions
                searchResults={searchResults}
                searchQuery={searchQuery}
                onSelectLead={onSelectLead}
                onClose={() => setShowSearchDropdown(false)}
              />
            </div>
          )}
        </div>
        
        {/* Filter Dropdowns */}
        <div className="hidden gap-2 lg:flex">
          <div className="relative">
            <button
              type="button"
              aria-expanded={isStageOpen}
              aria-haspopup="true"
              onClick={() => { setIsStageOpen(!isStageOpen); setIsLocationOpen(false); }} 
              className="bg-mca-void/80 border border-mca-border rounded-lg px-3 py-1.5 text-[11px] min-w-[100px] text-left flex justify-between items-center text-slate-200"
            >
              <span>Stage ({filters.stages.length || 'All'})</span>
              <ChevronDown className="w-3 h-3" />
            </button>
            {isStageOpen && (
              <div className="absolute top-full left-0 mt-1 bg-slate-900 border border-slate-700 rounded shadow-lg z-50 p-2 min-w-[180px] max-h-60 overflow-y-auto">
                {allStages.map(stage => (
                  <label key={stage} className="flex items-center gap-2 py-1 text-[11px] cursor-pointer hover:text-white">
                    <input 
                      type="checkbox" 
                      checked={filters.stages.includes(stage)} 
                      onChange={() => onFilterChange({ ...filters, stages: filters.stages.includes(stage) ? filters.stages.filter(s => s !== stage) : [...filters.stages, stage] })}
                      className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                    />
                    {stage}
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="relative">
            <button
              type="button"
              aria-expanded={isLocationOpen}
              aria-haspopup="true"
              onClick={() => { setIsLocationOpen(!isLocationOpen); setIsStageOpen(false); }}
              className="bg-mca-void/80 border border-mca-border rounded-lg px-3 py-1.5 text-[11px] min-w-[100px] text-left flex justify-between items-center text-slate-200"
            >
              <span>Location ({filters.locations.length || 'All'})</span>
              <ChevronDown className="w-3 h-3" />
            </button>
            {isLocationOpen && (
              <div className="absolute top-full left-0 mt-1 bg-slate-900 border border-slate-700 rounded shadow-lg z-50 p-2 min-w-[180px] max-h-60 overflow-y-auto">
                {allLocations.map(loc => (
                  <label key={loc} className="flex items-center gap-2 py-1 text-[11px] cursor-pointer hover:text-white">
                    <input 
                      type="checkbox" 
                      checked={filters.locations.includes(loc)} 
                      onChange={() => onFilterChange({ ...filters, locations: filters.locations.includes(loc) ? filters.locations.filter(l => l !== loc) : [...filters.locations, loc] })}
                      className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                    />
                    {loc}
                  </label>
                ))}
              </div>
            )}
          </div>
          <button onClick={() => onFilterChange({ stages: [], locations: [] })} className="text-[11px] text-slate-400 hover:text-white">Clear</button>
        </div>
      </div>

      {/* Right: Sophia AI Action & User Indicator */}
      <div className="flex items-center gap-4">
        <button
          id="header-btn-sophia"
          onClick={onOpenSophia}
          aria-label="Ask Sophia"
          className="mca-touch relative px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-purple-700 via-indigo-600 to-purple-600 hover:from-purple-600 hover:to-indigo-500 text-white text-xs font-semibold flex items-center gap-2 shadow-neon-purple transition transform active:scale-95 border border-purple-400/40"
        >
          <i className="fa-solid fa-wand-magic-sparkles text-cyan-300"></i>
          <span className="hidden sm:inline">Ask Sophia</span>
          <span className="w-2 h-2 rounded-full bg-mca-neonGreen animate-ping"></span>
        </button>

        {/* Notifications / Smart SMS Notification Bell */}
        <div className="relative" ref={dropdownRef}>
          {unreadSms.length > 0 ? (
            <>
              <button
                id="header-btn-sms-notifications"
                type="button"
                onClick={() => {
                  setShowNotifications(false);
                  setShowSmsDropdown((v) => !v);
                }}
                className="relative flex h-11 w-11 sm:h-8 sm:w-8 rounded-lg bg-mca-card hover:bg-mca-hover border border-blue-500/30 text-blue-400 hover:text-blue-300 flex items-center justify-center transition"
                aria-label={`${unreadSms.length} unread SMS messages`}
                aria-expanded={showSmsDropdown}
                aria-haspopup="true"
                title={`${unreadSms.length} unread SMS message${unreadSms.length === 1 ? '' : 's'}`}
              >
                <MessageSquare className="w-4 h-4 text-blue-400" />
                <span className="absolute -top-1.5 -right-1.5 bg-red-500 text-white text-[10px] font-bold rounded-full min-w-[18px] h-[18px] flex items-center justify-center px-1 leading-none shadow-sm">
                  {unreadSms.length > 99 ? '99+' : unreadSms.length}
                </span>
              </button>

              {showSmsDropdown && (
                <div
                  id="header-sms-notifications-dropdown"
                  className="absolute right-0 mt-2 w-80 bg-slate-900 border border-slate-700/80 rounded-xl shadow-2xl z-50 max-h-96 overflow-y-auto"
                >
                  <div className="px-4 py-2.5 border-b border-slate-800 flex items-center justify-between sticky top-0 bg-slate-900/95 backdrop-blur z-10">
                    <div className="flex items-center gap-2">
                      <MessageSquare className="w-3.5 h-3.5 text-blue-400" />
                      <span className="text-xs font-semibold text-white">Unread SMS Messages</span>
                    </div>
                    <span role="status" className="text-[11px] font-mono font-bold text-rose-400">
                      {unreadSms.length} unread
                    </span>
                  </div>

                  <div className="divide-y divide-slate-800/80">
                    {unreadSms.slice(0, 10).map((msg) => {
                      const businessLabel = resolveBusinessLabel(msg);
                      const timeLabel = formatRelativeSmsTime(msg);
                      const isUnlinked = Boolean(
                        msg.is_unlinked ||
                          !msg.lead_id ||
                          String(msg.lead_id).startsWith('unlinked:')
                      );
                      return (
                        <button
                          key={typeof msg.db_id === 'number' ? `db-${msg.db_id}` : msg.sms_id}
                          type="button"
                          onClick={() => void handleSmsClick(msg)}
                          className="w-full text-left px-4 py-3 hover:bg-slate-800/70 transition flex items-start gap-3"
                        >
                          <span className="mt-1.5 w-2 h-2 rounded-full bg-blue-400 shrink-0" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="flex items-center gap-1.5 min-w-0">
                                <span className="text-xs font-semibold text-white truncate">
                                  {businessLabel}
                                </span>
                                {isUnlinked && (
                                  <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30 shrink-0">
                                    Unknown
                                  </span>
                                )}
                              </span>
                              <span className="text-[10px] font-mono text-slate-400 shrink-0">
                                {timeLabel}
                              </span>
                            </div>
                            <p className="text-xs text-slate-300 line-clamp-2 mt-0.5 leading-snug">
                              {msg.content && msg.content.trim()
                                ? msg.content
                                : formatMmsPreviewText('', msg.media_urls) || '(Empty message)'}
                            </p>
                            {msg.phone_number && msg.phone_number !== businessLabel && (
                              <span className="text-[10px] font-mono text-slate-500 mt-1 block">
                                {msg.phone_number}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {unreadSms.length > 10 && (
                    <div className="px-4 py-2 border-t border-slate-800 text-[11px] text-center text-slate-400 bg-slate-900/90">
                      +{unreadSms.length - 10} more unread message{unreadSms.length - 10 === 1 ? '' : 's'}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <button
                id="header-btn-notifications"
                onClick={() => setShowNotifications((v) => !v)}
                className="relative flex h-11 w-11 sm:h-8 sm:w-8 rounded-lg bg-mca-card hover:bg-mca-hover border border-white/10 text-slate-400 hover:text-white flex items-center justify-center transition"
                aria-label="Notifications"
                aria-expanded={showNotifications}
                aria-haspopup="true"
              >
                <i className="fa-regular fa-bell text-xs"></i>
                {notificationsCount > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-mca-neonGreen ring-2 ring-mca-surface"></span>
                )}
              </button>

              {showNotifications && (
                <div className="hud-search-results absolute right-0 top-full z-50 w-80 p-3">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b border-mca-border">
                    <span className="text-[11px] font-mono font-bold text-white uppercase tracking-wider">
                      Lead Intelligence Feed
                    </span>
                    <span className="text-[10px] font-mono text-mca-neonGreen flex items-center gap-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-mca-neonGreen animate-pulse"></span>
                      System Active
                    </span>
                  </div>
                  <div className="p-3 rounded-lg border border-dashed border-slate-700 text-center text-[11px] text-slate-400">
                    No notifications yet. Real lead alerts will appear here.
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="h-4 w-px bg-mca-border"></div>

        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-full bg-slate-800 border border-mca-border flex items-center justify-center font-mono text-xs font-bold text-cyan-400">
            MC
          </div>
          <div className="text-right hidden sm:block">
            <div className="text-xs font-bold text-white leading-none">Marketing Charm</div>
            <div className="text-[10px] font-mono text-slate-400">Sophia • AI Sales Rep</div>
          </div>
        </div>
      </div>
    </header>
  );
};
