import { EventEmitter } from 'events';
import {
  Lead,
  ActivityEvent,
  ImportHistoryItem,
  PipelineStage,
  LeadNote,
  PipelineStageHistoryEntry,
  UpcomingFollowUp,
} from '../types';
import { calculateLeadScore } from './scoringService.js';
import { calculateMultiDimensionalScores } from './leadIntelligenceService.js';
import { auth } from '../lib/firebase.js';
import { validateYelpUrl, resolveYelpUrlAlias } from '../utils/yelpUrl.js';
import { mapDbLeadRowToLead } from '../utils/leadMapper.js';
import type {
  LeadPageQueryContext,
  BulkDeleteResult,
  BulkStageUpdateResult,
} from '../utils/leadSelection.js';

// Centralized Event Emitter
export const leadEvents = new EventEmitter();

const STAGE_ORDER: Record<string, number> = {
  'New Lead': 0,
  'Contacted': 1,
  'Audit Sent': 2,
  'Proposal Sent': 3,
  'Won': 4,
  'Retainer': 5,
  'Fail SMS': 6,
  'Archived': 7,
};

function canTransition(from: string, to: string): boolean {
  return true;
}

// Automatic stage update listener
leadEvents.on('communication_sent', async (leadId: string) => {
  await markLeadContacted(leadId, 'Communication');
});

/**
 * Called whenever an SMS / email / call goes out (manual or AI).
 * Asks the server to move the lead New Lead -> Contacted in the main database
 * (it never touches leads that are already further along), then tells the UI to refresh.
 */
export async function markLeadContacted(
  leadId: string,
  channel: string = 'Outreach',
  previousStage?: string
): Promise<boolean> {
  if (!leadId || String(leadId).startsWith('unlinked:')) return false;

  const isSms = String(channel).toUpperCase().includes('SMS');

  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`/api/leads/${encodeURIComponent(leadId)}/contacted`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ channel }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    const prevNorm = String(previousStage || '')
      .trim()
      .toLowerCase()
      .replace(/[-_\s]+/g, ' ');
    const prevWasNew = !previousStage || prevNorm === 'new lead' || prevNorm === 'new';
    const becameContacted =
      Boolean(data?.changed) ||
      (prevWasNew && data?.status === 'Contacted');

    if (becameContacted) {
      addActivity({
        id: `act-contacted-${Date.now()}`,
        activity_id: `act-contacted-${Date.now()}`,
        lead_id: leadId,
        lead_name: '',
        timestamp: new Date().toISOString(),
        type: 'pipeline_stage_changed',
        activity_type: 'pipeline_stage_changed',
        channel: 'PIPELINE',
        title: 'Stage Changed to Contacted',
        description: `Automatically advanced from New Lead to Contacted after ${channel} outreach.`,
        author: 'CRM Automation',
        source: 'CRM Automation',
        metadata: { previous_stage: 'New Lead', new_stage: 'Contacted', reason: `${channel} outreach` },
      } as ActivityEvent);
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('lead-stage-changed', {
          detail: {
            leadId,
            changed: Boolean(data?.changed) || becameContacted,
            status: data?.status || (prevWasNew ? 'Contacted' : previousStage),
            channel,
            firstConnectionAttempt: data?.firstConnectionAttempt,
            firstConnectionLabel: data?.firstConnectionLabel || (isSms ? 'SMS-1' : undefined),
          },
        })
      );
    }
    return Boolean(data?.changed) || data?.status === 'Contacted';
  } catch (e) {
    console.warn('markLeadContacted failed', e);
    return false;
  }
}

// NEON POSTGRESQL IS THE SINGLE SOURCE OF TRUTH
// No localStorage, no seed data, no fallbacks

// Constants for localStorage keys (fallback only)
const ACTIVITIES_KEY = 'mca_leads_activities';
const IMPORT_HISTORY_KEY = 'mca_leads_import_history';
const MAX_LOCAL_ACTIVITIES = 250;
const MAX_LOCAL_IMPORT_HISTORY = 50;

function writeLocalStorageArrayCapped(key: string, items: any[], maxItems: number): void {
  if (typeof localStorage === 'undefined') return;
  let candidate = items.slice(0, maxItems);
  while (candidate.length >= 0) {
    try {
      localStorage.setItem(key, JSON.stringify(candidate));
      return;
    } catch (e: any) {
      if (candidate.length <= 1) {
        try {
          localStorage.setItem(key, '[]');
        } catch {}
        console.warn(`Failed to write ${key} within localStorage quota`, e);
        return;
      }
      candidate = candidate.slice(0, Math.floor(candidate.length / 2));
    }
  }
}

// Cloud SQL Database Synchronization State
let isDbSyncing = false;
let lastDbSyncTime: string | null = null;
let dbSyncStatus: 'connected' | 'syncing' | 'offline' = 'connected';
const inFlightGetLeadsByKey = new Map<string, Promise<Lead[]>>();
let lastLeadsFetchError: string | null = null;
let lastLeadUpdateError: string | null = null;

export function getLastLeadsFetchError(): string | null {
  return lastLeadsFetchError;
}

export function getLastLeadUpdateError(): string | null {
  return lastLeadUpdateError;
}

export function getDatabaseSyncStatus() {
  return {
    status: dbSyncStatus,
    lastSync: lastDbSyncTime,
    isSyncing: isDbSyncing,
    engine: 'Cloud SQL PostgreSQL 16',
    region: 'europe-west3',
    tier: 'Enterprise Database Foundation',
  };
}

// Background API helper that never throws or blocks UI execution
async function getAuthToken(): Promise<string | null> {
  try {
    return auth?.currentUser ? await auth.currentUser.getIdToken() : null;
  } catch {
    return null;
  }
}

async function bgApiCall(endpoint: string, method = 'GET', data?: any): Promise<any> {
  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(endpoint, {
      method,
      headers,
      body: data ? JSON.stringify(data) : undefined,
    });
    if (res.ok) {
      dbSyncStatus = 'connected';
      lastDbSyncTime = new Date().toISOString();
      return await res.json();
    }
  } catch (e) {
    // Graceful offline fallback
    dbSyncStatus = 'offline';
  }
  return null;
}

export function mapDbLeadToModel(dbLead: any): Lead {
  return mapDbLeadRowToLead(dbLead);
}

export async function syncWithDatabase(): Promise<Lead[]> {
  if (isDbSyncing) return [];
  isDbSyncing = true;
  dbSyncStatus = 'syncing';

  try {
    const health = await bgApiCall('/api/health');
    if (health) {
      lastDbSyncTime = new Date().toISOString();
      dbSyncStatus = 'connected';
    }

    // Fetch ALL leads from Neon database - single source of truth
    const res = await bgApiCall('/api/leads?pageSize=100');
    if (res && Array.isArray(res.leads)) {
      const dbLeads = res.leads.map((l: any) => mapDbLeadToModel(l));
      return dbLeads;
    }
  } catch (err) {
    dbSyncStatus = 'offline';
  } finally {
    isDbSyncing = false;
  }
  return [];
}

