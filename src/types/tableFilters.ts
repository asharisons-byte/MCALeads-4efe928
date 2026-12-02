import { Lead, PipelineStage, ActivityEvent } from '../types';

export interface SerialNoFilter {
  operator: 'contains' | 'equals';
  value: string;
}

export interface BusinessFilter {
  operator: 'contains' | 'startsWith' | 'equals';
  value: string;
  hotOnly?: boolean;
  searchAllFields?: boolean;
}

export interface LocationFilter {
  text?: string;
  cities?: string[];
  operator?: 'contains' | 'equals';
}

export interface ContactFilter {
  text?: string;
  operator?: 'contains' | 'equals';
  hasPhone?: boolean | null;
  hasEmail?: boolean | null;
}

export interface GmbFilter {
  statuses?: string[];
  minRating?: number | null;
  minReviews?: number | null;
}

export interface WebsiteFilter {
  statuses?: string[];
  hasWebsite?: boolean | null;
  urlText?: string;
}

export interface GapsFilter {
  selectedGaps?: string[];
  text?: string;
}

export interface OpportunityFilter {
  services?: string[];
  text?: string;
}

export interface ScoreFilter {
  min?: number | null;
  max?: number | null;
  preset?: 'all' | 'high' | 'medium' | 'low' | 'custom';
}

export interface RetainerFilter {
  min?: number | null;
  max?: number | null;
  preset?: 'all' | 'high' | 'medium' | 'low' | 'custom';
}

export interface StageFilter {
  stages?: PipelineStage[];
}

export interface AssignedToFilter {
  owners?: string[];
}

export interface FirstConnectionFilter {
  status?: 'all' | 'attempted' | 'not_attempted';
  fromDate?: string;
  toDate?: string;
}

export interface LeadAddedFilter {
  preset?: 'all' | 'today' | '7days' | '30days' | 'custom';
  fromDate?: string;
  toDate?: string;
}

export interface ColumnFilters {
  serialNo?: SerialNoFilter;
  business?: BusinessFilter;
  location?: LocationFilter;
  contact?: ContactFilter;
  gmb?: GmbFilter;
  website?: WebsiteFilter;
  gaps?: GapsFilter;
  opportunity?: OpportunityFilter;
  score?: ScoreFilter;
  retainer?: RetainerFilter;
  stage?: StageFilter;
  assignedTo?: AssignedToFilter;
  firstConnection?: FirstConnectionFilter;
  leadAdded?: LeadAddedFilter;
}

export interface TableStatePersistence {
  columnFilters: ColumnFilters;
  searchQuery: string;
  currentView: string;
  sortField: keyof Lead;
  sortOrder: 'asc' | 'desc';
  currentPage: number;
  scrollLeft: number;
  scrollTop: number;
}

const STORAGE_KEY = 'mca_leads_table_state_v2';

export function saveTableState(state: Partial<TableStatePersistence>): void {
  try {
    const existing = loadTableState();
    const merged: TableStatePersistence = {
      columnFilters: {},
      searchQuery: '',
      currentView: 'All Leads',
      sortField: 'lead_score',
      sortOrder: 'desc',
      currentPage: 1,
      scrollLeft: 0,
      scrollTop: 0,
      ...existing,
      ...state,
    };
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
  } catch (e) {
    console.warn('[TableState] Failed to save to sessionStorage', e);
  }
}

export function loadTableState(): TableStatePersistence | null {
  try {
    const data = sessionStorage.getItem(STORAGE_KEY);
    if (!data) return null;
    return JSON.parse(data) as TableStatePersistence;
  } catch (e) {
    console.warn('[TableState] Failed to load from sessionStorage', e);
    return null;
  }
}

export function clearTableState(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch (e) {
    console.warn('[TableState] Failed to clear sessionStorage', e);
  }
}

/**
 * Checks whether any column filter has active criteria.
 */
