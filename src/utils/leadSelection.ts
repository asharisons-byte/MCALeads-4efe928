import { Lead, ActivityEvent, ViewFilterType } from '../types';
import { ColumnFilters, evaluateLeadAgainstFilters } from '../types/tableFilters.js';

export interface LeadPageQueryContext {
  page: number;
  pageSize: number;
  view?: ViewFilterType | string;
  sortField?: string;
  sortOrder?: 'asc' | 'desc';
  searchQuery?: string;
  stages?: string[];
  locations?: string[];
  columnFilters?: ColumnFilters;
}

export interface BulkDeleteResult {
  success: boolean;
  deletedCount: number;
  deletedIds: string[];
  invalidIds?: string[];
  error?: string;
  message?: string;
}

const ALLOWED_SORT_FIELDS = new Set<string>([
  'id',
  'lead_id',
  'business_name',
  'city',
  'phone',
  'gmb_status',
  'website_status',
  'recommended_service',
  'lead_score',
  'estimated_retainer',
  'pipeline_stage',
  'owner',
  'first_connection_attempt',
  'created_at',
  'updated_at',
]);

export function getCanonicalLeadId(lead: {
  lead_id?: string;
  leadId?: string;
  id?: number | string | null;
}): string {
  if (lead?.lead_id) return String(lead.lead_id);
  if (lead?.leadId) return String(lead.leadId);
  if (lead?.id !== undefined && lead?.id !== null) return String(lead.id);
  return '';
}

export function leadMatchesId(
  lead: { lead_id?: string; leadId?: string; id?: number | string | null },
  targetId: string
): boolean {
  if (!targetId) return false;
  const normalized = String(targetId).trim();
  if (!normalized) return false;
  if (lead?.lead_id && String(lead.lead_id) === normalized) return true;
  if (lead?.leadId && String(lead.leadId) === normalized) return true;
  if (lead?.id !== undefined && lead?.id !== null && String(lead.id) === normalized) return true;
  return false;
}

export function normalizePageContext(
  context?: Partial<LeadPageQueryContext> | null
): LeadPageQueryContext {
  const rawPage = Number(context?.page);
  const rawPageSize = Number(context?.pageSize);
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const pageSize =
    Number.isInteger(rawPageSize) && rawPageSize >= 1 && rawPageSize <= 500 ? rawPageSize : 100;
  const sortField =
    typeof context?.sortField === 'string' && ALLOWED_SORT_FIELDS.has(context.sortField)
      ? context.sortField
      : 'lead_score';
  const sortOrder = context?.sortOrder === 'asc' ? 'asc' : 'desc';

  return {
    page,
    pageSize,
    view: typeof context?.view === 'string' && context.view ? context.view : 'All Leads',
    sortField,
    sortOrder,
    searchQuery: typeof context?.searchQuery === 'string' ? context.searchQuery : '',
    stages: Array.isArray(context?.stages)
      ? context.stages.filter((s): s is string => typeof s === 'string')
      : [],
    locations: Array.isArray(context?.locations)
      ? context.locations.filter((s): s is string => typeof s === 'string')
      : [],
    columnFilters:
      context?.columnFilters && typeof context.columnFilters === 'object'
        ? context.columnFilters
        : {},
  };
}

/**
 * Mirrors the exact global search, header filters, view tab, column filters,
 * and sorting applied in App.tsx + LeadsTable.tsx.
 */