// Get all leads from Neon database (deduplicated across concurrent callers)
export let lastLeadsMeta: { total: number; totalAll: number; stageCounts: Record<string, number>; page: number; pageSize: number; totalPages: number } = { total: 0, totalAll: 0, stageCounts: {}, page: 1, pageSize: 100, totalPages: 1 };
export async function getLeads(options: { page?: number; pageSize?: number; status?: string; search?: string } = {}): Promise<Lead[]> {
  const flightKey = JSON.stringify(options);
  const existing = inFlightGetLeadsByKey.get(flightKey);
  if (existing) return await existing;
  const flight = (async () => {
    try {
      const token = await getAuthToken();
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const qs = new URLSearchParams({ page: String(options.page||1), pageSize: String(options.pageSize||100) });
      if (options.status) qs.set('status', options.status);
      if (options.search) qs.set('search', options.search);
      const res = await fetch(`/api/leads?${qs.toString()}`, { headers });
      if (res.ok) {
        const data = await res.json();
        if (data && Array.isArray(data.leads)) {
          lastLeadsFetchError = null;
          dbSyncStatus = 'connected';
          lastDbSyncTime = new Date().toISOString();
          lastLeadsMeta = { total: Number(data.total||0), totalAll: Number(data.totalAll ?? Object.values(data.stageCounts||{}).reduce((a:number,b:any)=>a+Number(b||0),0)), stageCounts: data.stageCounts||{}, page: Number(data.page||1), pageSize: Number(data.pageSize||100), totalPages: Number(data.totalPages||1) };
          return data.leads.map((l: any) => mapDbLeadToModel(l));
        }
        lastLeadsFetchError = 'Unexpected /api/leads response format';
        console.error('Fetch success but unexpected data format:', data);
      } else {
        const errorText = await res.text().catch(() => '');
        lastLeadsFetchError = `Failed to load leads (HTTP ${res.status})`;
        dbSyncStatus = 'offline';
        console.error('Fetch failed with status:', res.status, errorText);
      }
    } catch (err: any) {
      lastLeadsFetchError = err?.message || 'Network error while fetching leads';
      dbSyncStatus = 'offline';
      console.error('Error fetching leads:', err);
    }
    return [];
  })();

  inFlightGetLeadsByKey.set(flightKey, flight);
  try { return await flight; } finally { inFlightGetLeadsByKey.delete(flightKey); }
}

// MCA-026: server-side paginated/filtered leads fetch.
export async function getLeadsPage(options: {
  page?: number;
  pageSize?: number;
  search?: string;
  status?: string;
  niche?: string;
  city?: string;
} = {}): Promise<{ leads: Lead[]; total: number; page: number; pageSize: number; totalPages: number; stageCounts: Record<string, number> }> {
  const token = await getAuthToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const params = new URLSearchParams();
  params.set('page', String(options.page ?? 1));
  params.set('pageSize', String(options.pageSize ?? 100));
  if (options.search) params.set('search', options.search);
  if (options.status) params.set('status', options.status);
  if (options.niche) params.set('niche', options.niche);
  if (options.city) params.set('city', options.city);
  const res = await fetch(`/api/leads?${params.toString()}`, { headers });
  if (!res.ok) throw new Error(`Failed to load leads page (HTTP ${res.status})`);
  const data = await res.json();
  return {
    leads: Array.isArray(data.leads) ? data.leads.map((l: any) => mapDbLeadToModel(l)) : [],
    total: Number(data.total || 0),
    page: Number(data.page || 1),
    pageSize: Number(data.pageSize || options.pageSize || 100),
    totalPages: Number(data.totalPages || 1),
    stageCounts: data.stageCounts || {},
  };
}

// Save leads to Neon database (bulk operation)
export async function saveLeads(leads: Lead[]): Promise<void> {
  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const response = await fetch('/api/leads/bulk', {
      method: 'POST',
      headers,
      body: JSON.stringify({ leads }),
    });
    if (!response.ok) {
      throw new Error('Failed to save leads');
    }
  } catch (err) {
    console.error('Error saving leads:', err);
    throw err;
  }
}

export interface BatchImportServerResult {
  success: boolean;
  validCount: number;
  insertedCount: number;
  skippedCount: number;
  mergedCount: number;
  duplicatesCount: number;
  skippedConfirmedCount: number;
  possibleDuplicatesCount: number;
  failedCount: number;
  leads: any[];
  mergedLeads: any[];
  skippedDuplicates: any[];
  possibleDuplicates: any[];
  failures: any[];
  error?: string;
  totalRows?: number;
  processedRows?: number;
  remainingRows?: number;
}

export async function parseJsonResponseSafe(
  response: Response,
  contextLabel: string = 'API request'
): Promise<{ ok: boolean; status: number; data: any; isHtml: boolean; rawText: string }> {
  const rawText = await response.text().catch(() => '');
  const trimmed = rawText.trim();
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const looksLikeHtml =
    trimmed.startsWith('<') ||
    trimmed.toLowerCase().startsWith('<!doctype') ||
    (contentType.includes('text/html') && !contentType.includes('application/json'));

  if (looksLikeHtml) {
    return {
      ok: false,
      status: response.status,
      isHtml: true,
      rawText,
      data: {
        error: `${contextLabel} received HTML instead of JSON (HTTP ${response.status}). The backend API route may have timed out, hit a payload limit, or fallen back to the SPA page.`,
      },
    };
  }

  if (!trimmed) {
    return {
      ok: response.ok,
      status: response.status,
      isHtml: false,
      rawText,
      data: {},
    };
  }

  try {
    const parsed = JSON.parse(trimmed);
    return {
      ok: response.ok,
      status: response.status,
      isHtml: false,
      rawText,
      data: parsed,
    };
  } catch {
    return {
      ok: false,
      status: response.status,
      isHtml: false,
      rawText,
      data: {
        error: `${contextLabel} returned invalid JSON (HTTP ${response.status}): ${trimmed.slice(0, 140)}`,
      },
    };
  }
}

export const DEFAULT_BATCH_IMPORT_CHUNK_SIZE = 250;

