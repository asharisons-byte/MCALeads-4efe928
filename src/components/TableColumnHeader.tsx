import React, { useRef } from 'react';
import { ArrowUp, ArrowDown, ArrowUpDown, Filter, Search } from 'lucide-react';
import { ColumnFilters, hasActiveColumnFilter } from '../types/tableFilters';

interface TableColumnHeaderProps {
  columnKey: keyof ColumnFilters;
  sortKey?: string;
  title: string;
  className?: string;
  align?: 'left' | 'center' | 'right';
  currentSortField?: string;
  sortOrder?: 'asc' | 'desc';
  onSort?: (field: any) => void;
  filters: ColumnFilters;
  activePopoverKey: keyof ColumnFilters | null;
  onOpenPopover: (key: keyof ColumnFilters, ref: React.RefObject<HTMLButtonElement | null>) => void;
}

export const TableColumnHeader: React.FC<TableColumnHeaderProps> = ({
  columnKey,
  sortKey,
  title,
  className = '',
  align = 'left',
  currentSortField,
  sortOrder,
  onSort,
  filters,
  activePopoverKey,
  onOpenPopover,
}) => {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const isActive = hasActiveColumnFilter(filters, columnKey);
  const isSorted = sortKey && currentSortField === sortKey;
  const isPopoverOpen = activePopoverKey === columnKey;

  const handleSortClick = () => {
    if (sortKey && onSort) {
      onSort(sortKey);
    }
  };

  const handleFilterClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    onOpenPopover(columnKey, buttonRef);
  };

  return (
    <th
      className={`p-2.5 bg-[var(--surface-container)] text-[var(--outline)] font-bold text-[9px] uppercase tracking-[0.12em] select-none transition-colors group ${
        sortKey ? 'cursor-pointer hover:text-white' : ''
      } ${className}`}
      onClick={handleSortClick}
    >
      <div
        className={`flex items-center gap-1.5 ${
          align === 'center'
            ? 'justify-center'
            : align === 'right'
            ? 'justify-end'
            : 'justify-start'
        }`}
      >
        <span className="truncate">{title}</span>

        {/* Sort indicator */}
        {sortKey && (
          <span className="inline-flex items-center text-slate-500 group-hover:text-slate-300">
            {isSorted ? (
              sortOrder === 'asc' ? (
                <ArrowUp className="w-3 h-3 text-indigo-400 font-bold" />
              ) : (
                <ArrowDown className="w-3 h-3 text-indigo-400 font-bold" />
              )
            ) : (
              <ArrowUpDown className="w-3 h-3 opacity-40 group-hover:opacity-100 transition-opacity" />
            )}
          </span>
        )}

        {/* Filter / Search button */}
        <button
          ref={buttonRef}
          type="button"
          onClick={handleFilterClick}
          title={
            columnKey === 'business'
              ? `Search & Filter Business / All Fields${isActive ? ' (Active)' : ''}`
              : `Filter by ${title}${isActive ? ' (Active)' : ''}`
          }
          className={`p-1 rounded transition-all ml-0.5 inline-flex items-center justify-center relative cursor-pointer ${
            isActive
              ? 'bg-indigo-600/30 text-indigo-300 ring-1 ring-indigo-500/60 shadow-[0_0_8px_rgba(99,102,241,0.25)]'
              : isPopoverOpen
              ? 'bg-slate-700 text-white'
              : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800/80 opacity-60 group-hover:opacity-100'
          }`}
         aria-label={
            columnKey === 'business'
              ? `Search & Filter Business / All Fields${isActive ? ' (Active)' : ''}`
              : `Filter by ${title}${isActive ? ' (Active)' : ''}`
          }>
          {columnKey === 'business' ? (
            <Search className="w-3 h-3" />
          ) : (
            <Filter className="w-3 h-3" />
          )}
          {isActive && (
            <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 bg-indigo-400 rounded-full animate-pulse" />
          )}
        </button>
      </div>
    </th>
  );
};