export function hasActiveColumnFilter(filters: ColumnFilters, key: keyof ColumnFilters): boolean {
  const f = filters[key];
  if (!f) return false;

  switch (key) {
    case 'serialNo': {
      const sf = f as SerialNoFilter;
      return Boolean(sf.value?.trim());
    }
    case 'business': {
      const bf = f as BusinessFilter;
      return Boolean(bf.value?.trim() || bf.hotOnly);
    }
    case 'location': {
      const lf = f as LocationFilter;
      return Boolean(lf.text?.trim() || (lf.cities && lf.cities.length > 0));
    }
    case 'contact': {
      const cf = f as ContactFilter;
      return Boolean(cf.text?.trim() || cf.hasPhone !== null && cf.hasPhone !== undefined || cf.hasEmail !== null && cf.hasEmail !== undefined);
    }
    case 'gmb': {
      const gf = f as GmbFilter;
      return Boolean((gf.statuses && gf.statuses.length > 0) || (gf.minRating != null && gf.minRating > 0) || (gf.minReviews != null && gf.minReviews > 0));
    }
    case 'website': {
      const wf = f as WebsiteFilter;
      return Boolean((wf.statuses && wf.statuses.length > 0) || wf.hasWebsite != null || wf.urlText?.trim());
    }
    case 'gaps': {
      const gf = f as GapsFilter;
      return Boolean((gf.selectedGaps && gf.selectedGaps.length > 0) || gf.text?.trim());
    }
    case 'opportunity': {
      const of = f as OpportunityFilter;
      return Boolean((of.services && of.services.length > 0) || of.text?.trim());
    }
    case 'score': {
      const sc = f as ScoreFilter;
      return Boolean((sc.min != null && sc.min > 0) || (sc.max != null && sc.max < 100));
    }
    case 'retainer': {
      const rf = f as RetainerFilter;
      return Boolean((rf.min != null && rf.min > 0) || (rf.max != null && rf.max > 0));
    }
    case 'stage': {
      const st = f as StageFilter;
      return Boolean(st.stages && st.stages.length > 0);
    }
    case 'assignedTo': {
      const af = f as AssignedToFilter;
      return Boolean(af.owners && af.owners.length > 0);
    }
    case 'firstConnection': {
      const fc = f as FirstConnectionFilter;
      return Boolean((fc.status && fc.status !== 'all') || fc.fromDate || fc.toDate);
    }
    case 'leadAdded': {
      const la = f as LeadAddedFilter;
      return Boolean((la.preset && la.preset !== 'all') || la.fromDate || la.toDate);
    }
    default:
      return false;
  }
}

/**
 * Returns total count of active column filters.
 */
export function countActiveColumnFilters(filters: ColumnFilters): number {
  return (Object.keys(filters) as (keyof ColumnFilters)[]).filter((k) => hasActiveColumnFilter(filters, k)).length;
}

/**
 * Returns formatted filter chips for display above the table.
 */
export interface FilterChipInfo {
  key: keyof ColumnFilters;
  label: string;
  valueDescription: string;
}