export async function batchImportLeadsToServer(params: {
  rows: any[];
  meta?: Record<string, any>;
  allowPossible?: boolean;
  allowPossibleRowIndices?: number[];
  chunkSize?: number;
  fetchImpl?: typeof fetch;
  onProgress?: (p: { processedRows: number; totalRows: number; insertedCount: number; duplicatesCount: number; failedCount: number }) => void;
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<BatchImportServerResult> {
  const rows = Array.isArray(params.rows) ? params.rows : [];
  const fetchFn = params.fetchImpl || fetch;
  const chunkSize = Math.max(1, Math.min(params.chunkSize ?? DEFAULT_BATCH_IMPORT_CHUNK_SIZE, 500));

  const aggregate: BatchImportServerResult = {
    success: true,
    validCount: 0,
    insertedCount: 0,
    skippedCount: 0,
    mergedCount: 0,
    duplicatesCount: 0,
    skippedConfirmedCount: 0,
    possibleDuplicatesCount: 0,
    failedCount: 0,
    leads: [],
    mergedLeads: [],
    skippedDuplicates: [],
    possibleDuplicates: [],
    failures: [],
    // Denominator is the file row count when the caller knows it: rows
    // withheld locally (unapproved possible / fatal) are still file rows.
    totalRows: Math.max(rows.length, Number(params.meta?.rowsCount || 0)),
    processedRows: 0,
    remainingRows: rows.length,
  };

  if (rows.length === 0) {
    return aggregate;
  }

  const token = await getAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let submittedProcessed = 0;
  const approvedSet = new Set<number>(
    Array.isArray(params.allowPossibleRowIndices)
      ? params.allowPossibleRowIndices.map((n) => Number(n))
      : []
  );
  const hasExplicitIndices = Array.isArray(params.allowPossibleRowIndices);

  const sendChunk = async (
    chunkRows: any[],
    globalOffset: number,
    allowRetrySplit: boolean
  ): Promise<void> => {
    const localApprovedIndices: number[] = [];
    if (hasExplicitIndices) {
      for (let i = 0; i < chunkRows.length; i++) {
        if (approvedSet.has(globalOffset + i)) {
          localApprovedIndices.push(i);
        }
      }
    }

    const sleep = params.sleepImpl || ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    let parsed: Awaited<ReturnType<typeof parseJsonResponseSafe>>;
    for (let attempt = 0; ; attempt++) {
      const response = await fetchFn('/api/leads/batch-import', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          rows: chunkRows,
          meta: {
            ...(params.meta || {}),
            chunkOffset: globalOffset,
            chunkSize: chunkRows.length,
          },
          allowPossible: hasExplicitIndices
            ? localApprovedIndices.length > 0
            : Boolean(params.allowPossible),
          allowPossibleRowIndices: hasExplicitIndices ? localApprovedIndices : undefined,
        }),
      });
      parsed = await parseJsonResponseSafe(response, 'Batch import');
      // Rate limit must not abort a file mid-import: wait Retry-After
      // (capped 65s) and retry the same chunk; dedupe makes it safe.
      if (parsed.status === 429 && attempt < 3) {
        const retrySec = Number(parsed.data?.retryAfterSeconds || response.headers.get('Retry-After') || 5);
        await sleep(Math.min(65, Math.max(1, retrySec)) * 1000);
        continue;
      }
      break;
    }

    // If a reverse proxy/gateway timed out, hit payload limit (413/502/504), or returned HTML,
    // automatically subdivide larger chunks once before failing.
    if (!parsed.ok && allowRetrySplit && chunkRows.length > 10 && (parsed.isHtml || [413, 502, 503, 504].includes(parsed.status))) {
      const subSize = Math.max(10, Math.floor(chunkRows.length / 4));
      for (let subStart = 0; subStart < chunkRows.length; subStart += subSize) {
        const subRows = chunkRows.slice(subStart, subStart + subSize);
        await sendChunk(subRows, globalOffset + subStart, false);
      }
      return;
    }

    if (!parsed.ok) {
      throw new Error(
        parsed.data?.error || `Batch import failed with HTTP status ${parsed.status}`
      );
    }

    const data = parsed.data || {};
    aggregate.success = aggregate.success && data.success !== false;
    aggregate.validCount += Number(data.validCount ?? 0);
    aggregate.insertedCount += Number(data.insertedCount ?? data.validCount ?? 0);
    aggregate.skippedCount += Number(data.skippedCount ?? 0);
    aggregate.mergedCount += Number(data.mergedCount ?? 0);
    aggregate.duplicatesCount += Number(data.duplicatesCount ?? 0);
    aggregate.skippedConfirmedCount += Number(data.skippedConfirmedCount ?? 0);
    aggregate.possibleDuplicatesCount += Number(data.possibleDuplicatesCount ?? 0);
    aggregate.failedCount += Number(data.failedCount ?? 0);

    if (Array.isArray(data.leads)) aggregate.leads.push(...data.leads);

    const remapRowIndex = (item: any) =>
      item && typeof item === 'object' && typeof item.rowIndex === 'number'
        ? { ...item, rowIndex: item.rowIndex + globalOffset }
        : item;

    if (Array.isArray(data.mergedLeads)) {
      aggregate.mergedLeads.push(...data.mergedLeads.map(remapRowIndex));
    }
    if (Array.isArray(data.skippedDuplicates)) {
      aggregate.skippedDuplicates.push(...data.skippedDuplicates.map(remapRowIndex));
    }
    if (Array.isArray(data.possibleDuplicates)) {
      aggregate.possibleDuplicates.push(...data.possibleDuplicates.map(remapRowIndex));
    }
    if (Array.isArray(data.failures)) {
      aggregate.failures.push(...data.failures);
    }
    submittedProcessed = Math.max(submittedProcessed, globalOffset + chunkRows.length);
    // Processed = created + skipped + merged + errors (server buckets),
    // never the chunk offset: withheld local rows are added by the caller.
    aggregate.processedRows =
      aggregate.insertedCount + aggregate.skippedCount + aggregate.mergedCount + aggregate.failedCount;
    aggregate.remainingRows = Math.max(0, rows.length - submittedProcessed);
    params.onProgress?.({
      processedRows: submittedProcessed,
      totalRows: rows.length,
      insertedCount: aggregate.insertedCount,
      duplicatesCount: aggregate.duplicatesCount,
      failedCount: aggregate.failedCount,
    });
  };

  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    try {
      await sendChunk(chunk, start, true);
    } catch (err: any) {
      // Nothing landed yet: surface the clean error (existing contract).
      if (!submittedProcessed) throw err;
      // Partial import: keep exact totals. Re-uploading the same file
      // resumes safely — server dedupes by phone/org, so only the
      // missing rows are created, no duplicates.
      aggregate.success = false;
      aggregate.remainingRows = rows.length - submittedProcessed;
      aggregate.error =
        `Import stopped after ${submittedProcessed} of ${rows.length} rows ` +
        `(${aggregate.insertedCount} created, ${aggregate.duplicatesCount} duplicates skipped). ` +
        `Re-upload the same file to finish the remaining ${aggregate.remainingRows} rows — ` +
        `already-imported rows are duplicate-skipped. Cause: ${err?.message || err}`;
      return aggregate;
    }
  }

  return aggregate;
}

// DEPRECATED: loadCCBLeads() - Seed data removed. Neon is single source of truth.
// This function no longer loads any seed data into the system.
export function loadCCBLeads(): Lead[] {
  // No seed data - return empty array
  // All leads must come from user imports or manual creation via Neon database
  return [];
}

// REMOVED: getLeads() - All data must come from Neon via syncWithDatabase()
// REMOVED: saveLeads() - All persistence must go to Neon via API

export async function clearAllLeads(): Promise<void> {
  // Clear Neon database - single source of truth
  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const response = await fetch('/api/leads?method=truncate', {
      method: 'DELETE',
      headers,
    });
    
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData?.error || `Failed to clear leads (HTTP ${response.status})`);
    }
    console.log('Successfully cleared all leads from Neon database');
  } catch (err: any) {
    console.error('Error clearing Neon database:', err?.message);
    throw err;
  }
}

export interface LeadDuplicateError extends Error {
  duplicate?: boolean;
  classification?: 'confirmed' | 'possible';
  matchReason?: string;
  matchedFields?: string[];
  serialNo?: string | null;
  existingLead?: {
    id?: number | string;
    lead_id?: string;
    leadId?: string;
    business_name?: string;
    businessName?: string;
    phone?: string;
    website?: string;
    pipeline_stage?: string;
    status?: string;
  } | null;
  possibleMatches?: any[];
}

