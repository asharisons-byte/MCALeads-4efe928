import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  X,
  Check,
  Search,
  Filter,
  Flame,
  Star,
  Calendar,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import { Lead, PipelineStage, ActivityEvent } from '../types';
import {
  ColumnFilters,
  SerialNoFilter,
  BusinessFilter,
  LocationFilter,
  ContactFilter,
  GmbFilter,
  WebsiteFilter,
  GapsFilter,
  OpportunityFilter,
  ScoreFilter,
  RetainerFilter,
  StageFilter,
  AssignedToFilter,
  FirstConnectionFilter,
  LeadAddedFilter,
  hasActiveColumnFilter,
} from '../types/tableFilters';

interface TableHeaderFilterPopoverProps {
  columnKey: keyof ColumnFilters;
  title: string;
  isOpen: boolean;
  onClose: () => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  filters: ColumnFilters;
  onApply: (key: keyof ColumnFilters, value: any) => void;
  onClear: (key: keyof ColumnFilters) => void;
  leads: Lead[];
  activities?: ActivityEvent[];
}

const ALL_STAGES: PipelineStage[] = [
  'New Lead',
  'Contacted',
  'Audit Sent',
  'Proposal Sent',
  'Won',
  'Retainer',
  'Fail SMS',
  'Archived',
];

const GMB_STATUSES = [
  'Established',
  'Thin GMB',
  'Unclaimed',
  'No GMB',
  'Needs Optimization',
];

const WEBSITE_STATUSES = [
  'Active',
  'No Website',
  'Slow / Unreachable Server',
  'Needs Redesign',
];

