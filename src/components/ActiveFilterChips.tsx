import React from 'react';
import { X, Filter, RotateCcw } from 'lucide-react';
import { ColumnFilters, FilterChipInfo, getActiveFilterChips } from '../types/tableFilters';

interface ActiveFilterChipsProps {
  filters: ColumnFilters;
  onRemoveFilter: (key: keyof ColumnFilters) => void;
  onClearAll: () => void;
  filteredCount: number;
  totalCount: number;
}

export const ActiveFilterChips: React.FC<ActiveFilterChipsProps> = ({
  filters,
  onRemoveFilter,
  onClearAll,
  filteredCount,
  totalCount,
}) => {
  const chips = getActiveFilterChips(filters);

  if (chips.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-2 p-2.5 rounded-lg bg-slate-900/90 border border-indigo-500/30 text-xs shadow-inner">
      <div className="flex items-center gap-1.5 text-indigo-300 font-semibold text-[11px] uppercase tracking-wider pl-1">
        <Filter className="w-3.5 h-3.5 text-indigo-400" />
        <span>Active Filters ({chips.length}):</span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 flex-1 min-w-0">
        {chips.map((chip) => (
          <span
            key={chip.key}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-indigo-950/70 border border-indigo-500/40 text-indigo-200 text-[11px] shadow-sm hover:border-indigo-400 transition-colors"
          >
            <span className="font-semibold text-white">{chip.label}:</span>
            <span className="text-indigo-300 truncate max-w-[180px] font-mono">{chip.valueDescription}</span>
            <button
              type="button"
              onClick={() => onRemoveFilter(chip.key)}
              title={`Remove ${chip.label} filter`}
              className="text-indigo-400 hover:text-white hover:bg-indigo-800/60 rounded p-0.5 ml-0.5 transition-colors cursor-pointer"
             aria-label={`Remove ${chip.label} filter`}>
              <X className="w-3 h-3" />
            </button>
          </span>
        ))}
      </div>

      <div className="flex items-center gap-3 ml-auto pl-2 border-l border-slate-800 text-[11px]">
        <span className="text-slate-400">
          Showing <strong className="text-white font-mono">{filteredCount}</strong> of{' '}
          <strong className="text-slate-300 font-mono">{totalCount}</strong>
        </span>

        <button
          type="button"
          onClick={onClearAll}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[11px] font-medium transition-colors border border-slate-700/60 cursor-pointer shadow-sm"
        >
          <RotateCcw className="w-3 h-3 text-slate-400" />
          <span>Clear All</span>
        </button>
      </div>
    </div>
  );
};