export async function checkLeadDuplicateRemote(candidate: Partial<Lead> & { excludeId?: string | number }) {
  const token = await getAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch('/api/leads/check-duplicate', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      leadId: candidate.lead_id,
      ccbLicenseNumber: candidate.ccb_license_number,
      businessName: candidate.business_name,
      phone: candidate.phone,
      phoneE164: candidate.phone_e164 || candidate.phone,
      email: candidate.email,
      website: candidate.website,
      googleMapsUrl: candidate.google_maps_url,
      googlePlaceId: candidate.google_place_id,
      address: candidate.address,
      city: candidate.city,
      state: candidate.state,
      postalCode: candidate.postal_code,
      excludeId: candidate.excludeId,
    }),
  });
  if (!res.ok) {
    throw new Error(`Duplicate check failed (HTTP ${res.status})`);
  }
  return await res.json();
}

export async function getDuplicateAuditReport(): Promise<any> {
  const token = await getAuthToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch('/api/leads/duplicates/report', { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Failed to load duplicate audit report (HTTP ${res.status})`);
  }
  return data;
}

export async function getDuplicateBackups(): Promise<any[]> {
  const token = await getAuthToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch('/api/leads/duplicates/backups', { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Failed to load duplicate backups (HTTP ${res.status})`);
  }
  return Array.isArray(data.backups) ? data.backups : [];
}