export const TableHeaderFilterPopover: React.FC<TableHeaderFilterPopoverProps> = ({
  columnKey,
  title,
  isOpen,
  onClose,
  triggerRef,
  filters,
  onApply,
  onClear,
  leads,
}) => {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  // Local draft state for editing before clicking Apply
  const [draftFilters, setDraftFilters] = useState<ColumnFilters>({ ...filters });

  // Update coords when opening
  useEffect(() => {
    if (isOpen && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      const popoverWidth = 310;
      let left = rect.left;
      if (left + popoverWidth > window.innerWidth - 16) {
        left = window.innerWidth - popoverWidth - 16;
      }
      if (left < 16) left = 16;

      let top = rect.bottom + 6;
      // If bottom goes off-screen, show above trigger
      if (top + 380 > window.innerHeight && rect.top > 400) {
        top = Math.max(16, rect.top - 390);
      }

      setCoords({ top, left });
      setDraftFilters({ ...filters });
    }
  }, [isOpen, triggerRef, filters]);

  // Click outside and Escape key handler
  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target as Node)
      ) {
        onClose();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose, triggerRef]);

  // Unique lists from data for options
  const uniqueCities = useMemo(() => {
    const counts = new Map<string, number>();
    leads.forEach((l) => {
      const c = l.city?.trim() || 'Unknown';
      counts.set(c, (counts.get(c) || 0) + 1);
    });
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name, count }));
  }, [leads]);

  const uniqueGaps = useMemo(() => {
    const counts = new Map<string, number>();
    leads.forEach((l) => {
      const gaps = l.gaps || l.marketing_gaps || [];
      gaps.forEach((g) => {
        if (!g?.trim()) return;
        counts.set(g.trim(), (counts.get(g.trim()) || 0) + 1);
      });
    });
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name, count }));
  }, [leads]);

  const uniqueServices = useMemo(() => {
    const counts = new Map<string, number>();
    leads.forEach((l) => {
      if (l.recommended_service?.trim()) {
        const s = l.recommended_service.trim();
        counts.set(s, (counts.get(s) || 0) + 1);
      }
    });
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name, count }));
  }, [leads]);

  const uniqueOwners = useMemo(() => {
    const counts = new Map<string, number>();
    leads.forEach((l) => {
      const o = l.owner?.trim() || 'Unassigned';
      counts.set(o, (counts.get(o) || 0) + 1);
    });
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name, count }));
  }, [leads]);

  if (!isOpen) return null;

  const handleApplyCurrent = () => {
    onApply(columnKey, draftFilters[columnKey]);
    onClose();
  };

  const handleClearCurrent = () => {
    onClear(columnKey);
    onClose();
  };

  // Render individual column content
  const renderContent = () => {
    switch (columnKey) {
      case 'serialNo': {
        const curr: SerialNoFilter = draftFilters.serialNo || { operator: 'contains', value: '' };
        return (
          <div className="space-y-3">
            <div className="flex rounded-md bg-slate-950 p-0.5 border border-slate-800 text-[11px]">
              <button
                type="button"
                onClick={() =>
                  setDraftFilters({
                    ...draftFilters,
                    serialNo: { ...curr, operator: 'contains' },
                  })
                }
                className={`flex-1 py-1 rounded text-center font-medium transition-colors ${
                  curr.operator === 'contains'
                    ? 'bg-indigo-600 text-white font-bold'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Contains
              </button>
              <button
                type="button"
                onClick={() =>
                  setDraftFilters({
                    ...draftFilters,
                    serialNo: { ...curr, operator: 'equals' },
                  })
                }
                className={`flex-1 py-1 rounded text-center font-medium transition-colors ${
                  curr.operator === 'equals'
                    ? 'bg-indigo-600 text-white font-bold'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Exact (=)
              </button>
            </div>

            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">ID / Serial No:</label>
              <input
                type="text"
                autoFocus
                placeholder="e.g. 101 or MCA-01..."
                value={curr.value || ''}
                onChange={(e) =>
                  setDraftFilters({
                    ...draftFilters,
                    serialNo: { ...curr, value: e.target.value },
                  })
                }
                onKeyDown={(e) => e.key === 'Enter' && handleApplyCurrent()}
                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500 font-mono"
              />
            </div>
          </div>
        );
      }

      case 'business': {
        const curr: BusinessFilter = draftFilters.business || {
          operator: 'contains',
          value: '',
          hotOnly: false,
          searchAllFields: true,
        };
        const isSearchAll = curr.searchAllFields ?? true;

        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">Search Scope:</label>
              <div className="flex rounded-md bg-slate-950 p-0.5 border border-slate-800 text-[11px]">
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      business: { ...curr, searchAllFields: true },
                    })
                  }
                  className={`flex-1 py-1 rounded text-center font-medium transition-colors ${
                    isSearchAll
                      ? 'bg-indigo-600 text-white font-bold'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  All Lead Fields
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      business: { ...curr, searchAllFields: false },
                    })
                  }
                  className={`flex-1 py-1 rounded text-center font-medium transition-colors ${
                    !isSearchAll
                      ? 'bg-indigo-600 text-white font-bold'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Business Only
                </button>
              </div>
            </div>

            <div className="flex rounded-md bg-slate-950 p-0.5 border border-slate-800 text-[10px]">
              {(['contains', 'startsWith', 'equals'] as const).map((op) => (
                <button
                  key={op}
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      business: { ...curr, operator: op },
                    })
                  }
                  className={`flex-1 py-1 rounded text-center font-medium transition-colors ${
                    curr.operator === op
                      ? 'bg-indigo-600 text-white font-bold'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {op === 'startsWith' ? 'Starts with' : op === 'equals' ? 'Exact (=)' : 'Contains'}
                </button>
              ))}
            </div>

            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">
                {isSearchAll ? 'Search All Fields:' : 'Business Name:'}
              </label>
              <input
                type="text"
                autoFocus
                placeholder={
                  isSearchAll
                    ? 'Search name, contact, phone, email, website, city...'
                    : 'Search business name...'
                }
                value={curr.value || ''}
                onChange={(e) =>
                  setDraftFilters({
                    ...draftFilters,
                    business: { ...curr, value: e.target.value, searchAllFields: isSearchAll },
                  })
                }
                onKeyDown={(e) => e.key === 'Enter' && handleApplyCurrent()}
                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
              />
              {isSearchAll && (
                <span className="text-[10px] text-slate-500 block leading-tight">
                  Searches Business, Contact, Phone, Email, Website, Location &amp; Serial No.
                </span>
              )}
            </div>

            <label className="flex items-center gap-2 p-2 rounded bg-amber-950/20 border border-amber-600/30 text-xs text-amber-300 cursor-pointer hover:bg-amber-950/30">
              <input
                type="checkbox"
                checked={Boolean(curr.hotOnly)}
                onChange={(e) =>
                  setDraftFilters({
                    ...draftFilters,
                    business: { ...curr, hotOnly: e.target.checked },
                  })
                }
                className="rounded border-amber-500 text-amber-500 bg-slate-900 focus:ring-amber-400"
              />
              <span className="flex items-center gap-1 font-semibold">
                <Flame className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                Hot Targets Only
              </span>
            </label>
          </div>
        );
      }

      case 'location': {
        const curr: LocationFilter = draftFilters.location || { text: '', cities: [], operator: 'contains' };
        const selectedSet = new Set(curr.cities || []);

        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">Search City / State:</label>
              <div className="relative">
                <Search className="w-3 h-3 text-slate-500 absolute left-2.5 top-2.5" />
                <input
                  type="text"
                  placeholder="e.g. Austin, Texas, USA..."
                  value={curr.text || ''}
                  onChange={(e) =>
                    setDraftFilters({
                      ...draftFilters,
                      location: { ...curr, text: e.target.value },
                    })
                  }
                  onKeyDown={(e) => e.key === 'Enter' && handleApplyCurrent()}
                  className="w-full bg-slate-950 border border-slate-800 rounded pl-7 pr-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] text-slate-400">
                <span className="font-bold uppercase">Top Locations ({uniqueCities.length}):</span>
                {selectedSet.size > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setDraftFilters({
                        ...draftFilters,
                        location: { ...curr, cities: [] },
                      })
                    }
                    className="text-indigo-400 hover:underline"
                  >
                    Clear selection
                  </button>
                )}
              </div>
              <div className="max-h-40 overflow-y-auto space-y-1 p-1 bg-slate-950/70 border border-slate-800 rounded">
                {uniqueCities.slice(0, 15).map(({ name, count }) => {
                  const isChecked = selectedSet.has(name);
                  return (
                    <label
                      key={name}
                      className="flex items-center justify-between px-2 py-1 rounded text-xs text-slate-300 hover:bg-slate-800/80 cursor-pointer"
                    >
                      <span className="flex items-center gap-2 truncate">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={(e) => {
                            const next = new Set(selectedSet);
                            if (e.target.checked) next.add(name);
                            else next.delete(name);
                            setDraftFilters({
                              ...draftFilters,
                              location: { ...curr, cities: Array.from(next) },
                            });
                          }}
                          className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                        />
                        <span className="truncate">{name}</span>
                      </span>
                      <span className="text-[10px] font-mono text-slate-500">({count})</span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>
        );
      }

      case 'contact': {
        const curr: ContactFilter = draftFilters.contact || {
          text: '',
          operator: 'contains',
          hasPhone: null,
          hasEmail: null,
        };

        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">Search Name, Phone, Email:</label>
              <input
                type="text"
                autoFocus
                placeholder="Phone, contact name, email..."
                value={curr.text || ''}
                onChange={(e) =>
                  setDraftFilters({
                    ...draftFilters,
                    contact: { ...curr, text: e.target.value },
                  })
                }
                onKeyDown={(e) => e.key === 'Enter' && handleApplyCurrent()}
                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500 font-mono"
               aria-label="Phone, contact name, email"/>
            </div>

            <div className="space-y-2 pt-1 border-t border-slate-800">
              <div className="text-[10px] uppercase font-bold text-slate-400">Data Availability:</div>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      contact: {
                        ...curr,
                        hasPhone: curr.hasPhone === true ? null : true,
                      },
                    })
                  }
                  className={`px-2 py-1.5 rounded border text-center transition-colors ${
                    curr.hasPhone === true
                      ? 'bg-emerald-950/60 border-emerald-500 text-emerald-300 font-bold'
                      : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                  }`}
                >
                  Has Phone
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      contact: {
                        ...curr,
                        hasPhone: curr.hasPhone === false ? null : false,
                      },
                    })
                  }
                  className={`px-2 py-1.5 rounded border text-center transition-colors ${
                    curr.hasPhone === false
                      ? 'bg-rose-950/60 border-rose-500 text-rose-300 font-bold'
                      : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                  }`}
                >
                  No Phone
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      contact: {
                        ...curr,
                        hasEmail: curr.hasEmail === true ? null : true,
                      },
                    })
                  }
                  className={`px-2 py-1.5 rounded border text-center transition-colors ${
                    curr.hasEmail === true
                      ? 'bg-emerald-950/60 border-emerald-500 text-emerald-300 font-bold'
                      : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                  }`}
                >
                  Has Email
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      contact: {
                        ...curr,
                        hasEmail: curr.hasEmail === false ? null : false,
                      },
                    })
                  }
                  className={`px-2 py-1.5 rounded border text-center transition-colors ${
                    curr.hasEmail === false
                      ? 'bg-rose-950/60 border-rose-500 text-rose-300 font-bold'
                      : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                  }`}
                >
                  No Email
                </button>
              </div>
            </div>
          </div>
        );
      }

      case 'gmb': {
        const curr: GmbFilter = draftFilters.gmb || { statuses: [], minRating: null, minReviews: null };
        const selectedStatuses = new Set(curr.statuses || []);

        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">GMB Status:</label>
              <div className="space-y-1 bg-slate-950/70 border border-slate-800 rounded p-1.5">
                {GMB_STATUSES.map((status) => (
                  <label
                    key={status}
                    className="flex items-center gap-2 px-1.5 py-1 rounded text-xs text-slate-300 hover:bg-slate-800/80 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={selectedStatuses.has(status)}
                      onChange={(e) => {
                        const next = new Set(selectedStatuses);
                        if (e.target.checked) next.add(status);
                        else next.delete(status);
                        setDraftFilters({
                          ...draftFilters,
                          gmb: { ...curr, statuses: Array.from(next) },
                        });
                      }}
                      className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span
                      className={
                        status === 'No GMB'
                          ? 'text-rose-400 font-semibold'
                          : status === 'Thin GMB'
                          ? 'text-amber-400'
                          : 'text-emerald-400'
                      }
                    >
                      {status}
                    </span>
                  </label>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-800">
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Min Rating ★:</label>
                <select
                  value={curr.minRating ?? ''}
                  onChange={(e) =>
                    setDraftFilters({
                      ...draftFilters,
                      gmb: {
                        ...curr,
                        minRating: e.target.value ? Number(e.target.value) : null,
                      },
                    })
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1 text-xs text-white"
                >
                  <option value="">Any Rating</option>
                  <option value="4.5">★ 4.5+</option>
                  <option value="4.0">★ 4.0+</option>
                  <option value="3.5">★ 3.5+</option>
                  <option value="3.0">★ 3.0+</option>
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Min Reviews:</label>
                <input
                  type="number"
                  placeholder="e.g. 10"
                  value={curr.minReviews ?? ''}
                  onChange={(e) =>
                    setDraftFilters({
                      ...draftFilters,
                      gmb: {
                        ...curr,
                        minReviews: e.target.value ? Number(e.target.value) : null,
                      },
                    })
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1 text-xs text-white"
                />
              </div>
            </div>
          </div>
        );
      }

      case 'website': {
        const curr: WebsiteFilter = draftFilters.website || {
          statuses: [],
          hasWebsite: null,
          urlText: '',
        };
        const selectedStatuses = new Set(curr.statuses || []);

        return (
          <div className="space-y-3">
            <div className="flex rounded-md bg-slate-950 p-0.5 border border-slate-800 text-[11px]">
              <button
                type="button"
                onClick={() =>
                  setDraftFilters({
                    ...draftFilters,
                    website: { ...curr, hasWebsite: null },
                  })
                }
                className={`flex-1 py-1 rounded text-center font-medium ${
                  curr.hasWebsite === null
                    ? 'bg-indigo-600 text-white font-bold'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                All
              </button>
              <button
                type="button"
                onClick={() =>
                  setDraftFilters({
                    ...draftFilters,
                    website: { ...curr, hasWebsite: true },
                  })
                }
                className={`flex-1 py-1 rounded text-center font-medium ${
                  curr.hasWebsite === true
                    ? 'bg-emerald-600 text-white font-bold'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Has Website
              </button>
              <button
                type="button"
                onClick={() =>
                  setDraftFilters({
                    ...draftFilters,
                    website: { ...curr, hasWebsite: false },
                  })
                }
                className={`flex-1 py-1 rounded text-center font-medium ${
                  curr.hasWebsite === false
                    ? 'bg-rose-600 text-white font-bold'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                No Website
              </button>
            </div>

            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">Website Status:</label>
              <div className="space-y-1 bg-slate-950/70 border border-slate-800 rounded p-1.5">
                {WEBSITE_STATUSES.map((status) => (
                  <label
                    key={status}
                    className="flex items-center gap-2 px-1.5 py-1 rounded text-xs text-slate-300 hover:bg-slate-800/80 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={selectedStatuses.has(status)}
                      onChange={(e) => {
                        const next = new Set(selectedStatuses);
                        if (e.target.checked) next.add(status);
                        else next.delete(status);
                        setDraftFilters({
                          ...draftFilters,
                          website: { ...curr, statuses: Array.from(next) },
                        });
                      }}
                      className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span className={status === 'No Website' ? 'text-rose-400 font-semibold' : 'text-slate-200'}>
                      {status}
                    </span>
                  </label>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">URL Contains:</label>
              <input
                type="text"
                placeholder="e.g. .com or wordpress..."
                value={curr.urlText || ''}
                onChange={(e) =>
                  setDraftFilters({
                    ...draftFilters,
                    website: { ...curr, urlText: e.target.value },
                  })
                }
                onKeyDown={(e) => e.key === 'Enter' && handleApplyCurrent()}
                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>
        );
      }

      case 'gaps': {
        const curr: GapsFilter = draftFilters.gaps || { selectedGaps: [], text: '' };
        const selectedGaps = new Set(curr.selectedGaps || []);

        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">Search Marketing Gaps:</label>
              <input
                type="text"
                autoFocus
                placeholder="Search gap keyword..."
                value={curr.text || ''}
                onChange={(e) =>
                  setDraftFilters({
                    ...draftFilters,
                    gaps: { ...curr, text: e.target.value },
                  })
                }
                onKeyDown={(e) => e.key === 'Enter' && handleApplyCurrent()}
                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
               aria-label="Search gap keyword"/>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] text-slate-400">
                <span className="font-bold uppercase">Discovered Gaps ({uniqueGaps.length}):</span>
                {selectedGaps.size > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setDraftFilters({
                        ...draftFilters,
                        gaps: { ...curr, selectedGaps: [] },
                      })
                    }
                    className="text-indigo-400 hover:underline"
                  >
                    Clear selection
                  </button>
                )}
              </div>
              <div className="max-h-40 overflow-y-auto space-y-1 p-1 bg-slate-950/70 border border-slate-800 rounded">
                {uniqueGaps.map(({ name, count }) => (
                  <label
                    key={name}
                    className="flex items-center justify-between px-2 py-1 rounded text-xs text-slate-300 hover:bg-slate-800/80 cursor-pointer"
                  >
                    <span className="flex items-center gap-2 truncate">
                      <input
                        type="checkbox"
                        checked={selectedGaps.has(name)}
                        onChange={(e) => {
                          const next = new Set(selectedGaps);
                          if (e.target.checked) next.add(name);
                          else next.delete(name);
                          setDraftFilters({
                            ...draftFilters,
                            gaps: { ...curr, selectedGaps: Array.from(next) },
                          });
                        }}
                        className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                      />
                      <span className="truncate">{name}</span>
                    </span>
                    <span className="text-[10px] font-mono text-slate-500">({count})</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        );
      }

      case 'opportunity': {
        const curr: OpportunityFilter = draftFilters.opportunity || { services: [], text: '' };
        const selectedServices = new Set(curr.services || []);

        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">Search Service / Opportunity:</label>
              <input
                type="text"
                autoFocus
                placeholder="e.g. SEO, Ads, Retainer..."
                value={curr.text || ''}
                onChange={(e) =>
                  setDraftFilters({
                    ...draftFilters,
                    opportunity: { ...curr, text: e.target.value },
                  })
                }
                onKeyDown={(e) => e.key === 'Enter' && handleApplyCurrent()}
                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] text-slate-400">
                <span className="font-bold uppercase">Services ({uniqueServices.length}):</span>
                {selectedServices.size > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setDraftFilters({
                        ...draftFilters,
                        opportunity: { ...curr, services: [] },
                      })
                    }
                    className="text-indigo-400 hover:underline"
                  >
                    Clear selection
                  </button>
                )}
              </div>
              <div className="max-h-40 overflow-y-auto space-y-1 p-1 bg-slate-950/70 border border-slate-800 rounded">
                {uniqueServices.map(({ name, count }) => (
                  <label
                    key={name}
                    className="flex items-center justify-between px-2 py-1 rounded text-xs text-slate-300 hover:bg-slate-800/80 cursor-pointer"
                  >
                    <span className="flex items-center gap-2 truncate">
                      <input
                        type="checkbox"
                        checked={selectedServices.has(name)}
                        onChange={(e) => {
                          const next = new Set(selectedServices);
                          if (e.target.checked) next.add(name);
                          else next.delete(name);
                          setDraftFilters({
                            ...draftFilters,
                            opportunity: { ...curr, services: Array.from(next) },
                          });
                        }}
                        className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                      />
                      <span className="truncate">{name}</span>
                    </span>
                    <span className="text-[10px] font-mono text-slate-500">({count})</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        );
      }

      case 'score': {
        const curr: ScoreFilter = draftFilters.score || { min: 0, max: 100, preset: 'all' };

        return (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-[10px] uppercase font-bold text-slate-400">Quick Score Presets:</label>
              <div className="grid grid-cols-3 gap-1.5 text-xs">
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      score: { min: 80, max: 100, preset: 'high' },
                    })
                  }
                  className={`py-1.5 px-1 rounded border text-center font-semibold ${
                    curr.min === 80 && curr.max === 100
                      ? 'bg-emerald-950/70 border-emerald-500 text-emerald-300'
                      : 'bg-slate-950 border-slate-800 text-slate-300 hover:text-white'
                  }`}
                >
                  High (80+)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      score: { min: 60, max: 79, preset: 'medium' },
                    })
                  }
                  className={`py-1.5 px-1 rounded border text-center font-semibold ${
                    curr.min === 60 && curr.max === 79
                      ? 'bg-amber-950/70 border-amber-500 text-amber-300'
                      : 'bg-slate-950 border-slate-800 text-slate-300 hover:text-white'
                  }`}
                >
                  Med (60–79)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      score: { min: 0, max: 59, preset: 'low' },
                    })
                  }
                  className={`py-1.5 px-1 rounded border text-center font-semibold ${
                    curr.min === 0 && curr.max === 59
                      ? 'bg-rose-950/70 border-rose-500 text-rose-300'
                      : 'bg-slate-950 border-slate-800 text-slate-300 hover:text-white'
                  }`}
                >
                  Low (&lt;60)
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 pt-1 border-t border-slate-800">
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Min Score (0–100):</label>
                <input
                  type="number"
                  min="0"
                  max="100"
                  value={curr.min ?? 0}
                  onChange={(e) =>
                    setDraftFilters({
                      ...draftFilters,
                      score: {
                        ...curr,
                        min: e.target.value === '' ? null : Number(e.target.value),
                        preset: 'custom',
                      },
                    })
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1.5 text-xs text-white font-mono"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Max Score (0–100):</label>
                <input
                  type="number"
                  min="0"
                  max="100"
                  value={curr.max ?? 100}
                  onChange={(e) =>
                    setDraftFilters({
                      ...draftFilters,
                      score: {
                        ...curr,
                        max: e.target.value === '' ? null : Number(e.target.value),
                        preset: 'custom',
                      },
                    })
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1.5 text-xs text-white font-mono"
                />
              </div>
            </div>
          </div>
        );
      }

      case 'retainer': {
        const curr: RetainerFilter = draftFilters.retainer || { min: null, max: null, preset: 'all' };

        return (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-[10px] uppercase font-bold text-slate-400">Quick Retainer Presets:</label>
              <div className="grid grid-cols-3 gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      retainer: { min: 2500, max: null, preset: 'high' },
                    })
                  }
                  className={`py-1.5 px-1 rounded border text-center font-semibold ${
                    curr.min === 2500 && curr.max === null
                      ? 'bg-emerald-950/70 border-emerald-500 text-emerald-300'
                      : 'bg-slate-950 border-slate-800 text-slate-300 hover:text-white'
                  }`}
                >
                  $2.5k+/mo
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      retainer: { min: 1500, max: 2499, preset: 'medium' },
                    })
                  }
                  className={`py-1.5 px-1 rounded border text-center font-semibold ${
                    curr.min === 1500 && curr.max === 2499
                      ? 'bg-amber-950/70 border-amber-500 text-amber-300'
                      : 'bg-slate-950 border-slate-800 text-slate-300 hover:text-white'
                  }`}
                >
                  $1.5k–$2.5k
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      retainer: { min: 0, max: 1499, preset: 'low' },
                    })
                  }
                  className={`py-1.5 px-1 rounded border text-center font-semibold ${
                    curr.min === 0 && curr.max === 1499
                      ? 'bg-rose-950/70 border-rose-500 text-rose-300'
                      : 'bg-slate-950 border-slate-800 text-slate-300 hover:text-white'
                  }`}
                >
                  &lt;$1.5k/mo
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 pt-1 border-t border-slate-800">
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Min ($ / mo):</label>
                <input
                  type="number"
                  placeholder="e.g. 1500"
                  value={curr.min ?? ''}
                  onChange={(e) =>
                    setDraftFilters({
                      ...draftFilters,
                      retainer: {
                        ...curr,
                        min: e.target.value === '' ? null : Number(e.target.value),
                        preset: 'custom',
                      },
                    })
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1.5 text-xs text-white font-mono"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10px] uppercase font-bold text-slate-400">Max ($ / mo):</label>
                <input
                  type="number"
                  placeholder="e.g. 5000"
                  value={curr.max ?? ''}
                  onChange={(e) =>
                    setDraftFilters({
                      ...draftFilters,
                      retainer: {
                        ...curr,
                        max: e.target.value === '' ? null : Number(e.target.value),
                        preset: 'custom',
                      },
                    })
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1.5 text-xs text-white font-mono"
                />
              </div>
            </div>
          </div>
        );
      }

      case 'stage': {
        const curr: StageFilter = draftFilters.stage || { stages: [] };
        const selected = new Set(curr.stages || []);

        return (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[10px] text-slate-400">
              <span className="font-bold uppercase">Pipeline Stages:</span>
              <div className="space-x-2">
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      stage: { stages: [...ALL_STAGES] },
                    })
                  }
                  className="text-indigo-400 hover:underline"
                >
                  All
                </button>
                <span>•</span>
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      stage: { stages: [] },
                    })
                  }
                  className="text-indigo-400 hover:underline"
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="space-y-1 bg-slate-950/70 border border-slate-800 rounded p-1.5">
              {ALL_STAGES.map((stg) => {
                const isChecked = selected.has(stg);
                return (
                  <label
                    key={stg}
                    className="flex items-center gap-2 px-2 py-1.5 rounded text-xs text-slate-300 hover:bg-slate-800/80 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={(e) => {
                        const next = new Set(selected);
                        if (e.target.checked) next.add(stg);
                        else next.delete(stg);
                        setDraftFilters({
                          ...draftFilters,
                          stage: { stages: Array.from(next) },
                        });
                      }}
                      className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span className="font-medium text-white">{stg}</span>
                  </label>
                );
              })}
            </div>
          </div>
        );
      }

      case 'assignedTo': {
        const curr: AssignedToFilter = draftFilters.assignedTo || { owners: [] };
        const selected = new Set(curr.owners || []);

        return (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[10px] text-slate-400">
              <span className="font-bold uppercase">Assignees ({uniqueOwners.length}):</span>
              {selected.size > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      assignedTo: { owners: [] },
                    })
                  }
                  className="text-indigo-400 hover:underline"
                >
                  Clear
                </button>
              )}
            </div>

            <div className="max-h-48 overflow-y-auto space-y-1 p-1 bg-slate-950/70 border border-slate-800 rounded">
              {uniqueOwners.map(({ name, count }) => (
                <label
                  key={name}
                  className="flex items-center justify-between px-2 py-1.5 rounded text-xs text-slate-300 hover:bg-slate-800/80 cursor-pointer"
                >
                  <span className="flex items-center gap-2 truncate">
                    <input
                      type="checkbox"
                      checked={selected.has(name)}
                      onChange={(e) => {
                        const next = new Set(selected);
                        if (e.target.checked) next.add(name);
                        else next.delete(name);
                        setDraftFilters({
                          ...draftFilters,
                          assignedTo: { owners: Array.from(next) },
                        });
                      }}
                      className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span className="truncate">{name}</span>
                  </span>
                  <span className="text-[10px] font-mono text-slate-500">({count})</span>
                </label>
              ))}
            </div>
          </div>
        );
      }

      case 'firstConnection': {
        const curr: FirstConnectionFilter = draftFilters.firstConnection || {
          status: 'all',
          fromDate: '',
          toDate: '',
        };

        return (
          <div className="space-y-3">
            <div className="flex rounded-md bg-slate-950 p-0.5 border border-slate-800 text-[10px]">
              {(['all', 'attempted', 'not_attempted'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() =>
                    setDraftFilters({
                      ...draftFilters,
                      firstConnection: { ...curr, status: st },
                    })
                  }
                  className={`flex-1 py-1 rounded text-center font-medium ${
                    curr.status === st
                      ? 'bg-indigo-600 text-white font-bold'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {st === 'attempted' ? 'Attempted' : st === 'not_attempted' ? 'No Attempt' : 'All'}
                </button>
              ))}
            </div>

            <div className="space-y-2 pt-1 border-t border-slate-800">
              <label className="text-[10px] uppercase font-bold text-slate-400">Date Range:</label>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <span className="text-[9px] text-slate-500">From:</span>
                  <input
                    type="date"
                    value={curr.fromDate || ''}
                    onChange={(e) =>
                      setDraftFilters({
                        ...draftFilters,
                        firstConnection: { ...curr, fromDate: e.target.value },
                      })
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1 text-xs text-white"
                  />
                </div>
                <div>
                  <span className="text-[9px] text-slate-500">To:</span>
                  <input
                    type="date"
                    value={curr.toDate || ''}
                    onChange={(e) =>
                      setDraftFilters({
                        ...draftFilters,
                        firstConnection: { ...curr, toDate: e.target.value },
                      })
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1 text-xs text-white"
                  />
                </div>
              </div>
            </div>
          </div>
        );
      }

      case 'leadAdded': {
        const curr: LeadAddedFilter = draftFilters.leadAdded || {
          preset: 'all',
          fromDate: '',
          toDate: '',
        };

        return (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] uppercase font-bold text-slate-400">Date Presets:</label>
              <div className="grid grid-cols-2 gap-1.5 text-xs">
                {(
                  [
                    { id: 'all', label: 'All Time' },
                    { id: 'today', label: 'Today' },
                    { id: '7days', label: 'Last 7 Days' },
                    { id: '30days', label: 'Last 30 Days' },
                  ] as const
                ).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() =>
                      setDraftFilters({
                        ...draftFilters,
                        leadAdded: { preset: p.id, fromDate: '', toDate: '' },
                      })
                    }
                    className={`py-1 px-2 rounded border text-center font-medium ${
                      curr.preset === p.id
                        ? 'bg-indigo-600 border-indigo-500 text-white font-bold'
                        : 'bg-slate-950 border-slate-800 text-slate-300 hover:text-white'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2 pt-1 border-t border-slate-800">
              <label className="text-[10px] uppercase font-bold text-slate-400">Custom Date Range:</label>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <span className="text-[9px] text-slate-500">From:</span>
                  <input
                    type="date"
                    value={curr.fromDate || ''}
                    onChange={(e) =>
                      setDraftFilters({
                        ...draftFilters,
                        leadAdded: {
                          ...curr,
                          fromDate: e.target.value,
                          preset: 'custom',
                        },
                      })
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1 text-xs text-white"
                  />
                </div>
                <div>
                  <span className="text-[9px] text-slate-500">To:</span>
                  <input
                    type="date"
                    value={curr.toDate || ''}
                    onChange={(e) =>
                      setDraftFilters({
                        ...draftFilters,
                        leadAdded: {
                          ...curr,
                          toDate: e.target.value,
                          preset: 'custom',
                        },
                      })
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1 text-xs text-white"
                  />
                </div>
              </div>
            </div>
          </div>
        );
      }

      default:
        return null;
    }
  };

  const isActive = hasActiveColumnFilter(filters, columnKey);

  return (
    <div
      ref={popoverRef}
      style={{
        position: 'fixed',
        top: `${coords.top}px`,
        left: `${coords.left}px`,
        zIndex: 9999,
      }}
      className="w-72 bg-slate-900 border border-slate-700/80 rounded-xl shadow-2xl p-3 text-white flex flex-col gap-3 animate-in fade-in zoom-in-95 duration-100"
    >
      {/* Header */}
      <div className="flex items-center justify-between pb-2 border-b border-slate-800 text-xs font-bold text-slate-200">
        <div className="flex items-center gap-1.5">
          <Filter className={`w-3.5 h-3.5 ${isActive ? 'text-indigo-400' : 'text-slate-400'}`} />
          <span>Filter: {title}</span>
          {isActive && (
            <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 ml-1 animate-pulse" />
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-slate-400 hover:text-white p-0.5 rounded transition-colors"
         aria-label="Close">
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Body */}
      <div className="text-xs">{renderContent()}</div>

      {/* Footer Actions */}
      <div className="flex items-center justify-between pt-2 border-t border-slate-800 text-xs">
        <button
          type="button"
          onClick={handleClearCurrent}
          disabled={!isActive}
          className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[11px] font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1"
        >
          <RotateCcw className="w-3 h-3 text-slate-400" />
          <span>Clear</span>
        </button>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onClose}
            className="px-2.5 py-1 rounded text-slate-400 hover:text-white text-[11px] font-medium"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleApplyCurrent}
            className="px-3.5 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-bold shadow-sm transition-colors flex items-center gap-1"
          >
            <Check className="w-3 h-3" />
            <span>Apply</span>
          </button>
        </div>
      </div>
    </div>
  );
};
