import React, { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo, Suspense } from 'react';
import { LeadsTable } from './LeadsTable';
import { BulkActionsToolbar } from './BulkActionsToolbar';
import { bulkUpdateStage, getLeads } from '../services/leadService';

import { lazyNamed } from '../utils/lazyRetry';
const BulkTagModal = lazyNamed(() => import('./BulkTagModal'), 'BulkTagModal');
const BulkMultiDialSetupModal = lazyNamed(
  () => import('./BulkMultiDialSetupModal'),
  'BulkMultiDialSetupModal'
);
const AddLeadsToCampaignModal = lazyNamed(
  () => import('./command-center/AddLeadsToCampaignModal'),
  'AddLeadsToCampaignModal'
);
const BulkChangeStageModal = lazyNamed(
  () => import('./command-center/BulkChangeStageModal'),
  'BulkChangeStageModal'
);
const BulkProgressOverlay = lazyNamed(
  () => import('./BulkProgressOverlay'),
  'BulkProgressOverlay'
);
const BulkManualMultiDialer = lazyNamed(
  () => import('./BulkManualMultiDialer'),
  'BulkManualMultiDialer'
);
const BulkAssignModal = lazyNamed(() => import('./BulkAssignModal'), 'BulkAssignModal');
import { BulkQueueController, BulkProgress, QueueItem } from '../services/bulkQueueService';
import { Lead, ActivityEvent, PipelineStage, LeadSMSUnreadInfo } from '../types';
import {
  generateSophiaSMS,
  sendOutboundSMS,
  validateAndNormalizePhone,
  checkSMSEligibility,
  markLeadFailSmsAfterAttempt,
  recordSmsSendAttemptClient,
  getSMSMessages,
  prepareBulkConfirmContactRecipients,
  BulkSmsPreparationSummary,
} from '../services/messagingService';
import { generateSophiaEmail, markEmailPrepared, saveEmailDraft, buildGmailComposeUrl } from '../services/emailService';
import { checkAIBackend, runAICall, INTER_CALL_PAUSE_MS, bulkSleep } from '../services/bulkAICallService';
import { updateLead, addActivity } from '../services/leadService';
import { CheckCircle2, AlertCircle, X, Play, RotateCcw, Send } from 'lucide-react';
import {
  LeadPageQueryContext,
  BulkDeleteResult,
  BulkStageUpdateResult,
  filterAndSortLeads,
  getPaginatedPageLeads,
  getSelectedLeadsAcrossPages,
  getSelectedLeadIdsAcrossPages,
  removeDeletedIdsFromSelection,
} from '../utils/leadSelection';

// ── Props ─────────────────────────────────────────────────────────────────────