export async function executeDuplicateCleanup(groupKeys?: string[]): Promise<any> {
  const token = await getAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch('/api/leads/duplicates/cleanup', {
    method: 'POST',
    headers,
    body: JSON.stringify(groupKeys && groupKeys.length > 0 ? { groupKeys } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Duplicate cleanup failed (HTTP ${res.status})`);
  }
  return data;
}

export async function restoreDuplicateCleanup(batchId: string): Promise<any> {
  const token = await getAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch('/api/leads/duplicates/restore', {
    method: 'POST',
    headers,
    body: JSON.stringify({ batchId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Restore failed (HTTP ${res.status})`);
  }
  return data;
}

export async function mergeDuplicatePair(primaryId: number, duplicateId: number): Promise<any> {
  const token = await getAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch('/api/leads/duplicates/merge-pair', {
    method: 'POST',
    headers,
    body: JSON.stringify({ primaryId, duplicateId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Merge failed (HTTP ${res.status})`);
  }
  return data;
}

export async function dismissDuplicatePair(
  leadAId: number,
  leadBId: number,
  reason?: string
): Promise<any> {
  const token = await getAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch('/api/leads/duplicates/dismiss-pair', {
    method: 'POST',
    headers,
    body: JSON.stringify({ leadAId, leadBId, reason }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Dismiss failed (HTTP ${res.status})`);
  }
  return data;
}

export async function unlinkMismatchedMapsUrl(leadId: number): Promise<any> {
  const token = await getAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch('/api/leads/duplicates/unlink-maps', {
    method: 'POST',
    headers,
    body: JSON.stringify({ leadId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Clear Maps URL failed (HTTP ${res.status})`);
  }
  return data;
}

export async function addLead(
  lead: Lead,
  options?: { allowPossibleDuplicate?: boolean }
): Promise<Lead> {
  const timestamp = new Date().toISOString();

  const preparedLead: Lead = {
    ...lead,
    lead_source: lead.lead_source || 'Manual Intake',
    created_at: lead.created_at || timestamp,
    updated_at: timestamp,
    stage_history: [
      {
        id: `sh-${Date.now()}`,
        previous_stage: 'Initial Import',
        new_stage: lead.pipeline_stage || 'New Lead',
        timestamp,
        changed_by: lead.owner || 'Agency User',
        reason: 'Lead creation',
      },
    ],
  };

  // Direct persistence to Neon PostgreSQL database - single source of truth
  const token = await getAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch('/api/leads', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      lead_id: preparedLead.lead_id,
      business_name: preparedLead.business_name,
      contact_name: preparedLead.contact_name,
      phone: preparedLead.phone,
      phone_e164: preparedLead.phone_e164 || preparedLead.phone,
      email: preparedLead.email,
      website: preparedLead.website,
      yelp_url: preparedLead.yelp_url ?? null,
      industry: preparedLead.industry || 'Contractor',
      service_category: preparedLead.service_category || 'Construction',
      niche: preparedLead.niche,
      address: preparedLead.address,
      city: preparedLead.city,
      county: preparedLead.county,
      state: preparedLead.state,
      postal_code: preparedLead.postal_code,
      country: preparedLead.country || 'USA',
      lead_score: preparedLead.lead_score,
      lead_source: preparedLead.lead_source || 'Manual Intake',
      pipeline_stage: preparedLead.pipeline_stage,
      estimated_retainer: preparedLead.estimated_retainer,
      ccb_license_number: preparedLead.ccb_license_number,
      opportunity_angle: preparedLead.opportunity_angle,
      recommended_service: preparedLead.recommended_service,
      is_hot_target: preparedLead.is_hot_target,
      gmb_status: preparedLead.gmb_status,
      gmb_rating: preparedLead.gmb_rating,
      gmb_review_count: preparedLead.gmb_review_count,
      website_status: preparedLead.website_status,
      google_ads_status: preparedLead.google_ads_status,
      meta_pixel_status: preparedLead.meta_pixel_status,
      google_maps_url: preparedLead.google_maps_url,
      google_place_id: preparedLead.google_place_id,
      owner: preparedLead.owner || 'Sophia (AI Sales Rep)',
      original_data: preparedLead.original_data || preparedLead,
      allowPossibleDuplicate: Boolean(options?.allowPossibleDuplicate),
    }),
  });

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    const err = new Error(
      errorData.error || `Failed to save lead (HTTP ${res.status})`
    ) as LeadDuplicateError;
    if (res.status === 409 && errorData.duplicate) {
      err.duplicate = true;
      err.classification = errorData.classification;
      err.matchReason = errorData.matchReason;
      err.matchedFields = errorData.matchedFields;
      err.serialNo = errorData.serialNo;
      err.existingLead = errorData.existingLead;
      err.possibleMatches = errorData.possibleMatches;
    }
    throw err;
  }

  const data = await res.json();
  if (data.lead && (data.lead._dbSource === 'neon' || data.lead.id || data.lead.leadId)) {
    const persistedLead = mapDbLeadToModel(data.lead);

    addActivity({
      id: `act-${Date.now()}`,
      activity_id: `act-${Date.now()}`,
      lead_id: persistedLead.lead_id,
      lead_name: persistedLead.business_name,
      timestamp,
      type: 'lead_created',
      activity_type: 'lead_created',
      channel: 'SYSTEM',
      title: 'Lead Created in MCA Suite',
      description: `Added ${persistedLead.business_name} with initial opportunity score of ${persistedLead.lead_score}/100.`,
      author: 'Agency User',
      source: 'Agency User',
    });

    return persistedLead;
  } else {
    throw new Error(data.error || 'Database persistence failed');
  }
}

export async function updateLead(
  leadId: string, 
  updates: Partial<Lead>, 
  currentLead?: Lead
): Promise<Lead | null> {
  const timestamp = new Date().toISOString();
  
  if (!leadId) {
    console.error('[ERROR] updateLead called with undefined leadId. targetLead object:', currentLead);
    return null;
  }

  // Use provided currentLead, or fetch if not provided
  let leadToValidate = currentLead;
  if (!leadToValidate) {
    const currentLeads = await getLeads();
    leadToValidate = currentLeads.find(l => l.lead_id === leadId);
  }

  console.log('[DEBUG] updateLead called. leadId:', leadId, 'leadToValidate:', leadToValidate);

  if (updates.pipeline_stage && leadToValidate && !canTransition(leadToValidate.pipeline_stage, updates.pipeline_stage)) {
    console.warn(`Attempted invalid stage transition: ${leadToValidate.pipeline_stage} -> ${updates.pipeline_stage}`);
    // Strip the invalid update if it would move backward
    delete updates.pipeline_stage;
    if (Object.keys(updates).length === 0) return leadToValidate;
  }
  lastLeadUpdateError = null;
  const token = await getAuthToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`/api/leads/${encodeURIComponent(leadId)}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(updates),
  });

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    lastLeadUpdateError =
      errorData?.error || errorData?.message || `Failed to update lead (HTTP ${res.status})`;
    console.error(`Failed to update lead ${leadId}:`, res.status, errorData);
    return null;
  }

  const data = await res.json();
  if (data.lead && (data.lead._dbSource === 'neon' || data.lead.id || data.lead.leadId)) {
    const updatedLead = mapDbLeadToModel(data.lead);

    if (updates.pipeline_stage) {
      addActivity({
        id: `act-${Date.now()}`,
        activity_id: `act-${Date.now()}`,
        lead_id: leadId,
        lead_name: updatedLead.business_name,
        timestamp,
        type: 'pipeline_stage_changed',
        activity_type: 'pipeline_stage_changed',
        channel: 'PIPELINE',
        title: `Pipeline Stage Changed`,
        description: `Pipeline stage moved to "${updates.pipeline_stage}".`,
        author: 'Sophia (AI)',
        source: 'Sophia (AI)',
        metadata: {
          new_stage: updates.pipeline_stage,
        },
      });

      if (updates.pipeline_stage === 'Audit Sent') {
        addActivity({
          id: `act-audit-${Date.now()}`,
          activity_id: `act-audit-${Date.now()}`,
          lead_id: leadId,
          lead_name: updatedLead.business_name,
          timestamp,
          type: 'audit_sent',
          activity_type: 'audit_sent',
          channel: 'EMAIL',
          title: 'Audit Sent to Client',
          description: `Digital presence audit for ${updatedLead.business_name} delivered.`,
          author: 'Sophia (AI)',
          source: 'Sophia (AI)',
        });
      } else if (updates.pipeline_stage === 'Proposal Sent') {
        addActivity({
          id: `act-prop-${Date.now()}`,
          activity_id: `act-prop-${Date.now()}`,
          lead_id: leadId,
          lead_name: updatedLead.business_name,
          timestamp,
          type: 'proposal_sent',
          activity_type: 'proposal_sent',
          channel: 'EMAIL',
          title: 'Proposal Sent to Client',
          description: `Client proposal with recommended retainer of $${updatedLead.estimated_retainer?.toLocaleString() || '1,800'}/mo submitted.`,
          author: 'Sophia (AI)',
          source: 'Sophia (AI)',
        });
      }
    } else if (updates.ai_enrichment) {
      addActivity({
        id: `act-${Date.now()}`,
        activity_id: `act-${Date.now()}`,
        lead_id: leadId,
        lead_name: updatedLead.business_name,
        timestamp,
        type: 'ai_analysis_generated',
        activity_type: 'ai_analysis_generated',
        channel: 'AI_CALL',
        title: 'Sophia AI Outreach Strategy Generated',
        description: `Sophia analyzed ${updatedLead.business_name}: Recommended ${updatedLead.recommended_service} with $${updatedLead.estimated_retainer?.toLocaleString()}/mo retainer potential.`,
        author: 'Sophia (AI Sales Rep)',
        source: 'Sophia (AI)',
      });
    } else if (updates.lead_score !== undefined) {
      addActivity({
        id: `act-${Date.now()}`,
        activity_id: `act-${Date.now()}`,
        lead_id: leadId,
        lead_name: updatedLead.business_name,
        timestamp,
        type: 'score_updated',
        activity_type: 'score_updated',
        channel: 'SYSTEM',
        title: 'Lead Score Recalculated',
        description: `Score updated to ${updates.lead_score}/100.`,
        author: 'Sophia (AI)',
        source: 'Sophia (AI)',
      });
    }

    return updatedLead;
  }

  return null;
}

export async function deleteLead(leadId: string): Promise<boolean> {
  const current = await getLeads();
  const lead = current.find(
    (l) =>
      l.lead_id === leadId ||
      String(l.id) === String(leadId) ||
      ((l as any).leadId && (l as any).leadId === leadId)
  );
  const targetLeadId = lead ? lead.lead_id : leadId;
  const res = await bgApiCall(`/api/leads/${encodeURIComponent(targetLeadId)}?soft=true`, 'DELETE');
  if (res && res.success !== false) {
    if (lead) {
      addActivity({
        id: `act-${Date.now()}`,
        activity_id: `act-${Date.now()}`,
        lead_id: targetLeadId,
        lead_name: lead.business_name,
        timestamp: new Date().toISOString(),
        type: 'lead_updated',
        activity_type: 'lead_updated',
        channel: 'SYSTEM',
        title: 'Lead Archived',
        description: `Archived and removed ${lead.business_name} from active view.`,
        author: 'Agency User',
        source: 'Agency User',
      });
    }
    return true;
  }
  return false;
}

export async function bulkUpdateStage(
  leadIds: string[],
  stage: PipelineStage | string
): Promise<BulkStageUpdateResult> {
  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(leadIds) ? leadIds : [])
        .map((id) => String(id).trim())
        .filter(Boolean)
    )
  );

  const normalizedStage =
    String(stage || '').trim().toLowerCase() === 'archive' ? 'Archived' : String(stage || '').trim();

  if (uniqueIds.length === 0) {
    return {
      success: false,
      partialSuccess: false,
      stage: normalizedStage,
      updatedCount: 0,
      failedCount: 0,
      updatedIds: [],
      failedIds: [],
      error: 'No selected leads to update.',
    };
  }

  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch('/api/leads/bulk-stage', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leadIds: uniqueIds,
        stage: normalizedStage,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      return {
        success: false,
        partialSuccess: false,
        stage: data.stage || normalizedStage,
        updatedCount: 0,
        failedCount: typeof data.failedCount === 'number' ? data.failedCount : uniqueIds.length,
        updatedIds: [],
        failedIds: Array.isArray(data.failedIds) ? data.failedIds : uniqueIds,
        unauthorizedIds: Array.isArray(data.unauthorizedIds) ? data.unauthorizedIds : undefined,
        notFoundIds: Array.isArray(data.notFoundIds) ? data.notFoundIds : undefined,
        invalidIds: Array.isArray(data.invalidIds) ? data.invalidIds : undefined,
        error: data.error || `Failed to update selected leads (HTTP ${res.status}).`,
      };
    }

    const updatedIds: string[] = Array.isArray(data.updatedIds) ? data.updatedIds : uniqueIds;
    const updatedCount: number =
      typeof data.updatedCount === 'number' ? data.updatedCount : updatedIds.length;
    const failedIds: string[] = Array.isArray(data.failedIds) ? data.failedIds : [];
    const failedCount: number =
      typeof data.failedCount === 'number' ? data.failedCount : failedIds.length;
    const resolvedStage: string = data.stage || normalizedStage;
    const partialSuccess = Boolean(data.partialSuccess || failedCount > 0);

    if (updatedIds.length > 0) {
      const nowIso = new Date().toISOString();
      addActivity({
        id: `act-bulk-stage-${Date.now()}`,
        activity_id: `act-bulk-stage-${Date.now()}`,
        lead_id: updatedIds[0],
        lead_name: `${updatedCount} Selected Lead${updatedCount === 1 ? '' : 's'}`,
        timestamp: nowIso,
        type: 'pipeline_stage_changed',
        activity_type: 'pipeline_stage_changed',
        channel: 'PIPELINE',
        title: `Bulk Stage Updated to "${resolvedStage}" (${updatedCount})`,
        description: `Moved ${updatedCount} selected lead${updatedCount === 1 ? '' : 's'} to "${resolvedStage}".`,
        author: 'Agency User',
        source: 'Agency User',
        metadata: {
          new_stage: resolvedStage,
          updated_count: updatedCount,
        },
      });
    }

    return {
      success: true,
      partialSuccess,
      stage: resolvedStage,
      updatedCount,
      failedCount,
      updatedIds,
      failedIds,
      unauthorizedIds: Array.isArray(data.unauthorizedIds) ? data.unauthorizedIds : [],
      notFoundIds: Array.isArray(data.notFoundIds) ? data.notFoundIds : [],
      invalidIds: Array.isArray(data.invalidIds) ? data.invalidIds : [],
      message:
        failedCount > 0
          ? `Moved ${updatedCount} lead${updatedCount === 1 ? '' : 's'} to ${resolvedStage}; ${failedCount} could not be updated.`
          : `Moved ${updatedCount} lead${updatedCount === 1 ? '' : 's'} to ${resolvedStage}.`,
    };
  } catch (err: any) {
    console.error('bulkUpdateStage failed:', err);
    return {
      success: false,
      partialSuccess: false,
      stage: normalizedStage,
      updatedCount: 0,
      failedCount: uniqueIds.length,
      updatedIds: [],
      failedIds: uniqueIds,
      error: err?.message || 'Network error while updating lead stage.',
    };
  }
}