export function getActiveFilterChips(filters: ColumnFilters): FilterChipInfo[] {
  const chips: FilterChipInfo[] = [];

  if (hasActiveColumnFilter(filters, 'serialNo')) {
    const f = filters.serialNo!;
    chips.push({
      key: 'serialNo',
      label: 'Serial No',
      valueDescription: `${f.operator === 'equals' ? '=' : 'contains'} "${f.value}"`,
    });
  }

  if (hasActiveColumnFilter(filters, 'business')) {
    const f = filters.business!;
    const parts: string[] = [];
    if (f.value?.trim()) {
      parts.push(`${f.operator === 'startsWith' ? 'starts with' : f.operator === 'equals' ? '=' : 'contains'} "${f.value}"`);
    }
    if (f.hotOnly) {
      parts.push('Hot Only 🔥');
    }
    chips.push({
      key: 'business',
      label: f.searchAllFields ? 'Search (All Fields)' : 'Business',
      valueDescription: parts.join(' + '),
    });
  }

  if (hasActiveColumnFilter(filters, 'location')) {
    const f = filters.location!;
    const parts: string[] = [];
    if (f.text?.trim()) parts.push(`"${f.text}"`);
    if (f.cities && f.cities.length > 0) parts.push(f.cities.join(', '));
    chips.push({
      key: 'location',
      label: 'Location',
      valueDescription: parts.join(' | '),
    });
  }

  if (hasActiveColumnFilter(filters, 'contact')) {
    const f = filters.contact!;
    const parts: string[] = [];
    if (f.text?.trim()) parts.push(`"${f.text}"`);
    if (f.hasPhone === true) parts.push('Has Phone');
    if (f.hasPhone === false) parts.push('No Phone');
    if (f.hasEmail === true) parts.push('Has Email');
    if (f.hasEmail === false) parts.push('No Email');
    chips.push({
      key: 'contact',
      label: 'Contact',
      valueDescription: parts.join(', '),
    });
  }

  if (hasActiveColumnFilter(filters, 'gmb')) {
    const f = filters.gmb!;
    const parts: string[] = [];
    if (f.statuses && f.statuses.length > 0) parts.push(f.statuses.join(', '));
    if (f.minRating != null && f.minRating > 0) parts.push(`★ ≥ ${f.minRating}`);
    if (f.minReviews != null && f.minReviews > 0) parts.push(`Reviews ≥ ${f.minReviews}`);
    chips.push({
      key: 'gmb',
      label: 'GMB',
      valueDescription: parts.join(', '),
    });
  }

  if (hasActiveColumnFilter(filters, 'website')) {
    const f = filters.website!;
    const parts: string[] = [];
    if (f.hasWebsite === true) parts.push('Has Website');
    if (f.hasWebsite === false) parts.push('No Website');
    if (f.statuses && f.statuses.length > 0) parts.push(f.statuses.join(', '));
    if (f.urlText?.trim()) parts.push(`"${f.urlText}"`);
    chips.push({
      key: 'website',
      label: 'Website',
      valueDescription: parts.join(', '),
    });
  }

  if (hasActiveColumnFilter(filters, 'gaps')) {
    const f = filters.gaps!;
    const parts: string[] = [];
    if (f.selectedGaps && f.selectedGaps.length > 0) parts.push(f.selectedGaps.join(', '));
    if (f.text?.trim()) parts.push(`"${f.text}"`);
    chips.push({
      key: 'gaps',
      label: 'Gaps',
      valueDescription: parts.join(', '),
    });
  }

  if (hasActiveColumnFilter(filters, 'opportunity')) {
    const f = filters.opportunity!;
    const parts: string[] = [];
    if (f.services && f.services.length > 0) parts.push(f.services.join(', '));
    if (f.text?.trim()) parts.push(`"${f.text}"`);
    chips.push({
      key: 'opportunity',
      label: 'Opportunity',
      valueDescription: parts.join(', '),
    });
  }

  if (hasActiveColumnFilter(filters, 'score')) {
    const f = filters.score!;
    const min = f.min != null ? f.min : 0;
    const max = f.max != null ? f.max : 100;
    chips.push({
      key: 'score',
      label: 'Score',
      valueDescription: `${min} – ${max}`,
    });
  }

  if (hasActiveColumnFilter(filters, 'retainer')) {
    const f = filters.retainer!;
    const minStr = f.min != null && f.min > 0 ? `$${f.min.toLocaleString()}` : '$0';
    const maxStr = f.max != null && f.max > 0 ? `$${f.max.toLocaleString()}` : 'any';
    chips.push({
      key: 'retainer',
      label: 'Retainer',
      valueDescription: `${minStr} – ${maxStr}`,
    });
  }

  if (hasActiveColumnFilter(filters, 'stage')) {
    const f = filters.stage!;
    chips.push({
      key: 'stage',
      label: 'Stage',
      valueDescription: (f.stages || []).join(', '),
    });
  }

  if (hasActiveColumnFilter(filters, 'assignedTo')) {
    const f = filters.assignedTo!;
    chips.push({
      key: 'assignedTo',
      label: 'Assigned To',
      valueDescription: (f.owners || []).join(', '),
    });
  }

  if (hasActiveColumnFilter(filters, 'firstConnection')) {
    const f = filters.firstConnection!;
    const parts: string[] = [];
    if (f.status === 'attempted') parts.push('Attempted');
    if (f.status === 'not_attempted') parts.push('Not Attempted');
    if (f.fromDate) parts.push(`From ${f.fromDate}`);
    if (f.toDate) parts.push(`To ${f.toDate}`);
    chips.push({
      key: 'firstConnection',
      label: '1st Connection',
      valueDescription: parts.join(' '),
    });
  }

  if (hasActiveColumnFilter(filters, 'leadAdded')) {
    const f = filters.leadAdded!;
    let desc: string = f.preset || 'custom';
    if (f.preset === 'today') desc = 'Today';
    else if (f.preset === '7days') desc = 'Last 7 Days';
    else if (f.preset === '30days') desc = 'Last 30 Days';
    else if (f.fromDate || f.toDate) {
      desc = `${f.fromDate || 'start'} to ${f.toDate || 'today'}`;
    }
    chips.push({
      key: 'leadAdded',
      label: 'Lead Added',
      valueDescription: desc,
    });
  }

  return chips;
}