export function filterAndSortLeads(
  leads: Lead[],
  context: Omit<LeadPageQueryContext, 'page' | 'pageSize'>,
  activities: ActivityEvent[] = []
): Lead[] {
  let result = leads || [];

  // 1. Global search (App.tsx)
  const searchQuery = typeof context.searchQuery === 'string' ? context.searchQuery.trim() : '';
  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    result = result.filter(
      (l) =>
        l.lead_id?.toLowerCase().includes(q) ||
        l.business_name?.toLowerCase().includes(q) ||
        l.city?.toLowerCase().includes(q) ||
        l.state?.toLowerCase().includes(q) ||
        l.county?.toLowerCase().includes(q) ||
        l.contact_name?.toLowerCase().includes(q) ||
        l.email?.toLowerCase().includes(q) ||
        l.phone?.toLowerCase().includes(q) ||
        l.gmb_status?.toLowerCase().includes(q) ||
        l.website?.toLowerCase().includes(q) ||
        l.yelp_url?.toLowerCase().includes(q) ||
        l.gaps?.some((g) => g.toLowerCase().includes(q)) ||
        l.opportunity_angle?.toLowerCase().includes(q) ||
        l.recommended_service?.toLowerCase().includes(q) ||
        String(l.lead_score).includes(q) ||
        String(l.estimated_retainer).includes(q) ||
        l.pipeline_stage?.toLowerCase().includes(q) ||
        l.owner?.toLowerCase().includes(q) ||
        new Date(l.created_at).toLocaleDateString().toLowerCase().includes(q)
    );
  }

  // 2. Global header stage & location filters (App.tsx)
  if (context.stages && context.stages.length > 0) {
    result = result.filter((lead) =>
      context.stages!.includes(lead.pipeline_stage || 'Unknown')
    );
  }
  if (context.locations && context.locations.length > 0) {
    result = result.filter((lead) => context.locations!.includes(lead.city || 'Unknown'));
  }

  // 3. View filter & column header filters (LeadsTable.tsx)
  const currentView = context.view || 'All Leads';
  const columnFilters = context.columnFilters || {};
  const filtered = result.filter((l) => {
    if (currentView === 'Hot Leads' && !l.is_hot_target) return false;
    if (currentView === 'No Website' && l.website_status !== 'No Website') return false;
    if (
      currentView === 'No GMB' &&
      l.gmb_status !== 'No GMB' &&
      l.gmb_status !== 'Thin GMB'
    ) {
      return false;
    }
    if (currentView === 'No Google Ads' && l.google_ads_status !== 'No Ads') return false;
    if (currentView === 'No Meta Pixel' && l.meta_pixel_status !== 'No Pixel') return false;
    if (currentView === 'High Value' && (l.estimated_retainer || 0) < 2400) return false;
    if (
      currentView === 'Needs Follow-Up' &&
      l.pipeline_stage !== 'Contacted' &&
      l.pipeline_stage !== 'Audit Sent'
    ) {
      return false;
    }
    if (currentView === 'New Leads' && l.pipeline_stage !== 'New Lead') return false;

    if (!evaluateLeadAgainstFilters(l, columnFilters, activities)) {
      return false;
    }

    return true;
  });

  // 4. Sorting (LeadsTable.tsx)
  const sortField = (
    context.sortField && ALLOWED_SORT_FIELDS.has(context.sortField)
      ? context.sortField
      : 'lead_score'
  ) as keyof Lead;
  const sortOrder = context.sortOrder === 'asc' ? 'asc' : 'desc';

  return [...filtered].sort((a, b) => {
    let aVal: any = a[sortField];
    let bVal: any = b[sortField];
    if (typeof aVal === 'string') aVal = aVal.toLowerCase();
    if (typeof bVal === 'string') bVal = bVal.toLowerCase();
    if (aVal === undefined || aVal === null) return 1;
    if (bVal === undefined || bVal === null) return -1;
    if (aVal < bVal) return sortOrder === 'asc' ? -1 : 1;
    if (aVal > bVal) return sortOrder === 'asc' ? 1 : -1;
    return 0;
  });
}

export function getPaginatedPageLeads(
  sortedLeads: Lead[],
  page: number,
  pageSize: number = 100,
  options?: { clampPage?: boolean }
): {
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
  pageLeads: Lead[];
} {
  const safePageSize =
    Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= 500 ? pageSize : 100;
  const totalCount = sortedLeads.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / safePageSize));
  const requestedPage = Number.isInteger(page) && page >= 1 ? page : 1;

  if (options?.clampPage === false && requestedPage > totalPages) {
    return {
      page: requestedPage,
      pageSize: safePageSize,
      totalCount,
      totalPages,
      pageLeads: [],
    };
  }

  const effectivePage = Math.min(Math.max(1, requestedPage), totalPages);
  const start = (effectivePage - 1) * safePageSize;
  return {
    page: effectivePage,
    pageSize: safePageSize,
    totalCount,
    totalPages,
    pageLeads: sortedLeads.slice(start, start + safePageSize),
  };
}

