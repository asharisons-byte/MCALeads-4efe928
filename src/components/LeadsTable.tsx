import React, { useState, useMemo, useEffect, useLayoutEffect, useRef, Suspense } from 'react';
import { auth } from '../lib/firebase.js';
import {
  Search,
  Filter,
  Download,
  ArrowUpDown,
  Sparkles,
  Flame,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  ChevronLeft,
  ChevronRight,
  MoreHorizontal,
  Trash2,
  Edit,
  Globe,
  Star,
  MapPin,
  Phone,
  Bot,
  X,
  FileSpreadsheet,
  Plus,
  Upload,
  Link as LinkIcon,
  ChevronDown,
  ChevronUp,
  FileText,
  FileCode,
  FolderOpen,
  Table,
  UserCheck,
  Send,
  Mail,
  RotateCcw,
  MessageSquare,
  Layers,
} from 'lucide-react';
import { Lead, PipelineStage, ViewFilterType, ActivityEvent, LeadSMSUnreadInfo } from '../types';
import { lazyNamed } from '../utils/lazyRetry';
const ExcelColumnConverterModal = lazyNamed(
  () => import('./ExcelColumnConverterModal'),
  'ExcelColumnConverterModal'
);
const DuplicateCleanupModal = lazyNamed(
  () => import('./DuplicateCleanupModal'),
  'DuplicateCleanupModal'
);
import { logGmbStatus } from '../utils/gmbDiagnostic';
import { validateYelpUrl, toAccessibleYelpHref } from '../utils/yelpUrl';
import {
  ColumnFilters,
  loadTableState,
  saveTableState,
  evaluateLeadAgainstFilters,
  countActiveColumnFilters,
} from '../types/tableFilters';
import { TableColumnHeader } from './TableColumnHeader';
import { TableHeaderFilterPopover } from './TableHeaderFilterPopover';
import { ActiveFilterChips } from './ActiveFilterChips';
import {
  LeadPageQueryContext,
  BulkDeleteResult,
  filterAndSortLeads,
  getPaginatedPageLeads,
  toggleSelectAllOnPagePreservingOthers,
  toggleRowSelectionPreservingOthers,
  getSelectedLeadsForCurrentPage,
  getSelectedLeadsAcrossPages,
  getSelectedLeadIdsAcrossPages,
  removeDeletedIdsFromSelection,
  isLeadSelectedInSet,
} from '../utils/leadSelection';

interface TeamMember {
  id: number;
  displayName: string;
  role: string;
}

interface LeadsTableProps {
  leads: Lead[];
  activities: ActivityEvent[];
  unreadSmsByLead?: Record<string, LeadSMSUnreadInfo>;
  selectedLeadIds: Set<string>;
  onSelectionChange: (ids: Set<string>) => void;
  onSelectLead: (lead: Lead) => void;
  onOpenImport?: (mode?: 'upload' | 'sheets' | 'paste' | 'preset') => void;
  onOpenAddLead?: () => void;
  onBulkUpdateStage: (
    leadIds: string[],
    stage: PipelineStage
  ) => Promise<import('../utils/leadSelection').BulkStageUpdateResult | void> | void;
  onBulkDelete: (leadIds: string[], pageContext?: LeadPageQueryContext) => Promise<BulkDeleteResult | void> | void;
  onDeleteLead?: (leadId: string, pageContext?: LeadPageQueryContext) => Promise<BulkDeleteResult | void> | void;
  onTriggerAIEnrichment: (leadIds: string[]) => void;
  onClearAllLeads?: () => void;
  onOpenDialer?: (lead: Lead) => void;
  onOpenAICall?: (lead: Lead) => void;
  onImportComplete?: (leads: Lead[], source: string, count: number) => void;
  onRefreshData?: () => Promise<void> | void;
  currentPage?: number;
  serverTotal?: number;
  stageCounts?: Record<string, number>;
  onPageChange?: (page: number) => void;
  globalSearchQuery?: string;
  globalFilters?: { stages: string[]; locations: string[] };
  onPageStateChange?: (state: {
    sortedLeads: Lead[];
    pageLeads: Lead[];
    pageContext: LeadPageQueryContext;
  }) => void;
  scrollRef?: React.RefObject<HTMLDivElement>;
}

async function getAuthToken(): Promise<string | null> {
  try {
    return auth?.currentUser ? await auth.currentUser.getIdToken() : null;
  } catch {
    return null;
  }
}