export async function bulkDelete(
  leadIds: string[],
  pageContext?: LeadPageQueryContext
): Promise<BulkDeleteResult> {
  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(leadIds) ? leadIds : [])
        .map((id) => String(id).trim())
        .filter(Boolean)
    )
  );

  if (uniqueIds.length === 0) {
    return {
      success: false,
      partialSuccess: false,
      deletedCount: 0,
      failedCount: 0,
      deletedIds: [],
      failedIds: [],
      error: 'No selected leads to delete.',
    };
  }

  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch('/api/leads/bulk-delete?soft=true', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leadIds: uniqueIds,
        ...(pageContext ? { pageContext } : {}),
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      return {
        success: false,
        partialSuccess: false,
        deletedCount: 0,
        failedCount: typeof data.failedCount === 'number' ? data.failedCount : uniqueIds.length,
        deletedIds: [],
        failedIds: Array.isArray(data.failedIds) ? data.failedIds : uniqueIds,
        unauthorizedIds: Array.isArray(data.unauthorizedIds) ? data.unauthorizedIds : undefined,
        notFoundIds: Array.isArray(data.notFoundIds) ? data.notFoundIds : undefined,
        invalidIds: Array.isArray(data.invalidIds) ? data.invalidIds : undefined,
        error: data.error || `Failed to delete selected leads (HTTP ${res.status}).`,
      };
    }

    const deletedIds: string[] = Array.isArray(data.deletedIds) ? data.deletedIds : uniqueIds;
    const deletedCount: number =
      typeof data.deletedCount === 'number' ? data.deletedCount : deletedIds.length;
    const failedIds: string[] = Array.isArray(data.failedIds) ? data.failedIds : [];
    const failedCount: number =
      typeof data.failedCount === 'number' ? data.failedCount : failedIds.length;
    const partialSuccess = Boolean(data.partialSuccess || failedCount > 0);

    if (deletedIds.length > 0) {
      addActivity({
        id: `act-bulk-del-${Date.now()}`,
        activity_id: `act-bulk-del-${Date.now()}`,
        lead_id: deletedIds[0],
        lead_name: `${deletedCount} Selected Lead${deletedCount === 1 ? '' : 's'}`,
        timestamp: new Date().toISOString(),
        type: 'lead_updated',
        activity_type: 'lead_updated',
        channel: 'SYSTEM',
        title: `Bulk Archived (${deletedCount} Leads)`,
        description: `Archived and removed ${deletedCount} selected lead(s) across pages.`,
        author: 'Agency User',
        source: 'Agency User',
      });
    }

    return {
      success: true,
      partialSuccess,
      deletedCount,
      failedCount,
      deletedIds,
      failedIds,
      unauthorizedIds: Array.isArray(data.unauthorizedIds) ? data.unauthorizedIds : [],
      notFoundIds: Array.isArray(data.notFoundIds) ? data.notFoundIds : [],
      invalidIds: Array.isArray(data.invalidIds) ? data.invalidIds : [],
      message:
        failedCount > 0
          ? `Deleted ${deletedCount} selected lead${deletedCount === 1 ? '' : 's'}; ${failedCount} could not be deleted and remain selected.`
          : `Deleted ${deletedCount} selected lead${deletedCount === 1 ? '' : 's'}.`,
    };
  } catch (err: any) {
    console.error('bulkDelete failed:', err);
    return {
      success: false,
      partialSuccess: false,
      deletedCount: 0,
      failedCount: uniqueIds.length,
      deletedIds: [],
      failedIds: uniqueIds,
      error: err?.message || 'Network error while deleting selected leads.',
    };
  }
}

export async function addNoteToLead(
  leadId: string,
  content: string,
  activityType: LeadNote['activity_type'] = 'Note',
  author: string = 'Agency User',
  isAIGenerated: boolean = false
): Promise<LeadNote | null> {
  const current = await getLeads();
  const lead = current.find((l) => l.lead_id === leadId);
  if (!lead) return null;

  const timestamp = new Date().toISOString();
  const note: LeadNote = {
    id: `note-${Date.now()}`,
    timestamp,
    author: isAIGenerated ? 'Sophia (AI Sales Rep)' : author,
    content,
    activity_type: activityType,
    is_ai_generated: isAIGenerated,
  };

  lead.notes = [note, ...(lead.notes || [])];
  lead.updated_at = timestamp;

  // Background Cloud SQL persistence
  bgApiCall(`/api/leads/${encodeURIComponent(leadId)}/notes`, 'POST', {
    content,
    activity_type: activityType,
    author: note.author,
  });

  addActivity({
    id: `act-${Date.now()}`,
    activity_id: `act-${Date.now()}`,
    lead_id: leadId,
    lead_name: lead.business_name,
    timestamp,
    type: 'note_added',
    activity_type: 'note_added',
    channel: 'NOTE',
    title: `Note Added (${activityType})`,
    description: content.length > 90 ? `${content.substring(0, 90)}...` : content,
    author: note.author,
    source: isAIGenerated ? 'Sophia (AI)' : 'Agency User',
    metadata: {
      note_id: note.id,
      activity_type: activityType,
      is_ai_generated: isAIGenerated,
    },
  });

  return note;
}