/**
 * Multi-condition filter evaluation logic. Evaluates a lead against all active column filters.
 */
export function evaluateLeadAgainstFilters(
  lead: Lead,
  filters: ColumnFilters,
  activities: ActivityEvent[] = []
): boolean {
  // 1. Serial No
  if (hasActiveColumnFilter(filters, 'serialNo')) {
    const { operator, value } = filters.serialNo!;
    const q = value.trim().toLowerCase();
    const idStr = String(lead.id || '').toLowerCase();
    const leadIdStr = String(lead.lead_id || '').toLowerCase();
    if (operator === 'equals') {
      if (idStr !== q && leadIdStr !== q) return false;
    } else {
      if (!idStr.includes(q) && !leadIdStr.includes(q)) return false;
    }
  }

  // 2. Business / Global Search
  if (hasActiveColumnFilter(filters, 'business')) {
    const { operator, value, hotOnly, searchAllFields } = filters.business!;
    if (hotOnly && !lead.is_hot_target) return false;
    if (value && value.trim()) {
      const q = value.trim().toLowerCase();
      if (searchAllFields) {
        // Global search across: Business Name, Contact Name, Phone, Email, Website, Location, Public Serial No
        const name = (lead.business_name || '').toLowerCase();
        const contact = (lead.contact_name || '').toLowerCase();
        const phone = (lead.phone || '').toLowerCase();
        const email = (lead.email || '').toLowerCase();
        const website = (lead.website || '').toLowerCase();
        const loc = `${lead.city || ''} ${lead.state || ''} ${lead.country || ''} ${lead.address || ''}`.toLowerCase();
        const serial = `${lead.id || ''} ${lead.lead_id || ''}`.toLowerCase();
        const gaps = (lead.gaps || []).join(' ').toLowerCase();

        if (operator === 'equals') {
          const matches = name === q || contact === q || phone === q || email === q || website === q || serial === q;
          if (!matches) return false;
        } else if (operator === 'startsWith') {
          const matches = name.startsWith(q) || contact.startsWith(q) || phone.startsWith(q) || email.startsWith(q) || serial.startsWith(q);
          if (!matches) return false;
        } else {
          const matches =
            name.includes(q) ||
            contact.includes(q) ||
            phone.includes(q) ||
            email.includes(q) ||
            website.includes(q) ||
            loc.includes(q) ||
            serial.includes(q) ||
            gaps.includes(q);
          if (!matches) return false;
        }
      } else {
        const name = (lead.business_name || '').toLowerCase();
        if (operator === 'equals') {
          if (name !== q) return false;
        } else if (operator === 'startsWith') {
          if (!name.startsWith(q)) return false;
        } else {
          if (!name.includes(q)) return false;
        }
      }
    }
  }

  // 3. Location
  if (hasActiveColumnFilter(filters, 'location')) {
    const { text, cities, operator } = filters.location!;
    const city = (lead.city || '').toLowerCase();
    const state = (lead.state || '').toLowerCase();
    const country = (lead.country || '').toLowerCase();

    if (text && text.trim()) {
      const q = text.trim().toLowerCase();
      if (operator === 'equals') {
        if (city !== q && state !== q && country !== q) return false;
      } else {
        if (!city.includes(q) && !state.includes(q) && !country.includes(q)) return false;
      }
    }

    if (cities && cities.length > 0) {
      const cityNormalized = (lead.city || 'Unknown').trim().toLowerCase();
      const matchesCity = cities.some((c) => c.toLowerCase() === cityNormalized);
      if (!matchesCity) return false;
    }
  }

  // 4. Contact
  if (hasActiveColumnFilter(filters, 'contact')) {
    const { text, operator, hasPhone, hasEmail } = filters.contact!;
    if (hasPhone === true && (!lead.phone || !lead.phone.trim())) return false;
    if (hasPhone === false && Boolean(lead.phone && lead.phone.trim())) return false;
    if (hasEmail === true && (!lead.email || !lead.email.trim())) return false;
    if (hasEmail === false && Boolean(lead.email && lead.email.trim())) return false;

    if (text && text.trim()) {
      const q = text.trim().toLowerCase();
      const phone = (lead.phone || '').toLowerCase();
      const email = (lead.email || '').toLowerCase();
      const contact = (lead.contact_name || '').toLowerCase();
      if (operator === 'equals') {
        if (phone !== q && email !== q && contact !== q) return false;
      } else {
        if (!phone.includes(q) && !email.includes(q) && !contact.includes(q)) return false;
      }
    }
  }

  // 5. GMB
  if (hasActiveColumnFilter(filters, 'gmb')) {
    const { statuses, minRating, minReviews } = filters.gmb!;
    const status = lead.gmb_status || 'No GMB';
    if (statuses && statuses.length > 0 && !statuses.includes(status)) {
      return false;
    }
    if (minRating != null && minRating > 0) {
      if ((lead.gmb_rating || 0) < minRating) return false;
    }
    if (minReviews != null && minReviews > 0) {
      if ((lead.gmb_review_count || 0) < minReviews) return false;
    }
  }

  // 6. Website
  if (hasActiveColumnFilter(filters, 'website')) {
    const { statuses, hasWebsite, urlText } = filters.website!;
    const status = lead.website_status || (lead.website ? 'Active' : 'No Website');
    if (hasWebsite === true && (!lead.website || status === 'No Website')) return false;
    if (hasWebsite === false && lead.website && status !== 'No Website') return false;
    if (statuses && statuses.length > 0 && !statuses.includes(status)) {
      return false;
    }
    if (urlText && urlText.trim()) {
      const q = urlText.trim().toLowerCase();
      if (!(lead.website || '').toLowerCase().includes(q)) return false;
    }
  }

  // 7. Gaps
  if (hasActiveColumnFilter(filters, 'gaps')) {
    const { selectedGaps, text } = filters.gaps!;
    const leadGaps = lead.gaps || lead.marketing_gaps || [];
    if (selectedGaps && selectedGaps.length > 0) {
      const hasAny = selectedGaps.some((sg) =>
        leadGaps.some((lg) => lg.toLowerCase() === sg.toLowerCase())
      );
      if (!hasAny) return false;
    }
    if (text && text.trim()) {
      const q = text.trim().toLowerCase();
      const hasText = leadGaps.some((g) => g.toLowerCase().includes(q));
      if (!hasText) return false;
    }
  }

  // 8. Opportunity
  if (hasActiveColumnFilter(filters, 'opportunity')) {
    const { services, text } = filters.opportunity!;
    const rec = (lead.recommended_service || '').toLowerCase();
    if (services && services.length > 0) {
      const matches = services.some((s) => s.toLowerCase() === rec);
      if (!matches) return false;
    }
    if (text && text.trim()) {
      const q = text.trim().toLowerCase();
      if (!rec.includes(q) && !(lead.opportunity_angle || '').toLowerCase().includes(q)) {
        return false;
      }
    }
  }

  // 9. Score
  if (hasActiveColumnFilter(filters, 'score')) {
    const { min, max } = filters.score!;
    const score = lead.lead_score ?? 0;
    if (min != null && score < min) return false;
    if (max != null && score > max) return false;
  }

  // 10. Retainer
  if (hasActiveColumnFilter(filters, 'retainer')) {
    const { min, max } = filters.retainer!;
    const ret = lead.estimated_retainer || 0;
    if (min != null && ret < min) return false;
    if (max != null && ret > max) return false;
  }

  // 11. Stage
  if (hasActiveColumnFilter(filters, 'stage')) {
    const { stages } = filters.stage!;
    if (stages && stages.length > 0) {
      if (!stages.includes(lead.pipeline_stage)) return false;
    }
  }

  // 12. Assigned To
  if (hasActiveColumnFilter(filters, 'assignedTo')) {
    const { owners } = filters.assignedTo!;
    if (owners && owners.length > 0) {
      const owner = lead.owner || 'Unassigned';
      if (!owners.includes(owner)) return false;
    }
  }

  // 13. 1st Connection Attempt
  if (hasActiveColumnFilter(filters, 'firstConnection')) {
    const { status, fromDate, toDate } = filters.firstConnection!;
    const leadActivities = activities
      .filter(
        (a) => a.lead_id === lead.lead_id || (a.metadata as any)?.publicLeadId === lead.lead_id
      )
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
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
    const hasAttempt = Boolean(
      firstContact || lead.first_connection_attempt || lead.first_connection_label
    );
    const attemptTimestamp = firstContact?.timestamp || lead.first_connection_attempt;

    if (status === 'attempted' && !hasAttempt) return false;
    if (status === 'not_attempted' && hasAttempt) return false;

    if (attemptTimestamp && (fromDate || toDate)) {
      const contactTime = new Date(attemptTimestamp).getTime();
      if (fromDate && contactTime < new Date(fromDate).getTime()) return false;
      if (toDate) {
        // end of that day
        const endDay = new Date(toDate);
        endDay.setHours(23, 59, 59, 999);
        if (contactTime > endDay.getTime()) return false;
      }
    }
  }

  // 14. Lead Added
  if (hasActiveColumnFilter(filters, 'leadAdded')) {
    const { preset, fromDate, toDate } = filters.leadAdded!;
    if (lead.created_at) {
      const createdTime = new Date(lead.created_at).getTime();
      const now = Date.now();

      if (preset === 'today') {
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        if (createdTime < todayStart.getTime()) return false;
      } else if (preset === '7days') {
        const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
        if (createdTime < sevenDaysAgo) return false;
      } else if (preset === '30days') {
        const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
        if (createdTime < thirtyDaysAgo) return false;
      } else if (preset === 'custom' || fromDate || toDate) {
        if (fromDate && createdTime < new Date(fromDate).getTime()) return false;
        if (toDate) {
          const endDay = new Date(toDate);
          endDay.setHours(23, 59, 59, 999);
          if (createdTime > endDay.getTime()) return false;
        }
      }
    }
  }

  return true;
}