interface LeadsPageProps {
  leads: Lead[];
  activities: ActivityEvent[];
  unreadSmsByLead?: Record<string, LeadSMSUnreadInfo>;
  selectedLeadIds: Set<string>;
  onSelectionChange: (ids: Set<string>) => void;
  onSelectLead: (lead: Lead) => void;
  onOpenImport: (mode?: 'upload' | 'sheets' | 'paste' | 'preset') => void;
  onOpenAddLead: () => void;
  onBulkUpdateStage: (
    leadIds: string[],
    stage: PipelineStage | string
  ) => Promise<BulkStageUpdateResult | void> | void;
  onBulkDelete: (leadIds: string[], pageContext?: LeadPageQueryContext) => Promise<BulkDeleteResult | void>;
  onTriggerAIEnrichment: (leadIds: string[]) => Promise<void>;
  onClearAllLeads: () => Promise<void>;
  onOpenDialer: (lead: Lead) => void;
  onOpenAICall: (lead: Lead) => void;
  onImportComplete?: (
    newLeads: Lead[],
    fileName: string,
    totalCount: number,
    skipDuplicateCheck?: boolean,
    options?: {
      allowPossible?: boolean;
      allowPossibleRowIndices?: number[];
      alreadySyncedToServer?: boolean;
      serverResult?: any;
    }
  ) => Promise<unknown> | void;
  onRefreshData?: () => void;
  currentPage: number;
  serverTotal?: number;
  stageCounts?: Record<string, number>;
  onPageChange: (page: number) => void;
  globalSearchQuery?: string;
  globalFilters?: { stages: string[]; locations: string[] };
  activeBulkProgress: BulkProgress | null;
  setActiveBulkProgress: (progress: BulkProgress | null) => void;
  onTableStateChange?: (state: {
    sortedLeads: Lead[];
    pageLeads: Lead[];
    pageContext: LeadPageQueryContext;
  }) => void;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const OUTREACH_GAP_MS = 5 * 60 * 1000; // 5 minutes between each Email (SMS uses no gap — Telnyx handles compliance)

const STAGE_ORDER: string[] = [
  'New Lead', 'Contacted', 'Audit Sent', 'Proposal Sent', 'Won', 'Retainer', 'Archived',
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function getSelectedLeads(allLeads: Lead[], ids: Set<string>): Lead[] {
  return allLeads.filter(
    (l) => ids.has(l.lead_id) || (l.id && ids.has(String(l.id))) || ((l as any).leadId && ids.has((l as any).leadId))
  );
}

function nextStage(current?: string): string {
  const idx = STAGE_ORDER.indexOf(current || 'New Lead');
  return idx >= 0 && idx < STAGE_ORDER.length - 1
    ? STAGE_ORDER[idx + 1]
    : current || 'New Lead';
}

// ── Component ─────────────────────────────────────────────────────────────────

export const LeadsPage: React.FC<LeadsPageProps> = (props) => {
  const { leads, activities, selectedLeadIds, activeBulkProgress, setActiveBulkProgress } = props;

  const [showBulkAssignModal, setShowBulkAssignModal] = useState(false);
  const [showTagModal, setShowTagModal] = useState(false);
  const [showMultiDialModal, setShowMultiDialModal] = useState(false);
  const [showBulkDeleteModal, setShowBulkDeleteModal] = useState(false);
  const [isDeletingBulk, setIsDeletingBulk] = useState(false);
  const [bulkDeleteError, setBulkDeleteError] = useState<string | null>(null);
  const [deleteNotice, setDeleteNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [showAddCampaignModal, setShowAddCampaignModal] = useState(false);
  const [showChangeStageModal, setShowChangeStageModal] = useState(false);
  const [isUpdatingStage, setIsUpdatingStage] = useState(false);
  const [bulkSmsConfirmSummary, setBulkSmsConfirmSummary] = useState<BulkSmsPreparationSummary | null>(null);
  const [isPreparingBulkSms, setIsPreparingBulkSms] = useState(false);
  const stageUpdateLockRef = useRef(false);
  const activeBulkProgressRef = useRef(activeBulkProgress);
  activeBulkProgressRef.current = activeBulkProgress;
  const hasActiveBulkSmsRun = Boolean(
    activeBulkProgress?.opType === 'SMS' && !activeBulkProgress.isComplete
  );
  const [pageState, setPageState] = useState<{
    sortedLeads: Lead[];
    pageLeads: Lead[];
    pageContext: LeadPageQueryContext;
  } | null>(null);
  const activeControllerRef = useRef<BulkQueueController | null>(null);
  const leadsRef = useRef(leads);
  const scrollRef = useRef<HTMLDivElement>(null);
  const onTableStateChangeRef = useRef(props.onTableStateChange);
  onTableStateChangeRef.current = props.onTableStateChange;

  const handleTablePageStateChange = useCallback(
    (nextState: {
      sortedLeads: Lead[];
      pageLeads: Lead[];
      pageContext: LeadPageQueryContext;
    }) => {
      setPageState(nextState);
      onTableStateChangeRef.current?.(nextState);
    },
    []
  );

  const fallbackPageState = useMemo(() => {
    const contextBase: LeadPageQueryContext = {
      page: props.currentPage || 1,
      pageSize: 100,
      view: 'All Leads',
      sortField: 'lead_score',
      sortOrder: 'desc',
      searchQuery: props.globalSearchQuery || '',
      stages: props.globalFilters?.stages || [],
      locations: props.globalFilters?.locations || [],
      columnFilters: {},
    };
    const sorted = filterAndSortLeads(leads, contextBase, activities);
    const paged = getPaginatedPageLeads(sorted, contextBase.page, contextBase.pageSize, {
      clampPage: true,
    });
    return {
      sortedLeads: sorted,
      pageLeads: paged.pageLeads,
      pageContext: { ...contextBase, page: paged.page },
    };
  }, [leads, activities, props.currentPage, props.globalSearchQuery, props.globalFilters]);

  const allMatchingLeads = pageState ? pageState.sortedLeads : fallbackPageState.sortedLeads;
  const currentPageContext = pageState ? pageState.pageContext : fallbackPageState.pageContext;

  const allSelectedLeads = useMemo(
    () => getSelectedLeadsAcrossPages(allMatchingLeads, selectedLeadIds),
    [allMatchingLeads, selectedLeadIds]
  );
  const allSelectedIds = useMemo(
    () => getSelectedLeadIdsAcrossPages(allMatchingLeads, selectedLeadIds),
    [allMatchingLeads, selectedLeadIds]
  );

  useEffect(() => {
    if (!deleteNotice) return;
    const timer = window.setTimeout(() => setDeleteNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [deleteNotice]);
  
  const handleAdvanceManualCall = useCallback(async () => {
    if (activeControllerRef.current) {
        await activeControllerRef.current.advanceManualCall();
    } else {
        console.warn('[LeadsPage] handleAdvanceManualCall triggered but activeController is null - ignoring (session already closed).');
    }
  }, []);

  useLayoutEffect(() => {
    if (scrollRef.current) {
      const top = sessionStorage.getItem('leads-scroll-top');
      const left = sessionStorage.getItem('leads-scroll-left');
      if (top) scrollRef.current.scrollTop = parseInt(top, 10);
      if (left) scrollRef.current.scrollLeft = parseInt(left, 10);
    }
    
    return () => {
      if (scrollRef.current) {
        sessionStorage.setItem('leads-scroll-top', scrollRef.current.scrollTop.toString());
        sessionStorage.setItem('leads-scroll-left', scrollRef.current.scrollLeft.toString());
      }
      window.removeEventListener('advance-manual-call', handleAdvanceManualCall as EventListener);
    };
  }, []);
  
  useEffect(() => {
    window.addEventListener('advance-manual-call', handleAdvanceManualCall as EventListener);
    return () => window.removeEventListener('advance-manual-call', handleAdvanceManualCall as EventListener);
  }, [handleAdvanceManualCall]);

  leadsRef.current = leads;
  // Always-fresh selection so bulk handlers never act on a stale snapshot
  const selectedIdsRef = useRef(selectedLeadIds);
  selectedIdsRef.current = selectedLeadIds;
  // Aborts the in-flight AI call (and hangs it up) on cancel / close
  const aiCallAbortRef = useRef<AbortController | null>(null);

  const executeBulkStageUpdate = useCallback(
    async (
      targetIds: string[],
      stage: PipelineStage | string
    ): Promise<BulkStageUpdateResult | void> => {
      const uniqueIds = Array.from(
        new Set((Array.isArray(targetIds) ? targetIds : []).map((id) => String(id).trim()).filter(Boolean))
      );
      if (uniqueIds.length === 0 || stageUpdateLockRef.current) return;

      stageUpdateLockRef.current = true;
      setIsUpdatingStage(true);
      try {
        const result = props.onBulkUpdateStage
          ? await props.onBulkUpdateStage(uniqueIds, stage)
          : await bulkUpdateStage(uniqueIds, stage);

        if (result && result.success === false) {
          setDeleteNotice({
            type: 'error',
            message: result.error || result.message || 'Failed to update selected leads.',
          });
          return result;
        }

        const updatedIds =
          result && 'updatedIds' in result && Array.isArray(result.updatedIds)
            ? result.updatedIds
            : uniqueIds;
        const updatedRecords = allMatchingLeads.filter(
          (l) =>
            updatedIds.includes(l.lead_id) ||
            (l.id !== undefined && l.id !== null && updatedIds.includes(String(l.id)))
        );
        props.onSelectionChange(
          removeDeletedIdsFromSelection(selectedIdsRef.current, updatedIds, updatedRecords)
        );

        const updatedCount =
          result && typeof result.updatedCount === 'number'
            ? result.updatedCount
            : updatedIds.length;
        const failedCount =
          result && typeof result.failedCount === 'number' ? result.failedCount : 0;
        const resolvedStage = (result && result.stage) || String(stage);

        setDeleteNotice({
          type: failedCount > 0 ? 'error' : 'success',
          message:
            (result && result.message) ||
            (failedCount > 0
              ? `Moved ${updatedCount} lead${updatedCount === 1 ? '' : 's'} to ${resolvedStage}; ${failedCount} could not be updated.`
              : `Moved ${updatedCount} lead${updatedCount === 1 ? '' : 's'} to ${resolvedStage}.`),
        });
        return result;
      } catch (err: any) {
        const errMsg = err?.message || 'Failed to update lead stage.';
        setDeleteNotice({ type: 'error', message: errMsg });
        return {
          success: false,
          partialSuccess: false,
          stage: String(stage),
          updatedCount: 0,
          failedCount: uniqueIds.length,
          updatedIds: [],
          failedIds: uniqueIds,
          error: errMsg,
        };
      } finally {
        stageUpdateLockRef.current = false;
        setIsUpdatingStage(false);
      }
    },
    [allMatchingLeads, props.onBulkUpdateStage, props.onSelectionChange]
  );

  const handleBulkChangeStageConfirm = useCallback(
    async (stage: PipelineStage) => {
      return await executeBulkStageUpdate(allSelectedIds, stage);
    },
    [allSelectedIds, executeBulkStageUpdate]
  );

  // ── Progress callback ─────────────────────────────────────────────────────
  const onProgress = useCallback((p: BulkProgress) => {
    setActiveBulkProgress({ ...p });
  }, [setActiveBulkProgress]);

  const handleCancel = useCallback(() => {
    console.log('[LeadsPage] handleCancel called. Trace:');
    console.trace();
    aiCallAbortRef.current?.abort();
    activeControllerRef.current?.cancel();
    activeControllerRef.current = null;
  }, []);

  const handleClose = useCallback(() => {
    console.log('[LeadsPage] handleClose called. Trace:');
    console.trace();
    aiCallAbortRef.current?.abort();
    activeControllerRef.current = null;
    setActiveBulkProgress(null);
  }, [setActiveBulkProgress]);

  // ── BULK AI CALL ──────────────────────────────────────────────────────────
  const handleBulkAICall = useCallback(async () => {
    const selected = getSelectedLeads(leadsRef.current, selectedIdsRef.current);
    if (!selected.length) return;

    activeControllerRef.current?.cancel();
    aiCallAbortRef.current?.abort();

    // Fail fast if the AI calling backend is unconfigured/unreachable.
    // There is no simulation fallback: no calls are placed or recorded.
    const health = await checkAIBackend();
    if (!health.ok) {
      console.warn(`[Bulk AI Call] AI backend unavailable:`, health.error);
      onProgress({
        opType: 'AI_CALL',
        total: selected.length,
        pending: 0,
        running: 0,
        successful: 0,
        failed: selected.length,
        skipped: 0,
        cancelled: 0,
        currentLeadName: health.error || 'AI calling backend unavailable',
        isComplete: true,
        items: [],
      });
      return;
    }

    const abort = new AbortController();
    aiCallAbortRef.current = abort;

    const controller = new BulkQueueController({
      opType: 'AI_CALL',
      gapMs: 0,
      onProgress,
      executor: async (item) => {
        if (abort.signal.aborted) return { success: false, error: 'Cancelled' };
        const lead = leadsRef.current.find((l) => l.lead_id === item.leadId || String(l.id) === item.leadId || (l as any).leadId === item.leadId);
        if (!lead) return { success: false, error: 'Lead not found' };
        if (!lead.phone) return { success: false, error: 'No phone number' };

        const result = await runAICall(lead, abort.signal);

        // CRM update rule (same as the single-call modal):
        //   real conversation  -> log activity + New Lead -> Contacted
        //   voicemail / no answer / failed / cancelled -> leave the lead untouched
        if (result.success && result.connected) {
          try {
            const now = Date.now();
            addActivity({
              id: `act-ai-call-${now}-${lead.lead_id}`,
              activity_id: `act-ai-call-${now}-${lead.lead_id}`,
              lead_id: lead.lead_id,
              lead_name: lead.business_name,
              timestamp: new Date().toISOString(),
              type: 'call_completed',
              activity_type: 'call_completed',
              channel: 'AI_CALL',
              title: `Sophia AI Call Completed (${result.durationSec ?? 0}s)`,
              description: `Bulk AI call connected — prospect spoke (${result.prospectTurns ?? 0} responses).`,
              author: 'Sophia (AI Sales Rep)',
              source: 'Sophia (AI)',
              metadata: {
                direction: 'OUTBOUND',
                status: 'COMPLETED',
                call_id: result.callControlId,
                bulk: true,
              },
            } as any);

            const latest = leadsRef.current.find((l) => l.lead_id === lead.lead_id) || lead;
            const stage = String(latest.pipeline_stage || '').toLowerCase().replace('_', ' ');
            if (!stage || stage === 'new lead') {
              await props.onBulkUpdateStage([lead.lead_id], 'Contacted');
            }
          } catch (e) {
            console.error('[Bulk AI_CALL] CRM update failed for', lead.lead_id, e);
          }
        }

        if (!abort.signal.aborted) await bulkSleep(INTER_CALL_PAUSE_MS);
        return result.success
          ? { success: true }
          : { success: false, error: result.error || 'Call failed' };
      },
    });

    activeControllerRef.current = controller;
    controller.enqueue(
      selected.map((l) => ({ leadId: l.lead_id, leadName: l.business_name || l.lead_id }))
    );
    controller.start();
  }, [onProgress, props.onBulkUpdateStage]);

  // ── BULK MANUAL CALL ──────────────────────────────────────────────────────
  const handleBulkManualCall = useCallback(async () => {
    const selected = getSelectedLeads(leadsRef.current, selectedIdsRef.current);
    if (!selected.length) return;

    activeControllerRef.current?.cancel();

    const controller = new BulkQueueController({
      opType: 'MANUAL_CALL',
      gapMs: 0,
      onProgress,
      executor: async (item) => {
        const lead = leadsRef.current.find((l) => l.lead_id === item.leadId || String(l.id) === item.leadId || (l as any).leadId === item.leadId);
        if (!lead) return { success: false, error: 'Lead not found' };
        props.onOpenDialer(lead);
        // Manual call waits for advanceManualCall signal from overlay
        return { success: true };
      },
    });

    activeControllerRef.current = controller;
    controller.enqueue(
      selected.map((l) => ({ leadId: l.lead_id, leadName: l.business_name || l.lead_id }))
    );
    controller.start();
  }, [onProgress, props.onOpenDialer]);

  const handleBulkManualMultiDial = useCallback(() => {
    setShowMultiDialModal(true);
  }, []);

  const handleStartMultiDial = useCallback((leads: Lead[]) => {
    setShowMultiDialModal(false);
    
    // Filter leads with valid phone numbers
    const validLeads = leads.filter(l => l.phone && l.phone.trim().length > 0);
    
    if (validLeads.length === 0) {
      alert('No selected leads have valid phone numbers.');
      return;
    }

    // Prepare controller
    const controller = new BulkQueueController({
      opType: 'MULTI_MANUAL_CALL',
      gapMs: 0,
      onProgress,
      executor: async (item) => {
        const lead = leadsRef.current.find((l) => l.lead_id === item.leadId || String(l.id) === item.leadId || (l as any).leadId === item.leadId);
        if (!lead) return { success: false, error: 'Lead not found' };
        
        // Navigate to lead details
        props.onSelectLead(lead);
        
        // Open dialer
        // Note: The DialerModal might need a way to know it's in multi-dial mode 
        // to handle closing and advancing automatically, but we start with opening it.
        props.onOpenDialer(lead);
        
        return { success: true };
      },
    });

    activeControllerRef.current = controller;
    console.log('[LeadsPage] handleStartMultiDial: Controller assigned.');
    controller.enqueue(
      validLeads.map((l) => ({ leadId: l.lead_id, leadName: l.business_name || l.lead_id }))
    );
    controller.start();
  }, [onProgress, props.onSelectLead, props.onOpenDialer]);


  // ── BULK ENRICH ──────────────────────────────────────────────────────────
  const handleBulkEnrich = useCallback(async () => {
    const selected = getSelectedLeads(leadsRef.current, selectedIdsRef.current);
    if (!selected.length) return;

    activeControllerRef.current?.cancel();

    const controller = new BulkQueueController({
      opType: 'ENRICH',
      gapMs: 0,
      onProgress,
      executor: async (item) => {
        try {
          await props.onTriggerAIEnrichment([item.leadId]);
          return { success: true };
        } catch (err: any) {
          return { success: false, error: err?.message ?? 'Enrichment failed' };
        }
      },
    });

    activeControllerRef.current = controller;
    controller.enqueue(
      selected.map((l) => ({ leadId: l.lead_id, leadName: l.business_name || l.lead_id }))
    );
    controller.start();
  }, [onProgress, props.onTriggerAIEnrichment]);

  // ── BULK SMS — throttled 1/sec per sender, pause after 5 consecutive failures ──
  const startBulkSmsBatch = useCallback(async (targetLeads: Lead[]) => {
    if (!targetLeads.length) return;
    if (
      activeBulkProgressRef.current?.opType === 'SMS' &&
      !activeBulkProgressRef.current.isComplete
    ) {
      return;
    }

    // Deduplicate targetLeads by normalized E.164 phone as a defensive guard
    const dedupedLeads: Lead[] = [];
    const seenPhones = new Set<string>();
    for (const l of targetLeads) {
      const pv = validateAndNormalizePhone(l.phone_e164 || l.phone);
      if (pv.valid && pv.e164) {
        if (seenPhones.has(pv.e164)) continue;
        seenPhones.add(pv.e164);
      }
      dedupedLeads.push(l);
    }
    if (!dedupedLeads.length) return;

    activeControllerRef.current?.cancel();

    const batchId = `sms_batch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const controller = new BulkQueueController({
      opType: 'SMS',
      gapMs: 0, // per-sending-number 1/sec throttle & Retry-After backoff handled in sendOutboundSMS/server
      batchId,
      pauseAfterConsecutiveFailures: 5,
      onProgress,
      executor: async (item) => {
        const lead = leadsRef.current.find(
          (l) =>
            l.lead_id === item.leadId ||
            String(l.id) === item.leadId ||
            (l as any).leadId === item.leadId
        );
        if (!lead) return { success: false, error: 'Lead not found' };
        if (!lead.phone) {
          const reason = 'No phone number — moved to Fail SMS';
          await markLeadFailSmsAfterAttempt(
            lead,
            'No phone number — SMS failed'
          ).catch(() => {});
          await recordSmsSendAttemptClient({
            batchId,
            leadId: lead.lead_id,
            phone: '',
            httpStatus: 422,
            errorCode: 'NO_PHONE',
            errorMessage: reason,
          });
          return { success: false, error: reason };
        }

        const phoneVal = validateAndNormalizePhone(lead.phone);
        const eligibility = checkSMSEligibility(lead, phoneVal);
        if (!eligibility.canSend) {
          const reason = eligibility.reason || 'Not eligible';
          if (eligibility.status === 'OPTED_OUT') {
            return { success: false, skipped: true, error: reason };
          }
          if (!phoneVal.valid || !phoneVal.e164 || eligibility.status === 'BLOCKED') {
            await markLeadFailSmsAfterAttempt(
              lead,
              eligibility.reason || 'Invalid or blocked phone number for SMS',
              phoneVal.display || lead.phone
            ).catch(() => {});
          }
          await recordSmsSendAttemptClient({
            batchId,
            leadId: lead.lead_id,
            phone: phoneVal.e164 || phoneVal.display || lead.phone || '',
            httpStatus: 422,
            errorCode: eligibility.status || 'SMS_BLOCKED',
            errorMessage: reason,
          });
          return { success: false, error: reason };
        }

        const recipientE164 = phoneVal.e164 || phoneVal.display;
        const idempotencyKey = `bulk:${batchId}:${phoneVal.e164 || lead.lead_id}`;

        try {
          const generated = await generateSophiaSMS(lead, {
            smsType: 'Confirm Contact',   // ← always Step 1
            personalizationLevel: 'High',
          });
          await sendOutboundSMS({
            lead,
            content: generated.content,
            smsType: 'Confirm Contact',
            personalizationLevel: generated.personalization_level,
            recipientPhone: recipientE164,
            batchId,
            idempotencyKey,
          });
          return { success: true };
        } catch (err: any) {
          const isGuardSkip =
            err?.httpStatus === 409 &&
            (err?.errorCode === 'ALREADY_CONTACTED' ||
              err?.errorCode === 'RECENT_SEND_BLOCKED' ||
              err?.errorCode === 'OPTED_OUT');
          if (isGuardSkip) {
            return { success: false, skipped: true, error: err?.message || 'Skipped by recipient guard' };
          }
          return { success: false, error: err?.message ?? 'SMS send failed' };
        }
      },
    });

    activeControllerRef.current = controller;
    controller.enqueue(
      dedupedLeads.map((l) => ({ leadId: l.lead_id, leadName: l.business_name || l.lead_id }))
    );
    controller.start();
  }, [onProgress]);

  const handleBulkSMS = useCallback(async () => {
    if (
      isPreparingBulkSms ||
      (activeBulkProgressRef.current?.opType === 'SMS' && !activeBulkProgressRef.current.isComplete)
    ) {
      return;
    }
    const selected = getSelectedLeads(leadsRef.current, selectedIdsRef.current);
    if (!selected.length) return;

    setIsPreparingBulkSms(true);
    try {
      const existingMessages = await getSMSMessages(undefined, false).catch(() => []);
      const summary = prepareBulkConfirmContactRecipients(selected, { existingMessages });
      setBulkSmsConfirmSummary(summary);
    } finally {
      setIsPreparingBulkSms(false);
    }
  }, [isPreparingBulkSms]);

  const handleResumeBulk = useCallback(() => {
    void activeControllerRef.current?.resume();
  }, []);

  const handleRetryFailedBulkSMS = useCallback(async (failedItems: QueueItem[]) => {
    const failedIds = new Set(failedItems.map((i) => String(i.leadId)));
    if (failedIds.size === 0) return;
    const failedLeads = leadsRef.current.filter(
      (l) =>
        failedIds.has(String(l.lead_id)) ||
        (l.id !== undefined && failedIds.has(String(l.id))) ||
        ((l as any).leadId && failedIds.has(String((l as any).leadId)))
    );
    if (!failedLeads.length) return;
    await startBulkSmsBatch(failedLeads);
  }, [startBulkSmsBatch]);

  // ── BULK EMAIL — BST queue, 5-min gap ────────────────────────────────────
  const handleBulkEmail = useCallback(async () => {
    const selected = getSelectedLeads(leadsRef.current, selectedIdsRef.current);
    if (!selected.length) return;

    activeControllerRef.current?.cancel();

    const controller = new BulkQueueController({
      opType: 'EMAIL',
      gapMs: OUTREACH_GAP_MS,
      onProgress,
      executor: async (item) => {
        const lead = leadsRef.current.find((l) => l.lead_id === item.leadId || String(l.id) === item.leadId || (l as any).leadId === item.leadId);
        if (!lead) return { success: false, error: 'Lead not found' };

        const recipientEmail = lead.email;
        if (!recipientEmail) return { success: false, error: 'No email address — skipped' };

        try {
          const generated = await generateSophiaEmail(lead);

          const draft = saveEmailDraft({
            lead_id: lead.lead_id,
            business_name: lead.business_name || '',
            contact_name: lead.contact_name,
            recipient: recipientEmail,
            subject: generated.subject,
            subject_options: generated.subject_options,
            body: generated.body,
            email_type: generated.email_type,
            personalization_level: generated.personalization_level,
            key_opportunity: generated.key_opportunity,
            suggested_cta: generated.suggested_cta,
            generated_by: 'Sophia (AI Sales Rep)',
            status: 'DRAFT',
          });

          markEmailPrepared(draft, lead);
          return { success: true };
        } catch (err: any) {
          return { success: false, error: err?.message ?? 'Email preparation failed' };
        }
      },
    });

    activeControllerRef.current = controller;
    controller.enqueue(
      selected.map((l) => ({ leadId: l.lead_id, leadName: l.business_name || l.lead_id }))
    );
    controller.start();
  }, [onProgress]);

  // ── BULK TAG ──────────────────────────────────────────────────────────────
  const handleBulkTagConfirm = useCallback(async (tag: string) => {
    const trimmed = tag.trim();
    if (!trimmed) return;
    await Promise.all(
      allSelectedIds.map(async (id) => {
        const existing = leadsRef.current.find(
          (l) => l.lead_id === id || String(l.id) === id || ((l as any).leadId && (l as any).leadId === id)
        );
        const existingTags = existing?.tags || [];
        const mergedTags = Array.from(new Set([...existingTags, trimmed]));
        return updateLead(existing ? existing.lead_id : id, { tags: mergedTags }, existing);
      })
    );
    props.onRefreshData?.();
    setShowTagModal(false);
  }, [allSelectedIds, props.onRefreshData]);

  // ── BULK ASSIGN ───────────────────────────────────────────────────────────
  const handleBulkAssign = useCallback(() => {
    setShowBulkAssignModal(true);
  }, []);

  // ── ADVANCE STAGE ─────────────────────────────────────────────────────────
  const handleBulkMoveStage = useCallback(async () => {
    if (allSelectedIds.length === 0 || stageUpdateLockRef.current) return;

    const groupedByNextStage = new Map<string, string[]>();
    for (const id of allSelectedIds) {
      const lead = leadsRef.current.find((l) => l.lead_id === id || String(l.id) === String(id));
      const next = nextStage(lead?.pipeline_stage);
      const bucket = groupedByNextStage.get(next) || [];
      bucket.push(id);
      groupedByNextStage.set(next, bucket);
    }

    for (const [targetStage, groupIds] of groupedByNextStage.entries()) {
      await executeBulkStageUpdate(groupIds, targetStage);
    }
  }, [allSelectedIds, executeBulkStageUpdate]);

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="flex flex-col w-full h-full px-4 py-4 gap-0">
      {deleteNotice && (
        <div
          role="status"
          className={`mb-3 flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2 text-xs font-medium ${
            deleteNotice.type === 'success'
              ? 'border-emerald-500/40 bg-emerald-950/50 text-emerald-200'
              : 'border-rose-500/40 bg-rose-950/50 text-rose-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {deleteNotice.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-rose-400 flex-shrink-0" />
            )}
            <span>{deleteNotice.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setDeleteNotice(null)}
            className="text-slate-400 hover:text-white cursor-pointer"
            aria-label="Dismiss notification"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {activeBulkProgress?.opType === 'SMS' && (activeBulkProgress.isPaused || (activeBulkProgress.pauseError && !activeBulkProgress.isComplete)) && (
        <div
          role="alert"
          className="mb-3 rounded-lg border border-amber-500/50 bg-amber-950/50 px-4 py-3 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="font-semibold text-amber-100">
                Bulk SMS paused after 5 consecutive failures ({activeBulkProgress.successful} sent, {activeBulkProgress.failed} failed)
              </div>
              {activeBulkProgress.pauseError && (
                <div className="text-[11px] text-amber-200/90 mt-0.5 break-words">
                  {activeBulkProgress.pauseError}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleResumeBulk}
              className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 hover:bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white transition"
            >
              <Play className="w-3.5 h-3.5" />
              Resume
            </button>
            <button
              type="button"
              onClick={handleCancel}
              className="rounded-md bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-200 transition"
            >
              End Run
            </button>
          </div>
        </div>
      )}

      {activeBulkProgress?.opType === 'SMS' && activeBulkProgress.isComplete && (
        <div
          role="status"
          className={`mb-3 rounded-lg border px-4 py-3 text-xs ${
            activeBulkProgress.failed > 0
              ? 'border-rose-500/40 bg-rose-950/35 text-rose-100'
              : 'border-emerald-500/40 bg-emerald-950/35 text-emerald-100'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              {activeBulkProgress.failed > 0 ? (
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
              <div>
                <span className="font-semibold">Bulk SMS run finished:</span>{' '}
                <span>{activeBulkProgress.successful} sent</span>
                {activeBulkProgress.skipped > 0 && (
                  <> · <span className="text-slate-300">{activeBulkProgress.skipped} skipped</span></>
                )}
                {' · '}
                <span className={activeBulkProgress.failed > 0 ? 'text-rose-300 font-semibold' : ''}>
                  {activeBulkProgress.failed} failed
                </span>
                {activeBulkProgress.pauseError && (
                  <p className="text-[11px] text-amber-300 mt-0.5 break-words">
                    Last error threshold hit: {activeBulkProgress.pauseError}
                  </p>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2">
              {activeBulkProgress.failed > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    void handleRetryFailedBulkSMS(
                      activeBulkProgress.items.filter((i) => i.status === 'FAILED')
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 hover:bg-rose-500 px-3 py-1.5 text-xs font-semibold text-white transition"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Retry failed only ({activeBulkProgress.failed})
                </button>
              )}
              <button
                type="button"
                onClick={handleClose}
                className="text-slate-400 hover:text-white p-1"
                aria-label="Dismiss bulk SMS summary"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
          {activeBulkProgress.failed > 0 && (
            <div className="mt-2.5 max-h-36 overflow-y-auto rounded border border-rose-500/25 bg-black/25 divide-y divide-rose-500/20">
              {activeBulkProgress.items
                .filter((i) => i.status === 'FAILED')
                .map((item) => (
                  <div key={item.id} className="px-3 py-1.5 flex items-baseline justify-between gap-3">
                    <span className="font-medium text-rose-100 truncate">{item.leadName}</span>
                    <span className="text-[11px] text-rose-300 break-words text-right">
                      {item.error || 'SMS send failed'}
                    </span>
                  </div>
                ))}
            </div>
          )}
        </div>
      )}

      {allSelectedIds.length > 0 && (
        <div className="flex items-center gap-4 mb-3">
          <BulkActionsToolbar
            selectedCount={allSelectedIds.length}
            isUpdatingStage={isUpdatingStage}
            isBulkSmsRunning={hasActiveBulkSmsRun || isPreparingBulkSms}
            onBulkAssign={handleBulkAssign}
            onBulkMoveStage={handleBulkMoveStage}
            onBulkArchive={() => {
              void executeBulkStageUpdate(allSelectedIds, 'Archived');
            }}
            onBulkFailSms={() => {
              void executeBulkStageUpdate(allSelectedIds, 'Fail SMS');
            }}
            onBulkChangeStage={() => setShowChangeStageModal(true)}
            onBulkDelete={() => {
              setBulkDeleteError(null);
              setShowBulkDeleteModal(true);
            }}
            onBulkEnrich={handleBulkEnrich}
            onBulkAICall={handleBulkAICall}
            onBulkManualCall={handleBulkManualCall}
            onBulkManualMultiDial={handleBulkManualMultiDial}
            onBulkSMS={handleBulkSMS}
            onBulkEmail={handleBulkEmail}
            onBulkTag={() => setShowTagModal(true)}
            onBulkAddToCampaign={() => setShowAddCampaignModal(true)}
          />
        </div>
      )}

      <Suspense fallback={null}>
        {showBulkAssignModal && (
          <BulkAssignModal
            isOpen={showBulkAssignModal}
            onClose={() => setShowBulkAssignModal(false)}
            selectedLeadIds={allSelectedIds}
            onAssigned={() => {
              props.onRefreshData?.();
            }}
          />
        )}

        {showMultiDialModal && (
          <BulkMultiDialSetupModal
            isOpen={showMultiDialModal}
            onClose={() => setShowMultiDialModal(false)}
            onStart={handleStartMultiDial}
            selectedLeads={allSelectedLeads}
          />
        )}

        {showAddCampaignModal && (
          <AddLeadsToCampaignModal
            isOpen={showAddCampaignModal}
            onClose={() => setShowAddCampaignModal(false)}
            leadIds={allSelectedIds}
            onSuccess={() => {
              setShowAddCampaignModal(false);
              props.onRefreshData?.();
            }}
          />
        )}

        {showChangeStageModal && (
          <BulkChangeStageModal
            isOpen={showChangeStageModal}
            onClose={() => setShowChangeStageModal(false)}
            selectedCount={allSelectedIds.length}
            onConfirm={handleBulkChangeStageConfirm}
          />
        )}

        {activeBulkProgress && (
          activeBulkProgress.opType === 'MULTI_MANUAL_CALL' ? (
            <BulkManualMultiDialer
              progress={activeBulkProgress}
              onClose={handleClose}
              onCancel={handleCancel}
              onAdvanceManualCall={handleAdvanceManualCall}
            />
          ) : (
            <BulkProgressOverlay
              progress={activeBulkProgress}
              onClose={handleClose}
              onCancel={handleCancel}
              onResume={activeBulkProgress.opType === 'SMS' ? handleResumeBulk : undefined}
              onRetryFailedOnly={activeBulkProgress.opType === 'SMS' ? handleRetryFailedBulkSMS : undefined}
            />
          )
        )}

        {showTagModal && (
          <BulkTagModal
            isOpen={showTagModal}
            onClose={() => setShowTagModal(false)}
            onConfirm={handleBulkTagConfirm}
            selectedCount={allSelectedIds.length}
          />
        )}
      </Suspense>

      {bulkSmsConfirmSummary && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="bulk-sms-confirm-title"
        >
          <div className="bg-[var(--surface-container)] border border-[var(--hud-border-base)] rounded-xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-emerald-400 font-bold text-base">
                <Send className="w-4 h-4" />
                <h3 id="bulk-sms-confirm-title">Confirm Bulk SMS Batch</h3>
              </div>
              <button
                type="button"
                onClick={() => setBulkSmsConfirmSummary(null)}
                className="text-slate-400 hover:text-white p-1"
                aria-label="Close bulk SMS confirmation"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3.5 text-xs space-y-2">
              <div className="flex justify-between">
                <span className="text-slate-400">Unique recipients ready to send:</span>
                <span className="font-mono font-bold text-emerald-300">
                  {bulkSmsConfirmSummary.recipients.length}
                </span>
              </div>
              {bulkSmsConfirmSummary.skipped.length > 0 && (
                <div className="flex justify-between text-slate-400">
                  <span>Skipped before sending:</span>
                  <span className="font-mono font-semibold text-amber-300">
                    {bulkSmsConfirmSummary.skipped.length}
                  </span>
                </div>
              )}
              {bulkSmsConfirmSummary.duplicateCount > 0 && (
                <div className="flex justify-between text-[11px] text-slate-400 pl-2">
                  <span>• Duplicate phone numbers</span>
                  <span className="font-mono">{bulkSmsConfirmSummary.duplicateCount}</span>
                </div>
              )}
              {bulkSmsConfirmSummary.alreadyContactedCount > 0 && (
                <div className="flex justify-between text-[11px] text-slate-400 pl-2">
                  <span>• Already contacted via SMS</span>
                  <span className="font-mono">{bulkSmsConfirmSummary.alreadyContactedCount}</span>
                </div>
              )}
              {bulkSmsConfirmSummary.optedOutCount > 0 && (
                <div className="flex justify-between text-[11px] text-rose-300 pl-2">
                  <span>• Opted out of SMS</span>
                  <span className="font-mono">{bulkSmsConfirmSummary.optedOutCount}</span>
                </div>
              )}
              {bulkSmsConfirmSummary.invalidCount > 0 && (
                <div className="flex justify-between text-[11px] text-slate-400 pl-2">
                  <span>• Missing or invalid phone</span>
                  <span className="font-mono">{bulkSmsConfirmSummary.invalidCount}</span>
                </div>
              )}
            </div>

            <p className="text-[11px] text-slate-400 leading-relaxed">
              Sends Step 1 ("Confirm Contact") from the configured sender number at 1 message/sec with automatic duplicate-phone, consent, and opt-out protection.
            </p>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setBulkSmsConfirmSummary(null)}
                className="px-4 py-2 text-xs font-semibold text-[var(--outline)] hover:text-white bg-[var(--surface-dim)] rounded-lg transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkSmsConfirmSummary.recipients.length === 0 || hasActiveBulkSmsRun}
                onClick={() => {
                  const leadsToSend = bulkSmsConfirmSummary.recipients.map((r) => r.lead);
                  setBulkSmsConfirmSummary(null);
                  void startBulkSmsBatch(leadsToSend);
                }}
                className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg transition-colors shadow-lg shadow-emerald-600/20 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Send to {bulkSmsConfirmSummary.recipients.length}{' '}
                {bulkSmsConfirmSummary.recipients.length === 1 ? 'Recipient' : 'Recipients'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showBulkDeleteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="bg-[var(--surface-container)] border border-[var(--hud-border-base)] rounded-xl max-w-md w-full p-6 shadow-2xl">
            <h3 className="text-base font-bold text-white mb-2">
              Delete {allSelectedIds.length} Selected Lead{allSelectedIds.length === 1 ? '' : 's'}?
            </h3>
            <p className="text-xs text-[var(--outline)] mb-4">
              Are you sure you want to delete all {allSelectedIds.length} selected lead{allSelectedIds.length === 1 ? '' : 's'} across all selected pages? Only the selected leads will be deleted; unselected leads will remain untouched.
            </p>
            {bulkDeleteError && (
              <div className="mb-4 flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
                <AlertCircle className="w-4 h-4 text-rose-400 flex-shrink-0" />
                <span>{bulkDeleteError}</span>
              </div>
            )}
            <div className="flex justify-end gap-3">
              <button
                type="button"
                disabled={isDeletingBulk}
                onClick={() => {
                  setBulkDeleteError(null);
                  setShowBulkDeleteModal(false);
                }}
                className="px-4 py-2 text-xs font-semibold text-[var(--outline)] hover:text-white bg-[var(--surface-dim)] rounded-lg transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeletingBulk || allSelectedIds.length === 0}
                onClick={async () => {
                  const idsToDelete = getSelectedLeadIdsAcrossPages(
                    allMatchingLeads,
                    selectedLeadIds
                  );
                  if (idsToDelete.length === 0) {
                    setBulkDeleteError('No valid selected leads remaining to delete.');
                    props.onSelectionChange(new Set());
                    return;
                  }

                  setIsDeletingBulk(true);
                  setBulkDeleteError(null);
                  try {
                    const result = await props.onBulkDelete(idsToDelete, currentPageContext);
                    if (result && !result.success) {
                      const errMsg =
                        result.error || result.message || 'Failed to delete selected leads.';
                      setBulkDeleteError(errMsg);
                      setDeleteNotice({ type: 'error', message: errMsg });
                      return;
                    }
                    setShowBulkDeleteModal(false);
                    const deletedIds =
                      result && 'deletedIds' in result && Array.isArray(result.deletedIds)
                        ? result.deletedIds
                        : idsToDelete;
                    const deletedRecords = allMatchingLeads.filter(
                      (l) =>
                        deletedIds.includes(l.lead_id) ||
                        (l.id !== undefined && l.id !== null && deletedIds.includes(String(l.id)))
                    );
                    props.onSelectionChange(
                      removeDeletedIdsFromSelection(selectedLeadIds, deletedIds, deletedRecords)
                    );
                    const deletedCount =
                      result && 'deletedCount' in result
                        ? result.deletedCount
                        : deletedIds.length;
                    const failedCount =
                      result && 'failedCount' in result ? result.failedCount ?? 0 : 0;
                    const customMessage =
                      result && 'message' in result ? result.message : undefined;
                    setDeleteNotice({
                      type: failedCount > 0 ? 'error' : 'success',
                      message:
                        customMessage ||
                        (failedCount > 0
                          ? `Deleted ${deletedCount} selected lead${deletedCount === 1 ? '' : 's'}; ${failedCount} could not be deleted and remain selected.`
                          : `Deleted ${deletedCount} selected lead${deletedCount === 1 ? '' : 's'}.`),
                    });
                  } catch (err: any) {
                    const errMsg = err?.message || 'Failed to delete selected leads.';
                    setBulkDeleteError(errMsg);
                    setDeleteNotice({ type: 'error', message: errMsg });
                  } finally {
                    setIsDeletingBulk(false);
                  }
                }}
                className="px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-500 rounded-lg transition-colors shadow-lg shadow-red-600/20 disabled:opacity-50"
              >
                {isDeletingBulk
                  ? 'Deleting...'
                  : `Confirm Delete (${allSelectedIds.length})`}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex-1 flex flex-col min-h-0">
        <LeadsTable
          {...props}
          leads={leads}
          activities={activities}
          globalSearchQuery={props.globalSearchQuery}
          globalFilters={props.globalFilters}
          onPageStateChange={handleTablePageStateChange}
          scrollRef={scrollRef}
          onDeleteLead={async (id, ctx) => {
            const effectiveCtx = ctx || currentPageContext;
            const result = await props.onBulkDelete([id], effectiveCtx);
            if (result && !result.success) {
              setDeleteNotice({
                type: 'error',
                message: result.error || result.message || 'Failed to delete lead.',
              });
              return result;
            }
            const deletedIds =
              result && 'deletedIds' in result && Array.isArray(result.deletedIds)
                ? result.deletedIds
                : [id];
            const deletedRecords = allMatchingLeads.filter(
              (l) =>
                deletedIds.includes(l.lead_id) ||
                (l.id !== undefined && l.id !== null && deletedIds.includes(String(l.id)))
            );
            props.onSelectionChange(
              removeDeletedIdsFromSelection(selectedLeadIds, deletedIds, deletedRecords)
            );
            const singleDeleteMsg =
              result && 'message' in result ? result.message : undefined;
            setDeleteNotice({
              type: 'success',
              message: singleDeleteMsg || 'Deleted 1 lead.',
            });
            return result;
          }}
        />
      </div>
    </div>
  );
};