export async function updateNoteInLead(leadId: string, noteId: string, content: string): Promise<boolean> {
  const current = await getLeads();
  const lead = current.find((l) => l.lead_id === leadId);
  if (!lead || !lead.notes) return false;

  const note = lead.notes.find((n) => n.id === noteId);
  if (!note) return false;

  note.content = content;
  note.timestamp = new Date().toISOString();
  lead.updated_at = new Date().toISOString();
  await bgApiCall(`/api/leads/${encodeURIComponent(leadId)}`, 'PUT', {
    notes: lead.notes,
  });
  return true;
}

export async function deleteNoteFromLead(leadId: string, noteId: string): Promise<boolean> {
  const current = await getLeads();
  const lead = current.find((l) => l.lead_id === leadId);
  if (!lead || !lead.notes) return false;

  lead.notes = lead.notes.filter((n) => n.id !== noteId);
  lead.updated_at = new Date().toISOString();
  await bgApiCall(`/api/leads/${encodeURIComponent(leadId)}`, 'PUT', {
    notes: lead.notes,
  });
  return true;
}

/**
 * Schedule a follow-up for a lead
 */
export async function scheduleFollowUp(
  leadId: string,
  data: {
    date: string;
    time?: string;
    type: string;
    priority: 'High' | 'Medium' | 'Low';
    note?: string;
  }
): Promise<UpcomingFollowUp | null> {
  const current = await getLeads();
  const lead = current.find((l) => l.lead_id === leadId);
  if (!lead) return null;

  const timestamp = new Date().toISOString();
  const followUp: UpcomingFollowUp = {
    id: `fu-${Date.now()}`,
    date: data.date,
    time: data.time || '10:00 AM',
    type: data.type,
    priority: data.priority,
    note: data.note,
    created_at: timestamp,
  };

  lead.upcoming_follow_up = followUp;
  lead.updated_at = timestamp;

  // Background Cloud SQL persistence
  bgApiCall(`/api/leads/${encodeURIComponent(leadId)}/tasks`, 'POST', {
    title: `Follow-Up: ${data.type}`,
    description: data.note || '',
    priority: data.priority,
    due_date: data.date,
  });

  addActivity({
    id: `act-${Date.now()}`,
    activity_id: `act-${Date.now()}`,
    lead_id: leadId,
    lead_name: lead.business_name,
    timestamp,
    type: 'follow_up_created',
    activity_type: 'follow_up_created',
    channel: 'FOLLOW_UP',
    title: `Follow-Up Scheduled: ${data.type}`,
    description: `Target date: ${data.date} at ${data.time || '10:00 AM'} [${data.priority} Priority]. ${data.note || ''}`.trim(),
    author: 'Agency User',
    source: 'Agency User',
    metadata: {
      follow_up_date: data.date,
      follow_up_type: data.type,
      follow_up_priority: data.priority,
    },
  });

  return followUp;
}

/**
 * Mark a scheduled follow-up as completed
 */
export async function completeFollowUp(leadId: string, notes?: string): Promise<boolean> {
  const current = await getLeads();
  const lead = current.find((l) => l.lead_id === leadId);
  if (!lead || !lead.upcoming_follow_up) return false;

  const previousFollowUp = lead.upcoming_follow_up;
  const timestamp = new Date().toISOString();

  lead.upcoming_follow_up = undefined;
  lead.updated_at = timestamp;
  await bgApiCall(`/api/leads/${encodeURIComponent(leadId)}`, 'PUT', {
    upcoming_follow_up: null,
  });

  addActivity({
    id: `act-${Date.now()}`,
    activity_id: `act-${Date.now()}`,
    lead_id: leadId,
    lead_name: lead.business_name,
    timestamp,
    type: 'follow_up_completed',
    activity_type: 'follow_up_completed',
    channel: 'FOLLOW_UP',
    title: `Follow-Up Completed: ${previousFollowUp.type}`,
    description: notes ? `Completed. Notes: ${notes}` : `Completed scheduled follow-up from ${previousFollowUp.date}.`,
    author: 'Agency User',
    source: 'Agency User',
  });

  return true;
}