export const LeadsTable: React.FC<LeadsTableProps> = ({
  leads,
  activities,
  unreadSmsByLead,
  onSelectLead,
  onOpenImport,
  onOpenAddLead,
  onBulkUpdateStage,
  onBulkDelete,
  onDeleteLead,
  onTriggerAIEnrichment,
  onClearAllLeads,
  onOpenDialer,
  onOpenAICall,
  onImportComplete,
  onRefreshData,
  currentPage: propCurrentPage,
  serverTotal,
  stageCounts,
  onPageChange,
  globalSearchQuery,
  globalFilters,
  onPageStateChange,
  selectedLeadIds,
  onSelectionChange,
  scrollRef: propScrollRef,
}) => {
  useEffect(() => {
    (leads || []).forEach(logGmbStatus);
  }, [leads]);

  // Load saved state from sessionStorage
  const savedState = useMemo(() => loadTableState(), []);

  // State initialization with persistence fallbacks
  const [currentView, setCurrentView] = useState<ViewFilterType>(
    (savedState?.currentView as ViewFilterType) || 'All Leads'
  );

  // Column header filters state (with automatic URL ?q= seed into Business / Global Search filter if present)
  const [columnFilters, setColumnFilters] = useState<ColumnFilters>(() => {
    const loaded = savedState?.columnFilters || {};
    const urlParams = new URLSearchParams(window.location.search);
    const q = urlParams.get('q');
    if (q && !loaded.business?.value) {
      return {
        ...loaded,
        business: {
          operator: 'contains',
          value: q,
          searchAllFields: true,
        },
      };
    }
    return loaded;
  });

  // Active popover state
  const [activePopover, setActivePopover] = useState<{
    key: keyof ColumnFilters;
    title: string;
    ref: React.RefObject<HTMLButtonElement | null>;
  } | null>(null);

  // Sorting
  const [sortField, setSortField] = useState<keyof Lead>(
    savedState?.sortField || 'lead_score'
  );
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>(
    savedState?.sortOrder || 'desc'
  );

  // Pagination
  const [localPage, setLocalPage] = useState(savedState?.currentPage || 1);
  const currentPage = propCurrentPage ?? localPage;
  const setCurrentPage = (page: number) => {
    setLocalPage(page);
    onPageChange?.(page);
  };
  const [pageSize, setPageSize] = useState<number>(100);
  const [showBulkStageModal, setShowBulkStageModal] = useState(false);
  const [showBulkReassignModal, setShowBulkReassignModal] = useState(false);
  const [bulkStageTarget, setBulkStageTarget] = useState<PipelineStage>('Contacted');
  const [selectedMemberId, setSelectedMemberId] = useState<string>('');
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  const [isAssigning, setIsAssigning] = useState(false);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [isBulkUpdating, setIsBulkUpdating] = useState(false);
  const [showConfirmDelete, setShowConfirmDelete] = useState(false);

  // Scroll ref
  const internalScrollRef = useRef<HTMLDivElement>(null);
  const scrollRef = propScrollRef || internalScrollRef;
  const selectAllCheckboxRef = useRef<HTMLInputElement>(null);
  const [showColumnConverter, setShowColumnConverter] = useState(false);
  const [showDuplicateCleanup, setShowDuplicateCleanup] = useState(false);
  const [expandedLeadId, setExpandedLeadId] = useState<string | null>(null);



  // Load team members when bulk reassign modal opens
  useEffect(() => {
    if (!showBulkReassignModal) return;
    (async () => {
      try {
        const token = await getAuthToken();
        const res = await fetch('/api/users', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (res.ok) {
          const data = await res.json();
          const members = (data.users || []).filter((u: any) =>
            [
              'SDR',
              'ACCOUNT_EXECUTIVE',
              'APPOINTMENT_SETTER',
              'OUTREACH_SPECIALIST',
              'Sales',
              'Account Manager',
            ].includes(u.role)
          );
          setTeamMembers(members);
        }
      } catch (e) {
        console.error('Failed to load team members', e);
      }
    })();
  }, [showBulkReassignModal]);

  // Sync state to URL and sessionStorage
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    params.set('page', currentPage.toString());
    params.set('view', currentView);
    params.set('sort', String(sortField));
    params.set('order', sortOrder);

    const businessSearch = columnFilters.business?.value?.trim();
    if (businessSearch) params.set('q', businessSearch);
    else params.delete('q');

    const activeCount = countActiveColumnFilters(columnFilters);
    if (activeCount > 0) {
      params.set('f_count', activeCount.toString());
    } else {
      params.delete('f_count');
    }

    window.history.replaceState(null, '', `?${params.toString()}`);

    // Persist to sessionStorage for seamless back-navigation restoration
    saveTableState({
      columnFilters,
      searchQuery: businessSearch || '',
      currentView,
      sortField,
      sortOrder,
      currentPage,
    });
  }, [columnFilters, currentView, sortField, sortOrder, currentPage]);

  // Restore scroll positions on mount
  useLayoutEffect(() => {
    if (scrollRef.current) {
      const top = sessionStorage.getItem('leads-scroll-top');
      const left = sessionStorage.getItem('leads-scroll-left');
      if (top) scrollRef.current.scrollTop = parseInt(top, 10);
      if (left) scrollRef.current.scrollLeft = parseInt(left, 10);
    }
  }, []);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const target = e.currentTarget;
    sessionStorage.setItem('leads-scroll-top', target.scrollTop.toString());
    sessionStorage.setItem('leads-scroll-left', target.scrollLeft.toString());
  };

  // Filtered & Sorted Leads (shared pure implementation with backend)
  const sortedLeads = useMemo(
    () =>
      filterAndSortLeads(
        leads,
        {
          view: currentView,
          columnFilters,
          sortField: String(sortField),
          sortOrder,
          searchQuery: globalSearchQuery || '',
          stages: globalFilters?.stages || [],
          locations: globalFilters?.locations || [],
        },
        activities
      ),
    [leads, currentView, columnFilters, sortField, sortOrder, globalSearchQuery, globalFilters, activities]
  );

  const filteredLeads = sortedLeads;

  // Paginated Leads
  const pageResult = useMemo(
    () => getPaginatedPageLeads(sortedLeads, currentPage, pageSize, { clampPage: true }),
    [sortedLeads, currentPage, pageSize]
  );
  const usingServerTotal = typeof serverTotal === 'number' && serverTotal > sortedLeads.length;
  const displayTotal = usingServerTotal ? serverTotal! : sortedLeads.length;
  const totalPages = usingServerTotal ? Math.max(1, Math.ceil(displayTotal / pageSize)) : pageResult.totalPages;
  const paginatedLeads = usingServerTotal ? sortedLeads.slice(0, pageSize) : pageResult.pageLeads;

  const pageContext = useMemo<LeadPageQueryContext>(
    () => ({
      page: pageResult.page,
      pageSize,
      view: currentView,
      sortField: String(sortField),
      sortOrder,
      searchQuery: globalSearchQuery || '',
      stages: globalFilters?.stages || [],
      locations: globalFilters?.locations || [],
      columnFilters,
    }),
    [
      pageResult.page,
      pageSize,
      currentView,
      sortField,
      sortOrder,
      globalSearchQuery,
      globalFilters,
      columnFilters,
    ]
  );

  // Clamp page if out of bounds without clearing selections from other pages
  useEffect(() => {
    if (!usingServerTotal && leads.length > 0 && currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [leads.length, totalPages, currentPage]);

  // Clear selection ONLY when view or column filter criteria change (preserve across pagination & sorting)
  const prevFilterCriteriaKeyRef = useRef<string | null>(null);
  const filterCriteriaKey = useMemo(
    () =>
      JSON.stringify({
        view: currentView,
        columnFilters,
      }),
    [currentView, columnFilters]
  );

  useEffect(() => {
    if (prevFilterCriteriaKeyRef.current === null) {
      prevFilterCriteriaKeyRef.current = filterCriteriaKey;
      return;
    }
    if (prevFilterCriteriaKeyRef.current !== filterCriteriaKey) {
      prevFilterCriteriaKeyRef.current = filterCriteriaKey;
      if (selectedLeadIds.size > 0) {
        onSelectionChange(new Set());
      }
    }
  }, [filterCriteriaKey, selectedLeadIds.size, onSelectionChange]);

  // Emit filtered leads, current page leads, and query context to parent (LeadsPage)
  const onPageStateChangeRef = useRef(onPageStateChange);
  onPageStateChangeRef.current = onPageStateChange;
  useEffect(() => {
    onPageStateChangeRef.current?.({
      sortedLeads,
      pageLeads: paginatedLeads,
      pageContext,
    });
  }, [sortedLeads, paginatedLeads, pageContext]);

  // Sort handler (preserves multi-page selection)
  const handleSort = (field: keyof Lead) => {
    if (sortField === field) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortOrder('desc');
    }
    setCurrentPage(1);
  };

  // Filter Popover handlers
  const handleOpenPopover = (
    key: keyof ColumnFilters,
    ref: React.RefObject<HTMLButtonElement | null>
  ) => {
    const titleMap: Record<keyof ColumnFilters, string> = {
      serialNo: 'Serial No.',
      business: 'Business Name',
      location: 'Location',
      contact: 'Contact Info',
      gmb: 'GMB Presence',
      website: 'Website Status',
      gaps: 'Marketing Gaps',
      opportunity: 'Service Opportunity',
      score: 'Lead Score',
      retainer: 'Retainer ($/mo)',
      stage: 'Pipeline Stage',
      assignedTo: 'Assigned To',
      firstConnection: '1st Connection Attempt',
      leadAdded: 'Lead Added Date',
    };

    if (activePopover?.key === key) {
      setActivePopover(null);
    } else {
      setActivePopover({
        key,
        title: titleMap[key] || String(key),
        ref,
      });
    }
  };

  const handleApplyColumnFilter = (key: keyof ColumnFilters, value: any) => {
    setColumnFilters((prev) => {
      const next = { ...prev, [key]: value };
      saveTableState({ columnFilters: next });
      return next;
    });
    setCurrentPage(1);
    onSelectionChange(new Set());
  };

  const handleClearColumnFilter = (key: keyof ColumnFilters) => {
    setColumnFilters((prev) => {
      const next = { ...prev };
      delete next[key];
      saveTableState({ columnFilters: next });
      return next;
    });
    setCurrentPage(1);
    onSelectionChange(new Set());
  };

  const handleClearAllColumnFilters = () => {
    setColumnFilters({});
    saveTableState({ columnFilters: {} });
    setCurrentPage(1);
    onSelectionChange(new Set());
  };

  const currentPageSelectedLeads = useMemo(
    () => getSelectedLeadsForCurrentPage(paginatedLeads, selectedLeadIds),
    [paginatedLeads, selectedLeadIds]
  );
  const allFilteredSelectedLeads = useMemo(
    () => getSelectedLeadsAcrossPages(sortedLeads, selectedLeadIds),
    [sortedLeads, selectedLeadIds]
  );
  const allFilteredSelectedIds = useMemo(
    () => getSelectedLeadIdsAcrossPages(sortedLeads, selectedLeadIds),
    [sortedLeads, selectedLeadIds]
  );

  const isLeadSelected = (lead: Lead): boolean => isLeadSelectedInSet(lead, selectedLeadIds);

  const selectedOnPageCount = currentPageSelectedLeads.length;
  const totalSelectedCount = allFilteredSelectedLeads.length;
  const allPageSelected = paginatedLeads.length > 0 && selectedOnPageCount === paginatedLeads.length;
  const somePageSelected = selectedOnPageCount > 0 && selectedOnPageCount < paginatedLeads.length;

  useEffect(() => {
    if (selectAllCheckboxRef.current) {
      selectAllCheckboxRef.current.indeterminate = somePageSelected;
    }
  }, [somePageSelected]);

  // Selection handlers (persistent across pages; Select All adds/removes only the current page)
  const handleSelectAll = (checked: boolean) => {
    onSelectionChange(
      toggleSelectAllOnPagePreservingOthers(paginatedLeads, selectedLeadIds, checked)
    );
  };

  const handleSelectRow = (lead: Lead) => {
    onSelectionChange(toggleRowSelectionPreservingOthers(selectedLeadIds, lead));
  };

  // Bulk Reassign via API
  const handleBulkReassign = async () => {
    if (!selectedMemberId || allFilteredSelectedIds.length === 0) return;
    setIsAssigning(true);
    setAssignError(null);
    try {
      const token = await getAuthToken();
      const res = await fetch('/api/leads/reassign-bulk', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          leadIds: allFilteredSelectedIds,
          targetMemberId: selectedMemberId,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setAssignError(data.error || 'Failed to reassign leads');
        return;
      }
      setShowBulkReassignModal(false);
      setSelectedMemberId('');
      onSelectionChange(new Set());
    } catch (e: any) {
      setAssignError(e.message || 'Network error during reassignment');
    } finally {
      setIsAssigning(false);
    }
  };

  // Export handlers
  const handleExport = async (format: 'csv' | 'xlsx' | 'json') => {
    const exportData = filteredLeads.map((l) => ({
      'Lead ID': l.lead_id,
      'Business Name': l.business_name,
      'Contact Name': l.contact_name || '',
      Phone: l.phone || '',
      Email: l.email || '',
      Website: l.website || '',
      'Yelp URL': l.yelp_url || '',
      Address: l.address || '',
      City: l.city || '',
      State: l.state || '',
      Country: l.country || 'USA',
      Niche: l.niche || '',
      'GMB Rating': l.gmb_rating || '',
      'GMB Reviews': l.gmb_review_count || '',
      'Lead Score (0-100)': l.lead_score,
      'Marketing Gaps': l.gaps?.join(', ') || '',
      'Recommended Service': l.recommended_service || '',
      'AI Est. Retainer': l.estimated_retainer || '',
      'Pipeline Stage': l.pipeline_stage,
      Owner: l.owner,
      'Created At': l.created_at,
    }));

    if (format === 'json') {
      const blob = new Blob([JSON.stringify(exportData, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `mca-leads-${Date.now()}.json`;
      a.click();
    } else {
      const XLSX = await import('xlsx');
      const ws = XLSX.utils.json_to_sheet(exportData);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Leads');
      XLSX.writeFile(wb, `mca-leads-${Date.now()}.${format}`);
    }
  };

  const ownerBadgeColor = (owner: string) => {
    if (owner?.toLowerCase().includes('sophia'))
      return 'bg-violet-900/40 text-violet-300 border border-violet-500/30';
    return 'bg-slate-800 text-slate-300 border border-slate-700/50';
  };

  const stageBadgeClass = (stage?: string) => {
    switch (stage) {
      case 'Fail SMS':
        return 'bg-rose-950/70 text-rose-300 border-rose-500/40';
      case 'Archived':
        return 'bg-slate-900 text-slate-400 border-slate-700/60';
      case 'Won':
      case 'Retainer':
        return 'bg-emerald-950/60 text-emerald-300 border-emerald-500/40';
      case 'Audit Sent':
      case 'Proposal Sent':
        return 'bg-indigo-950/60 text-indigo-300 border-indigo-500/40';
      case 'Contacted':
        return 'bg-sky-950/60 text-sky-300 border-sky-500/40';
      default:
        return 'bg-slate-800 text-slate-300 border-slate-700/50';
    }
  };

  const PaginationControls = (
    <div className="p-3.5 border-b border-slate-800 bg-slate-900/40 flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--outline)]">
      <div className="flex items-center gap-4">
        <div>
          Showing{' '}
          <span className="font-semibold text-white font-mono">
            {sortedLeads.length === 0 ? 0 : (currentPage - 1) * pageSize + 1}–
            {Math.min(currentPage * pageSize, displayTotal)}
          </span>{' '}
          of <span className="font-semibold text-white font-mono">{displayTotal}</span> leads
        </div>
        <div className="flex items-center gap-1.5 text-slate-400">
          <span>Rows:</span>
          <select
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setCurrentPage(1);
            }}
            className="bg-slate-800 border border-slate-700 text-slate-200 text-xs rounded px-2 py-0.5 cursor-pointer focus:outline-none focus:ring-1 focus:ring-indigo-500 font-mono"
           aria-label="Page size">
            <option value={25}>25</option>
            <option value={50}>50</option>
            <option value={100}>100 (Default)</option>
            <option value={200}>200</option>
          </select>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <button
          disabled={currentPage <= 1}
          onClick={() => {
            setCurrentPage(Math.max(1, currentPage - 1));
          }}
          className="mca-touch flex items-center justify-center rounded bg-[var(--surface-container)] hover:bg-[var(--surface-container-high)] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
          title="Previous Page"
         aria-label="Previous Page">
          <ChevronLeft className="w-4 h-4" />
        </button>
        <span className="font-mono text-[var(--on-surface-variant)]">
          Page {currentPage} of {totalPages}
        </span>
        <button
          disabled={currentPage >= totalPages}
          onClick={() => {
            setCurrentPage(Math.min(totalPages, currentPage + 1));
          }}
          className="mca-touch flex items-center justify-center rounded bg-[var(--surface-container)] hover:bg-[var(--surface-container-high)] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
          title="Next Page"
         aria-label="Next Page">
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>
    </div>
  );

  return (
    <div id="mca-leads-page" className="flex flex-col gap-3 w-full h-full min-h-0">
      {/* Top Header & Summary */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-[var(--hud-border-base)]">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-extrabold text-white tracking-tight">Leads</h1>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-[var(--surface-container)] text-[var(--on-surface-variant)] font-semibold">
              {paginatedLeads.length} of {displayTotal} shown
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {onOpenAddLead && (
            <button
              onClick={onOpenAddLead}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--secondary-container)] hover:bg-blue-500 text-[11px] font-bold text-white shadow-sm transition-all cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Lead</span>
            </button>
          )}

          <a
            href="https://drive.google.com/drive/folders/13CDyT2NXYzZtZ-2Jj-TX3Fh6pQz9Dvi7?usp=sharing"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/50 text-[11px] font-semibold transition-colors"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Excel</span>
          </a>

          <div className="flex items-center gap-1 bg-slate-900 border border-slate-700/50 rounded-lg p-0.5">
            <button
              onClick={() => setShowColumnConverter(true)}
              title="Column Converter"
              className="mca-touch flex items-center justify-center text-slate-400 hover:text-white rounded-md hover:bg-slate-800"
             aria-label="Column Converter">
              <Table className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => onOpenImport?.('upload')}
              title="Import Leads"
              className="mca-touch flex items-center justify-center text-slate-400 hover:text-white rounded-md hover:bg-slate-800"
             aria-label="Import Leads">
              <Upload className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => handleExport('xlsx')}
              title="Export XLSX"
              className="mca-touch flex items-center justify-center text-slate-400 hover:text-white rounded-md hover:bg-slate-800"
             aria-label="Export XLSX">
              <Download className="w-3.5 h-3.5" />
            </button>
            <button
              id="leads-duplicate-cleanup-btn"
              onClick={() => setShowDuplicateCleanup(true)}
              title="Duplicate Audit & Cleanup"
              className="mca-touch flex items-center justify-center text-slate-400 hover:text-amber-300 rounded-md hover:bg-slate-800"
             aria-label="Duplicate Audit & Cleanup">
              <Layers className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* View Filter Row & Global Search */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-hide">
          {(
            [
              'All Leads',
              'Hot Leads',
              'No Website',
              'No GMB',
              'No Google Ads',
              'No Meta Pixel',
              'High Value',
              'Needs Follow-Up',
              'New Leads',
            ] as ViewFilterType[]
          ).map((view) => (
            <button
              key={view}
              onClick={() => {
                setCurrentView(view);
                setCurrentPage(1);
                onSelectionChange(new Set());
              }}
              className={`px-3 py-1.5 rounded-md text-[11px] font-medium whitespace-nowrap transition-all cursor-pointer ${
                currentView === view
                  ? 'bg-slate-700 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
              }`}
            >
              {view}
            </button>
          ))}
        </div>
      </div>

      {/* Active Filter Chips Bar */}
      <ActiveFilterChips
        filters={columnFilters}
        onRemoveFilter={handleClearColumnFilter}
        onClearAll={handleClearAllColumnFilters}
        filteredCount={sortedLeads.length}
        totalCount={leads.length}
      />

      {/* CRM Table */}
      <div className="rounded-lg border border-[var(--hud-border-base)] bg-[var(--hud-graphite)] shadow-xl flex-1 min-h-[580px] flex flex-col relative overflow-hidden">
        {PaginationControls}
        <div
          className="flex-1 overflow-auto min-h-0"
          ref={scrollRef}
          onScroll={handleScroll}
        >
          <table className="min-w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 z-10 shadow-sm">
              <tr className="border-b border-[var(--hud-border-base)] bg-[var(--surface-container)] text-[var(--outline)] font-bold text-[9px] uppercase tracking-[0.12em]">
                <th className="p-2.5 w-8 text-center bg-[var(--surface-container)]"></th>
                <th className="p-2.5 w-8 text-center bg-[var(--surface-container)]">
                  <input
                    ref={selectAllCheckboxRef}
                    type="checkbox"
                    checked={allPageSelected}
                    onChange={(e) => handleSelectAll(e.target.checked)}
                    className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                  />
                </th>

                {/* 1. Serial No */}
                <TableColumnHeader
                  columnKey="serialNo"
                  sortKey="lead_id"
                  title="Serial No."
                  className="min-w-[110px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('id')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 2. Business */}
                <TableColumnHeader
                  columnKey="business"
                  sortKey="business_name"
                  title="Business / Search"
                  className="min-w-[170px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('business_name')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 3. Location */}
                <TableColumnHeader
                  columnKey="location"
                  sortKey="city"
                  title="Location"
                  className="min-w-[110px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('city')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 4. Contact */}
                <TableColumnHeader
                  columnKey="contact"
                  sortKey="phone"
                  title="Contact"
                  className="min-w-[110px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('phone')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 5. GMB */}
                <TableColumnHeader
                  columnKey="gmb"
                  sortKey="gmb_status"
                  title="GMB"
                  className="min-w-[95px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('gmb_status')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 6. Website */}
                <TableColumnHeader
                  columnKey="website"
                  sortKey="website_status"
                  title="Website"
                  className="min-w-[95px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('website_status')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 7. Gaps */}
                <TableColumnHeader
                  columnKey="gaps"
                  title="Gaps"
                  className="min-w-[130px]"
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 8. Opportunity */}
                <TableColumnHeader
                  columnKey="opportunity"
                  sortKey="recommended_service"
                  title="Opportunity"
                  className="min-w-[130px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('recommended_service')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 9. Score */}
                <TableColumnHeader
                  columnKey="score"
                  sortKey="lead_score"
                  title="Score"
                  align="center"
                  className="min-w-[80px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('lead_score')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 10. Retainer */}
                <TableColumnHeader
                  columnKey="retainer"
                  sortKey="estimated_retainer"
                  title="Retainer"
                  align="right"
                  className="min-w-[110px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('estimated_retainer')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 11. Stage */}
                <TableColumnHeader
                  columnKey="stage"
                  sortKey="pipeline_stage"
                  title="Stage"
                  align="center"
                  className="min-w-[105px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('pipeline_stage')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 12. Assigned To */}
                <TableColumnHeader
                  columnKey="assignedTo"
                  sortKey="owner"
                  title="Assigned To"
                  className="min-w-[130px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('owner')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 13. 1st Connection Attempt */}
                <TableColumnHeader
                  columnKey="firstConnection"
                  sortKey="first_connection_attempt"
                  title="1st Connection"
                  className="min-w-[125px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('first_connection_attempt' as any)}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                {/* 14. Lead Added */}
                <TableColumnHeader
                  columnKey="leadAdded"
                  sortKey="created_at"
                  title="Lead Added"
                  className="min-w-[110px]"
                  currentSortField={String(sortField)}
                  sortOrder={sortOrder}
                  onSort={() => handleSort('created_at')}
                  filters={columnFilters}
                  activePopoverKey={activePopover?.key || null}
                  onOpenPopover={handleOpenPopover}
                />

                <th className="p-2.5 text-center min-w-[70px] bg-[var(--surface-container)]">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--hud-border-dim)]">
              {paginatedLeads.length === 0 ? (
                <tr>
                  <td colSpan={17} className="p-12 text-center text-[var(--outline)]">
                    <div className="flex flex-col items-center gap-3">
                      <Search className="w-10 h-10 text-slate-600" />
                      <p className="font-semibold text-white">No leads match your current filter criteria.</p>
                      <p className="text-xs text-slate-400">
                        Try adjusting or clearing your column filters or search query.
                      </p>
                      {countActiveColumnFilters(columnFilters) > 0 && (
                        <button
                          type="button"
                          onClick={handleClearAllColumnFilters}
                          className="mt-2 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-sm transition-colors cursor-pointer"
                        >
                          Clear All Column Filters
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                paginatedLeads.map((lead, idx) => {
                  const isSelected = isLeadSelected(lead);
                  const isExpanded = expandedLeadId === lead.lead_id;
                  const unreadInfo =
                    unreadSmsByLead?.[lead.lead_id] ||
                    (lead.id ? unreadSmsByLead?.[String(lead.id)] : undefined);
                  const hasUnreadSms = Boolean(unreadInfo && unreadInfo.unreadCount > 0);

                  return (
                    <React.Fragment key={lead.lead_id || (lead.id ? String(lead.id) : `lead-${idx}`)}>
                      <tr
                        className={`
                        transition-colors group 
                        ${
                          hasUnreadSms
                            ? 'bg-sky-950/35 hover:bg-sky-900/40'
                            : isSelected
                            ? 'bg-[rgba(0,255,157,0.04)] hover:bg-[var(--surface-container)]/40'
                            : 'hover:bg-[var(--surface-container)]/40'
                        }
                        ${
                          (lead.lead_score ?? 0) >= 75
                            ? 'ring-1 ring-inset ring-green-500/30 shadow-[0_0_8px_rgba(34,197,94,0.15)]'
                            : ''
                        }
                      `}
                      >
                        <td
                          className={`p-2.5 text-center ${
                            hasUnreadSms ? 'shadow-[inset_3px_0_0_0_rgb(56,189,248)]' : ''
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedLeadId(isExpanded ? null : lead.lead_id)
                            }
                            className="cursor-pointer"
                          >
                            {isExpanded ? (
                              <ChevronUp className="w-3.5 h-3.5 text-[var(--outline)]" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5 text-[var(--outline)]" />
                            )}
                          </button>
                        </td>
                        <td className="p-2.5 text-center">
                          <input
                            type="checkbox"
                            aria-label={`Select lead ${lead.business_name}`}
                            checked={isSelected}
                            onChange={(e) => {
                              e.stopPropagation();
                              handleSelectRow(lead);
                            }}
                            className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                          />
                        </td>
                        <td className="p-2.5 font-mono text-[10px] text-slate-400">
                          {lead.id || lead.lead_id}
                        </td>
                        <td className="p-2.5 min-w-[170px]">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectLead(lead);
                            }}
                            aria-label={`Open lead ${lead.business_name}`}
                            className={`min-h-[44px] text-left group-hover:text-[var(--secondary)] flex items-center gap-1.5 ${
                              hasUnreadSms ? 'font-extrabold text-white' : 'font-bold text-slate-100'
                            }`}
                          >
                            <span className="truncate max-w-[150px]">
                              {lead.business_name}
                            </span>
                            {hasUnreadSms && unreadInfo && (
                              <span
                                title={`${unreadInfo.unreadCount} unread inbound SMS`}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wide bg-sky-500/20 text-sky-300 border border-sky-400/40 flex-shrink-0"
                              >
                                <MessageSquare className="w-2.5 h-2.5 text-sky-400" />
                                <span>NEW</span>
                                {unreadInfo.unreadCount > 1 && (
                                  <span className="font-mono">{unreadInfo.unreadCount}</span>
                                )}
                              </span>
                            )}
                            {lead.is_hot_target && (
                              <Flame className="w-3.5 h-3.5 text-amber-400 fill-amber-400 flex-shrink-0" />
                            )}
                          </button>
                          {hasUnreadSms && unreadInfo?.latestMessage && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectLead(lead);
                              }}
                              title={unreadInfo.latestMessage}
                              aria-label={`Open lead ${lead.business_name}, latest message: ${unreadInfo.latestMessage}`}
                              className="block min-h-[44px] text-left mt-0.5 truncate max-w-[190px] text-[11px] text-sky-300 font-normal"
                            >
                              "{unreadInfo.latestMessage}"
                            </button>
                          )}
                        </td>
                        <td className="p-2.5 text-[var(--on-surface-variant)] whitespace-nowrap">
                          {lead.city || '—'}
                        </td>
                        <td className="p-2.5 whitespace-nowrap text-[var(--on-surface-variant)] font-mono text-[11px]">
                          {lead.phone || '—'}
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          <span
                            className={`text-xs px-1.5 py-0.5 rounded font-medium ${
                              !lead.gmb_status || lead.gmb_status === 'No GMB'
                                ? 'bg-rose-900/40 text-rose-300'
                                : lead.gmb_status === 'Thin GMB'
                                ? 'bg-amber-900/40 text-amber-300'
                                : 'bg-emerald-900/40 text-emerald-300'
                            }`}
                          >
                            {lead.gmb_status || 'No GMB'}
                          </span>
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          <span
                            className={`text-xs px-1.5 py-0.5 rounded font-medium ${
                              lead.website_status === 'No Website'
                                ? 'bg-rose-900/40 text-rose-300'
                                : 'text-[var(--outline)]'
                            }`}
                          >
                            {lead.website_status || 'Active'}
                          </span>
                        </td>
                        <td className="p-2.5 min-w-[130px]">
                          <span className="text-[var(--on-surface-variant)] text-[11px] leading-tight">
                            {lead.gaps?.slice(0, 2).join(', ') || '—'}
                            {lead.gaps && lead.gaps.length > 2
                              ? ` +${lead.gaps.length - 2}`
                              : ''}
                          </span>
                        </td>
                        <td className="p-2.5 min-w-[130px]">
                          <span className="text-[var(--on-surface-variant)] text-[11px]">
                            {lead.recommended_service || '—'}
                          </span>
                        </td>
                        <td className="p-2.5 text-center font-mono font-bold text-[var(--on-surface)]">
                          <span
                            className={`inline-block px-1.5 py-0.5 rounded text-xs font-bold ${
                              lead.lead_score >= 80
                                ? 'text-emerald-300 bg-emerald-950/40'
                                : lead.lead_score >= 60
                                ? 'text-amber-300 bg-amber-950/40'
                                : 'text-slate-300'
                            }`}
                          >
                            {lead.lead_score}
                          </span>
                        </td>
                        <td className="p-2.5 text-right whitespace-nowrap font-mono text-[var(--primary-container)] text-xs">
                          ${(lead.estimated_retainer || 0).toLocaleString()}/mo
                        </td>
                        <td className="p-2.5 text-center min-w-[115px]">
                          <select
                            aria-label={`Stage for ${lead.business_name}`}
                            value={lead.pipeline_stage}
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                              const next = e.target.value as PipelineStage;
                              if (next !== lead.pipeline_stage) {
                                void onBulkUpdateStage([lead.lead_id], next);
                              }
                            }}
                            className={`text-[10px] px-1.5 py-0.5 rounded-md border font-medium whitespace-nowrap cursor-pointer focus:outline-none focus:ring-1 focus:ring-indigo-500 ${stageBadgeClass(
                              lead.pipeline_stage
                            )}`}
                          >
                            {![
                              'New Lead',
                              'Contacted',
                              'Audit Sent',
                              'Proposal Sent',
                              'Won',
                              'Retainer',
                              'Fail SMS',
                              'Archived',
                            ].includes(lead.pipeline_stage) &&
                              lead.pipeline_stage && (
                                <option value={lead.pipeline_stage}>{lead.pipeline_stage}</option>
                              )}
                            <option value="New Lead">New Lead</option>
                            <option value="Contacted">Contacted</option>
                            <option value="Audit Sent">Audit Sent</option>
                            <option value="Proposal Sent">Proposal Sent</option>
                            <option value="Won">Won</option>
                            <option value="Retainer">Retainer</option>
                            <option value="Fail SMS">Fail SMS</option>
                            <option value="Archived">Archived</option>
                          </select>
                        </td>
                        <td className="p-2.5 min-w-[130px]">
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded-md font-medium truncate max-w-[120px] block ${ownerBadgeColor(
                              lead.owner || ''
                            )}`}
                          >
                            {lead.owner || 'Unassigned'}
                          </span>
                        </td>
                        <td className="p-2.5 text-[10px] text-slate-500 whitespace-nowrap">
                          {(() => {
                            const leadActivities = activities
                              .filter(
                                (a) =>
                                  a.lead_id === lead.lead_id ||
                                  (a.metadata as any)?.publicLeadId === lead.lead_id
                              )
                              .sort(
                                (a, b) =>
                                  new Date(a.timestamp).getTime() -
                                  new Date(b.timestamp).getTime()
                              );
                            const firstContact = leadActivities.find(
                              (a) =>
                                [
                                  'call_attempted',
                                  'call_completed',
                                  'call_connected',
                                  'call_started',
                                  'ai_call_made',
                                  'sms_sent',
                                ].includes(a.type) &&
                                !(
                                  a.type === 'sms_sent' &&
                                  String((a.metadata as any)?.status || '').toUpperCase() === 'FAILED'
                                )
                            );
                            const isSmsFirst =
                              lead.first_connection_label === 'SMS-1' ||
                              firstContact?.type === 'sms_sent';

                            if (isSmsFirst) {
                              const ts = firstContact?.timestamp || lead.first_connection_attempt;
                              const titleStr = ts
                                ? `${new Date(ts).toLocaleDateString()} ${new Date(
                                    ts
                                  ).toLocaleTimeString([], {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })}`
                                : 'SMS-1';
                              return (
                                <span
                                  title={titleStr}
                                  className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 font-mono font-bold text-[10px]"
                                >
                                  SMS-1
                                </span>
                              );
                            }

                            const ts = firstContact?.timestamp || lead.first_connection_attempt;
                            return ts
                              ? `${new Date(ts).toLocaleDateString()} ${new Date(
                                  ts
                                ).toLocaleTimeString([], {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}`
                              : 'N/A';
                          })()}
                        </td>
                        <td className="p-2.5 text-[10px] text-slate-400 font-mono whitespace-nowrap">
                          {lead.created_at
                            ? new Date(lead.created_at).toLocaleDateString()
                            : '—'}
                        </td>
                        <td className="p-2.5 text-center min-w-[70px]">
                          <div className="flex gap-2 justify-center items-center">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectLead(lead);
                              }}
                              className="text-xs text-[var(--secondary)] hover:text-white font-semibold cursor-pointer"
                            >
                              View
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (window.confirm(`Delete lead "${lead.business_name}"?`)) {
                                  if (onDeleteLead) {
                                    onDeleteLead(lead.lead_id, pageContext);
                                  } else {
                                    onBulkDelete([lead.lead_id], pageContext);
                                  }
                                }
                              }}
                              className="text-rose-400 hover:text-rose-300 cursor-pointer"
                              title="Delete Lead"
                             aria-label="Delete Lead">
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr className="bg-slate-950/60">
                          <td colSpan={17} className="px-6 py-3">
                            <div className="text-xs text-slate-300 grid grid-cols-2 md:grid-cols-4 gap-3">
                              <div>
                                <span className="text-slate-500 font-semibold">GMB:</span>{' '}
                                {lead.gmb_rating && lead.gmb_review_count ? (
                                  `${lead.gmb_status} (${lead.gmb_rating} ★, ${lead.gmb_review_count} reviews)`
                                ) : (
                                  <span className="text-rose-400 font-bold">
                                    No Google Presence
                                  </span>
                                )}
                              </div>
                              <div>
                                <span className="text-slate-500 font-semibold">Website:</span>{' '}
                                {lead.website || 'No Website'}
                              </div>
                              <div>
                                <span className="text-slate-500 font-semibold">Yelp URL:</span>{' '}
                                {lead.yelp_url && validateYelpUrl(lead.yelp_url).valid && validateYelpUrl(lead.yelp_url).normalized ? (
                                  <a
                                    href={toAccessibleYelpHref(validateYelpUrl(lead.yelp_url).normalized!)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onClick={(e) => e.stopPropagation()}
                                    className="text-indigo-400 hover:underline"
                                  >
                                    {lead.yelp_url}
                                  </a>
                                ) : (
                                  lead.yelp_url || 'Not provided'
                                )}
                              </div>
                              <div>
                                <span className="text-slate-500 font-semibold">All Gaps:</span>{' '}
                                {lead.gaps?.join(', ') || '—'}
                              </div>
                              <div>
                                <span className="text-slate-500 font-semibold">Email:</span>{' '}
                                {lead.email || '—'}
                              </div>
                              <div>
                                <span className="text-slate-500 font-semibold">Niche:</span>{' '}
                                {lead.niche || '—'}
                              </div>
                              <div>
                                <span className="text-slate-500 font-semibold">State:</span>{' '}
                                {lead.state || '—'}
                              </div>
                              <div>
                                <span className="text-slate-500 font-semibold">Retainer:</span> $
                                {(lead.estimated_retainer || 0).toLocaleString()}/mo
                              </div>
                              <div>
                                <span className="text-slate-500 font-semibold">Assigned:</span>{' '}
                                {lead.owner || 'Unassigned'}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Bottom Pagination */}
        <div className="p-3.5 border-t border-slate-800 bg-slate-900/40 flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--outline)]">
          <div className="flex items-center gap-4">
            <div>
              Showing{' '}
              <span className="font-semibold text-white font-mono">
                {sortedLeads.length === 0 ? 0 : (currentPage - 1) * pageSize + 1}–
                {Math.min(currentPage * pageSize, displayTotal)}
              </span>{' '}
              of <span className="font-semibold text-white font-mono">{displayTotal}</span> leads
            </div>
            <div className="flex items-center gap-1.5 text-slate-400">
              <span>Rows:</span>
              <select
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setCurrentPage(1);
                }}
                className="bg-slate-800 border border-slate-700 text-slate-200 text-xs rounded px-2 py-0.5 cursor-pointer focus:outline-none focus:ring-1 focus:ring-indigo-500 font-mono"
               aria-label="Page size">
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100 (Default)</option>
                <option value={200}>200</option>
              </select>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              disabled={currentPage <= 1}
              onClick={() => {
                setCurrentPage(Math.max(1, currentPage - 1));
              }}
              className="mca-touch flex items-center justify-center rounded bg-[var(--surface-container)] hover:bg-[var(--surface-container-high)] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
              title="Previous Page"
             aria-label="Previous Page">
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="font-mono text-[var(--on-surface-variant)]">
              Page {currentPage} of {totalPages}
            </span>
            <button
              disabled={currentPage >= totalPages}
              onClick={() => {
                setCurrentPage(Math.min(totalPages, currentPage + 1));
              }}
              className="mca-touch flex items-center justify-center rounded bg-[var(--surface-container)] hover:bg-[var(--surface-container-high)] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
              title="Next Page"
             aria-label="Next Page">
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Popover */}
      {activePopover && (
        <TableHeaderFilterPopover
          columnKey={activePopover.key}
          title={activePopover.title}
          isOpen={Boolean(activePopover)}
          onClose={() => setActivePopover(null)}
          triggerRef={activePopover.ref}
          filters={columnFilters}
          onApply={handleApplyColumnFilter}
          onClear={handleClearColumnFilter}
          leads={leads}
          activities={activities}
        />
      )}

      {/* Bulk Reassign Modal */}
      {showBulkReassignModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white">
                  Bulk Assign {selectedOnPageCount} Leads
                </h3>
                <p className="text-xs text-[var(--outline)] mt-0.5">
                  Reassign selected leads to a sales team member
                </p>
              </div>
              <button
                onClick={() => setShowBulkReassignModal(false)}
                className="text-[var(--outline)] hover:text-white"
               aria-label="Close">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2">
              <label className="text-xs text-slate-300 font-semibold block">
                Select Sales Team Member:
              </label>
              {teamMembers.length === 0 ? (
                <p className="text-xs text-[var(--outline)] italic">Loading team members…</p>
              ) : (
                <select
                  value={selectedMemberId}
                  onChange={(e) => setSelectedMemberId(e.target.value)}
                  className="w-full bg-[var(--surface-container)] border border-[var(--hud-border-bright)] rounded-lg p-2.5 text-xs text-[var(--on-surface)] focus:outline-none focus:border-indigo-500"
                 aria-label="Selected member id">
                  <option value="">— Select a team member —</option>
                  {teamMembers.map((m) => (
                    <option key={m.id} value={String(m.id)}>
                      {m.displayName} ({m.role})
                    </option>
                  ))}
                </select>
              )}
            </div>

            {assignError && (
              <div className="flex items-center gap-2 text-xs text-rose-400 bg-rose-950/40 border border-rose-800/50 rounded-lg px-3 py-2">
                <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
                {assignError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => {
                  setShowBulkReassignModal(false);
                  setAssignError(null);
                }}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 text-xs font-semibold hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                disabled={!selectedMemberId || isAssigning}
                onClick={handleBulkReassign}
                className="px-4 py-1.5 rounded-lg bg-sky-600 text-white text-xs font-semibold hover:bg-sky-500 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
              >
                {isAssigning ? (
                  <>
                    <span className="animate-spin inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full" />{' '}
                    Assigning…
                  </>
                ) : (
                  <>
                    <UserCheck className="w-3.5 h-3.5" /> Assign {totalSelectedCount} Leads
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Stage Modal */}
      {showBulkStageModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (isBulkUpdating || allFilteredSelectedIds.length === 0) return;
              setIsBulkUpdating(true);
              try {
                const res = await onBulkUpdateStage(allFilteredSelectedIds, bulkStageTarget);
                if (res && res.success === false) {
                  return;
                }
                onSelectionChange(new Set());
                setShowBulkStageModal(false);
              } finally {
                setIsBulkUpdating(false);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !isBulkUpdating) {
                setShowBulkStageModal(false);
              }
            }}
            className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-white">
                Bulk Update Stage ({totalSelectedCount} Leads)
              </h3>
              <button
                type="button"
                disabled={isBulkUpdating}
                onClick={() => setShowBulkStageModal(false)}
                className="text-[var(--outline)] hover:text-white disabled:opacity-50"
               aria-label="Close">
                <X className="w-4 h-4" />
              </button>
            </div>
            <select
              autoFocus
              value={bulkStageTarget}
              disabled={isBulkUpdating}
              onChange={(e) => setBulkStageTarget(e.target.value as PipelineStage)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              className="w-full bg-[var(--surface-container)] border border-[var(--hud-border-bright)] rounded-lg p-2.5 text-xs text-[var(--on-surface)]"
             aria-label="Bulk stage target">
              <option value="New Lead">New Lead</option>
              <option value="Contacted">Contacted</option>
              <option value="Audit Sent">Audit Sent</option>
              <option value="Proposal Sent">Proposal Sent</option>
              <option value="Won">Won</option>
              <option value="Retainer">Retainer</option>
              <option value="Fail SMS">Fail SMS</option>
              <option value="Archived">Archived</option>
            </select>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={isBulkUpdating}
                onClick={() => setShowBulkStageModal(false)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 text-xs font-semibold disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isBulkUpdating || allFilteredSelectedIds.length === 0}
                className="px-4 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-500 disabled:opacity-50"
              >
                {isBulkUpdating ? 'Updating...' : 'Update Leads'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Confirm Delete */}
      {showConfirmDelete && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl space-y-4">
            <div className="flex items-center gap-3 text-rose-400">
              <AlertCircle className="w-6 h-6" />
              <h3 className="text-sm font-bold text-white">
                Delete {totalSelectedCount} Selected Lead{totalSelectedCount === 1 ? '' : 's'}?
              </h3>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              This will delete all {totalSelectedCount} selected lead{totalSelectedCount === 1 ? '' : 's'} across all selected pages. Unselected leads will not be affected.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setShowConfirmDelete(false)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                onClick={async () => {
                  if (allFilteredSelectedIds.length === 0) {
                    setShowConfirmDelete(false);
                    return;
                  }
                  const res = await onBulkDelete(allFilteredSelectedIds, pageContext);
                  if (!res || res.success) {
                    const deleted = res && 'deletedIds' in res ? res.deletedIds : allFilteredSelectedIds;
                    onSelectionChange(
                      removeDeletedIdsFromSelection(selectedLeadIds, deleted, allFilteredSelectedLeads)
                    );
                  }
                  setShowConfirmDelete(false);
                }}
                className="px-4 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-semibold hover:bg-rose-500"
              >
                Confirm Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {showColumnConverter && (
        <Suspense fallback={null}>
          <ExcelColumnConverterModal
            isOpen={showColumnConverter}
            onClose={() => setShowColumnConverter(false)}
            existingLeads={leads}
            onImportComplete={(imported, source, count) => {
              if (onImportComplete) onImportComplete(imported, source, count);
              setShowColumnConverter(false);
            }}
          />
        </Suspense>
      )}

      {showDuplicateCleanup && (
        <Suspense fallback={null}>
          <DuplicateCleanupModal
            isOpen={showDuplicateCleanup}
            onClose={() => setShowDuplicateCleanup(false)}
            onLeadsChanged={onRefreshData}
          />
        </Suspense>
      )}
    </div>
  );
};