/**
 * Selects or clears ONLY the leads currently rendered on the active page.
 */
export function selectAllOnCurrentPage(pageLeads: Lead[], checked: boolean): Set<string> {
  if (!checked) {
    return new Set<string>();
  }
  const next = new Set<string>();
  for (const lead of pageLeads) {
    const id = getCanonicalLeadId(lead);
    if (id) next.add(id);
  }
  return next;
}

/**
 * Toggles a single row while strictly purging any stale IDs not on the current page.
 */
export function toggleRowSelectionOnCurrentPage(
  pageLeads: Lead[],
  currentSelection: Set<string>,
  targetLead: Lead
): Set<string> {
  const next = new Set<string>();

  // Intersect existing selection with current page leads only
  for (const pageLead of pageLeads) {
    const canonical = getCanonicalLeadId(pageLead);
    if (!canonical) continue;
    const wasSelected =
      currentSelection.has(canonical) ||
      (pageLead.id !== undefined && pageLead.id !== null && currentSelection.has(String(pageLead.id)));
    if (wasSelected) {
      next.add(canonical);
    }
  }

  // Only toggle if targetLead actually belongs to the current page
  const targetOnPage = pageLeads.find((l) => {
    const id = getCanonicalLeadId(targetLead);
    return id ? leadMatchesId(l, id) : l === targetLead;
  });

  if (!targetOnPage) {
    return next;
  }

  const targetCanonical = getCanonicalLeadId(targetOnPage);
  if (!targetCanonical) return next;

  if (next.has(targetCanonical)) {
    next.delete(targetCanonical);
  } else {
    next.add(targetCanonical);
  }

  return next;
}

export function getSelectedLeadsForCurrentPage(
  pageLeads: Lead[],
  selectedLeadIds: Set<string>
): Lead[] {
  if (!selectedLeadIds || selectedLeadIds.size === 0 || !pageLeads || pageLeads.length === 0) {
    return [];
  }
  return pageLeads.filter(
    (lead) =>
      (lead.lead_id && selectedLeadIds.has(lead.lead_id)) ||
      ((lead as any).leadId && selectedLeadIds.has(String((lead as any).leadId))) ||
      (lead.id !== undefined && lead.id !== null && selectedLeadIds.has(String(lead.id)))
  );
}

export function getSelectedLeadIdsForCurrentPage(
  pageLeads: Lead[],
  selectedLeadIds: Set<string>
): string[] {
  return getSelectedLeadsForCurrentPage(pageLeads, selectedLeadIds)
    .map(getCanonicalLeadId)
    .filter(Boolean);
}

/**
 * Verifies that every submitted ID belongs strictly to the current page's displayed/authorized leads.
 */
export function verifyAllSelectedIdsBelongToPage(
  submittedIds: string[],
  pageLeads: Lead[]
): {
  valid: boolean;
  validIds: string[];
  invalidIds: string[];
} {
  if (!Array.isArray(submittedIds) || submittedIds.length === 0) {
    return { valid: false, validIds: [], invalidIds: [] };
  }

  const uniqueSubmitted = Array.from(
    new Set(
      submittedIds
        .map((id) => (typeof id === 'string' || typeof id === 'number' ? String(id).trim() : ''))
        .filter(Boolean)
    )
  );

  if (uniqueSubmitted.length === 0) {
    return { valid: false, validIds: [], invalidIds: [] };
  }

  const validIds: string[] = [];
  const invalidIds: string[] = [];
  const seenCanonical = new Set<string>();

  for (const submittedId of uniqueSubmitted) {
    const matched = pageLeads.find((l) => leadMatchesId(l, submittedId));
    if (!matched) {
      invalidIds.push(submittedId);
    } else {
      const canonical = getCanonicalLeadId(matched);
      if (canonical && !seenCanonical.has(canonical)) {
        seenCanonical.add(canonical);
        validIds.push(canonical);
      }
    }
  }

  return {
    valid: validIds.length > 0 && invalidIds.length === 0,
    validIds,
    invalidIds,
  };
}