export function getActivities(): ActivityEvent[] {
  try {
    const raw = localStorage.getItem(ACTIVITIES_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    // fallback
  }

  return [];
}

export function addActivity(event: ActivityEvent): void {
  try {
    const current = getActivities();
    // Prepend new activity while capping browser storage to avoid 5MB QuotaExceededError
    const updated = [
      {
        ...event,
        activity_id: event.activity_id || event.id,
        activity_type: event.activity_type || event.type,
      },
      ...current,
    ];
    writeLocalStorageArrayCapped(ACTIVITIES_KEY, updated, MAX_LOCAL_ACTIVITIES);
  } catch (e) {
    console.error('Failed to add activity', e);
  }
}

/**
 * Returns complete chronological activity timeline for a specific lead (newest first).
 * Synthesizes persistent initial records if newly loaded to guarantee a full history.
 */
export function getLeadActivities(leadId: string, lead?: Lead): ActivityEvent[] {
  const allActivities = getActivities();
  const filtered = allActivities.filter((a) => a.lead_id === leadId);

  // If no activities found for this lead yet, synthesize baseline events so every lead has full chronological history
  if (filtered.length === 0 && lead) {
    const baselineActivities: ActivityEvent[] = [];
    const baseDate = new Date(lead.created_at || Date.now());

    // 1. Lead Imported
    baselineActivities.push({
      id: `act-init-imp-${lead.lead_id}`,
      activity_id: `act-init-imp-${lead.lead_id}`,
      lead_id: lead.lead_id,
      lead_name: lead.business_name,
      timestamp: baseDate.toISOString(),
      type: 'lead_imported',
      activity_type: 'lead_imported',
      channel: 'SYSTEM',
      title: 'Lead Imported into MCA Lead Agency Suite',
      description: `Imported with verified GMB & CCB license status in ${lead.city || 'Oregon'}. Initial score: ${lead.lead_score}/100.`,
      author: 'Sophia (AI Sales Rep)',
      source: 'Sophia (AI)',
    });

    // 2. Initial Score Calculated
    const scoreDate = new Date(baseDate.getTime() + 1000 * 60 * 2);
    baselineActivities.push({
      id: `act-init-score-${lead.lead_id}`,
      activity_id: `act-init-score-${lead.lead_id}`,
      lead_id: lead.lead_id,
      lead_name: lead.business_name,
      timestamp: scoreDate.toISOString(),
      type: 'score_updated',
      activity_type: 'score_updated',
      channel: 'SYSTEM',
      title: 'Opportunity Score Evaluated',
      description: `Assessed business fit, website latency, and local visibility. Score: ${lead.lead_score}/100. Top opportunity: ${lead.recommended_service}.`,
      author: 'Sophia (AI)',
      source: 'Sophia (AI)',
    });

    // 3. AI Pitch / Strategy
    if (lead.opportunity_angle || lead.ai_enrichment) {
      const pitchDate = new Date(baseDate.getTime() + 1000 * 60 * 5);
      baselineActivities.push({
        id: `act-init-pitch-${lead.lead_id}`,
        activity_id: `act-init-pitch-${lead.lead_id}`,
        lead_id: lead.lead_id,
        lead_name: lead.business_name,
        timestamp: pitchDate.toISOString(),
        type: 'ai_pitch_generated',
        activity_type: 'ai_pitch_generated',
        channel: 'AI_CALL',
        title: 'Sophia Generated AI Outreach Strategy',
        description: `Identified angle: "${lead.opportunity_angle || lead.ai_enrichment?.opportunity_angle}". Target monthly retainer: $${lead.estimated_retainer?.toLocaleString() || '1,800'}/mo.`,
        author: 'Sophia (AI Sales Rep)',
        source: 'Sophia (AI)',
      });
    }

    // 4. Notes if any
    if (lead.notes && lead.notes.length > 0) {
      lead.notes.forEach((note) => {
        baselineActivities.push({
          id: `act-note-${note.id}`,
          activity_id: `act-note-${note.id}`,
          lead_id: lead.lead_id,
          lead_name: lead.business_name,
          timestamp: note.timestamp,
          type: 'note_added',
          activity_type: 'note_added',
          channel: 'NOTE',
          title: `Note Added (${note.activity_type})`,
          description: note.content,
          author: note.author,
          source: note.is_ai_generated ? 'Sophia (AI)' : 'Agency User',
          metadata: { note_id: note.id },
        });
      });
    }

    // Persist these so they are never lost
    baselineActivities.forEach((act) => addActivity(act));
    return baselineActivities.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }

  return filtered.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
}

/**
 * Fetches Neon database activities & SMS history for a lead and merges with local activities
 * without duplicates, ordered newest-first.
 */
export async function fetchLeadTimelineActivities(lead: Lead): Promise<ActivityEvent[]> {
  const local = getLeadActivities(lead.lead_id, lead);
  const byKey = new Map<string, ActivityEvent>();

  const makeDedupKey = (act: ActivityEvent): string => {
    const extId = (act.metadata as any)?.externalMessageId || (act.metadata as any)?.provider_message_id;
    const type = act.activity_type || act.type;
    if (extId) return `ext:${type}:${extId}`;
    const smsId = (act.metadata as any)?.smsId ?? (act.metadata as any)?.sms_id;
    if (smsId !== undefined && smsId !== null && String(smsId).trim() !== '') {
      return `sms:${type}:${smsId}`;
    }
    const ts = new Date(act.timestamp || 0).getTime();
    const twoMinBucket = Number.isFinite(ts) ? Math.floor(ts / 120000) : 0;
    return `evt:${type}:${twoMinBucket}:${String(act.description || act.title || '').trim().slice(0, 80)}`;
  };

  for (const act of local) {
    byKey.set(makeDedupKey(act), act);
  }

  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const [actRes, smsRes] = await Promise.all([
      fetch(`/api/activities?leadId=${encodeURIComponent(lead.lead_id)}&limit=100`, { headers }).catch(() => null),
      token
        ? fetch(
            `/api/sms/history/${encodeURIComponent(lead.lead_id)}${
              lead.phone_e164 || lead.phone
                ? `?phone=${encodeURIComponent(lead.phone_e164 || lead.phone || '')}`
                : ''
            }`,
            { headers }
          ).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (actRes && actRes.ok) {
      const actData = await actRes.json().catch(() => ({}));
      const dbActs: any[] = Array.isArray(actData?.activities) ? actData.activities : [];
      for (const r of dbActs) {
        const type = (r.activityType || r.activity_type || 'sms_sent') as ActivityEvent['type'];
        const ts = r.createdAt ? new Date(r.createdAt).toISOString() : new Date().toISOString();
        const evt: ActivityEvent = {
          id: `db-act-${r.id}`,
          activity_id: `db-act-${r.id}`,
          lead_id: lead.lead_id,
          lead_name: lead.business_name,
          timestamp: ts,
          type,
          activity_type: type,
          channel:
            type.includes('sms') || type === 'contact_opted_out'
              ? 'SMS'
              : type.includes('email')
              ? 'EMAIL'
              : type.includes('call')
              ? 'CALL'
              : type.includes('stage')
              ? 'PIPELINE'
              : 'SYSTEM',
          title: r.title || 'CRM Activity',
          description: r.description || '',
          author: r.metadata?.author || 'CRM Automation',
          source: 'Neon PostgreSQL',
          metadata: r.metadata || undefined,
        };
        const key = makeDedupKey(evt);
        if (!byKey.has(key)) {
          byKey.set(key, evt);
        }
      }
    }

    if (smsRes && smsRes.ok) {
      const smsData = await smsRes.json().catch(() => ({}));
      const smsRows: any[] = Array.isArray(smsData?.messages) ? smsData.messages : [];
      for (const m of smsRows) {
        const isInbound = String(m.direction || '').toLowerCase() === 'inbound';
        const stUpper = String(m.status || 'SENT').toUpperCase();
        const isFailed =
          stUpper === 'FAILED' ||
          stUpper === 'TIMEOUT' ||
          stUpper === 'ERROR' ||
          stUpper === 'UNDELIVERED' ||
          stUpper === 'DELIVERY_FAILED' ||
          stUpper === 'SENDING_FAILED';
        const isOptOut = stUpper === 'OPTED_OUT';
        const type: ActivityEvent['type'] = isFailed
          ? 'sms_failed'
          : isInbound
          ? isOptOut
            ? 'contact_opted_out'
            : 'sms_received'
          : 'sms_sent';
        const ts = new Date(m.sentAt || m.createdAt || Date.now()).toISOString();
        const evt: ActivityEvent = {
          id: `db-sms-${m.id}`,
          activity_id: `db-sms-${m.id}`,
          lead_id: lead.lead_id,
          lead_name: lead.business_name,
          timestamp: ts,
          type,
          activity_type: type,
          channel: 'SMS',
          title: isFailed
            ? `SMS Failed to ${m.phone || lead.phone || ''}`
            : isInbound
            ? isOptOut
              ? `Contact Opted Out via SMS (${m.phone || ''})`
              : `Inbound SMS Received from ${m.phone || ''}`
            : `SMS Sent to ${m.phone || lead.phone || ''}`,
          description: String(m.message || '').slice(0, 120),
          author: isInbound ? lead.contact_name || lead.business_name || 'Prospect' : 'Sophia (AI Sales Rep)',
          source: 'Neon PostgreSQL',
          metadata: {
            smsId: m.id,
            externalMessageId: m.externalMessageId,
            phone: m.phone,
            status: m.status,
            direction: isInbound ? 'INBOUND' : 'OUTBOUND',
            method: 'SMS',
          },
        };
        const key = makeDedupKey(evt);
        if (!byKey.has(key)) {
          byKey.set(key, evt);
        }
      }
    }
  } catch (err) {
    console.warn('fetchLeadTimelineActivities server fetch warning:', err);
  }

  return Array.from(byKey.values()).sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
}

export function getImportHistory(): ImportHistoryItem[] {
  try {
    const raw = localStorage.getItem(IMPORT_HISTORY_KEY);
    if (raw !== null) return JSON.parse(raw);
  } catch (e) {
    // fallback
  }

  return [];
}

export function addImportHistory(item: ImportHistoryItem): void {
  try {
    const current = getImportHistory();
    const updated = [item, ...current];
    writeLocalStorageArrayCapped(IMPORT_HISTORY_KEY, updated, MAX_LOCAL_IMPORT_HISTORY);
  } catch (e) {
    console.error('Failed to save import history', e);
  }
}

export function resetToDemoData(): void {
  clearAllLeads();
}
