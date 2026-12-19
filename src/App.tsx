import React, { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef, Suspense } from 'react';
import { onAuthStateChanged, signInWithPopup, User } from 'firebase/auth';
import { auth, googleAuthProvider, firebaseInitError } from './lib/firebase';
import { Sidebar, NavigationItem } from './components/Sidebar';
import { Header } from './components/Header';
import { QuickActionDock } from './components/QuickActionDock';
import { generateAgencyAlerts, getCampaigns } from './services/commandCenterService';
import { ClientPortalUser } from './types/clientPortal';
import {
  createClientPortalSession,
  clearCurrentClientPortalSession,
  getCurrentClientPortalSession,
} from './services/clientPortalService';

import { lazyNamed, lazyDefault } from './utils/lazyRetry';

const Dashboard = lazyNamed(() => import('./components/Dashboard'), 'Dashboard');
const LeadsPage = lazyNamed(() => import('./components/LeadsPage'), 'LeadsPage');
const LeadsTable = lazyNamed(() => import('./components/LeadsTable'), 'LeadsTable');
const LeadDetail = lazyNamed(() => import('./components/LeadDetail'), 'LeadDetail');
const PipelineView = lazyNamed(() => import('./components/PipelineView'), 'PipelineView');
const ImportModal = lazyNamed(() => import('./components/ImportModal'), 'ImportModal');
const AddLeadModal = lazyNamed(() => import('./components/AddLeadModal'), 'AddLeadModal');
const SophiaModal = lazyNamed(() => import('./components/SophiaModal'), 'SophiaModal');
const AgencySettings = lazyNamed(() => import('./components/AgencySettings'), 'AgencySettings');
const IntegrationsView = lazyNamed(() => import('./components/IntegrationsView'), 'IntegrationsView');
const BillingUsageView = lazyNamed(() => import('./components/BillingUsageView'), 'BillingUsageView');
const MigrationAdminView = lazyNamed(() => import('./components/MigrationAdminView'), 'MigrationAdminView');
const OnboardingSignup = lazyNamed(() => import('./components/OnboardingView'), 'OnboardingSignup');
const OnboardingChecklistView = lazyNamed(() => import('./components/OnboardingView'), 'OnboardingChecklistView');
const SampleModeBanner = lazyNamed(() => import('./components/OnboardingView'), 'SampleModeBanner');
const TeamPage = lazyDefault(() => import('./components/TeamPage'));
const LeadListsView = lazyNamed(() => import('./components/LeadListsView'), 'LeadListsView');
const LeadManagementView = lazyNamed(() => import('./components/LeadManagementView'), 'LeadManagementView');
const AnalyticsView = lazyNamed(() => import('./components/AnalyticsView'), 'AnalyticsView');
const EmailOutreachView = lazyNamed(() => import('./components/EmailOutreachView'), 'EmailOutreachView');
const SMSOutreachView = lazyNamed(() => import('./components/SMSOutreachView'), 'SMSOutreachView');
const CallsView = lazyNamed(() => import('./components/CallsView'), 'CallsView');
const DialerModal = lazyNamed(() => import('./components/DialerModal'), 'DialerModal');
const SophiaAICallModal = lazyNamed(() => import('./components/SophiaAICallModal'), 'SophiaAICallModal');
const EmailComposerModal = lazyNamed(() => import('./components/EmailComposerModal'), 'EmailComposerModal');
const SMSComposerModal = lazyNamed(() => import('./components/SMSComposerModal'), 'SMSComposerModal');
const CallDetailModal = lazyNamed(() => import('./components/CallDetailModal'), 'CallDetailModal');
const CommandCenter = lazyNamed(() => import('./components/command-center/CommandCenter'), 'CommandCenter');
const CallIntelligenceDashboard = lazyNamed(
  () => import('./components/CallIntelligenceDashboard'),
  'CallIntelligenceDashboard'
);
const FollowUpQueueView = lazyNamed(() => import('./components/FollowUpQueueView'), 'FollowUpQueueView');
const LeadIntelligenceView = lazyNamed(() => import('./components/LeadIntelligenceView'), 'LeadIntelligenceView');
const AuditsProposalsView = lazyNamed(() => import('./components/AuditsProposalsView'), 'AuditsProposalsView');
const AIWorkforceCenter = lazyNamed(
  () => import('./components/ai-workforce/AIWorkforceCenter'),
  'AIWorkforceCenter'
);
const ClientPortalAgencyHub = lazyNamed(
  () => import('./components/client-portal/ClientPortalAgencyHub'),
  'ClientPortalAgencyHub'
);
const ClientPortalLayout = lazyNamed(
  () => import('./components/client-portal/ClientPortalLayout'),
  'ClientPortalLayout'
);
const ClientLoginView = lazyNamed(
  () => import('./components/client-portal/ClientLoginView'),
  'ClientLoginView'
);
const AcceptInvitePage = lazyDefault(() => import('./components/AcceptInvitePage.js'));
const ImportLeadsView = lazyNamed(() => import('./components/RouteSummaryViews'), 'ImportLeadsView');
const AIAnalysisView = lazyNamed(() => import('./components/RouteSummaryViews'), 'AIAnalysisView');
const LeadScoringView = lazyNamed(() => import('./components/RouteSummaryViews'), 'LeadScoringView');
const OpportunitiesView = lazyNamed(() => import('./components/RouteSummaryViews'), 'OpportunitiesView');

const ViewLoadingFallback = () => (
  <div className="flex flex-1 items-center justify-center p-12 text-slate-400">
    <p className="font-mono text-xs uppercase tracking-[0.12em] text-emerald-400 animate-pulse">
      Loading view…
    </p>
  </div>
);

const FullScreenLoadingFallback = () => (
  <div className="flex h-screen items-center justify-center bg-[#050608] text-slate-100">
    <p className="font-mono text-xs uppercase tracking-[0.12em] text-emerald-400 animate-pulse">
      Loading MCA Lead Suite…
    </p>
  </div>
);

const ModalLoadingFallback = () => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs">
    <div className="rounded-xl border border-emerald-500/30 bg-[#0d121f] px-5 py-3 shadow-2xl">
      <p className="font-mono text-xs uppercase tracking-[0.12em] text-emerald-400 animate-pulse">
        Loading module…
      </p>
    </div>
  </div>
);
import { getEmailDrafts } from './services/emailService';
import {
  getSMSMessages,
  subscribeSharedSmsPoller,
  runSharedSmsPoll,
  backfillLocalSmsToServer,
  normalizePhoneLast10,
  messageMatchesLead,
} from './services/messagingService';
import { getCommunications } from './services/communicationService';
import { getStoredCallRecords } from './services/telephonyService';
import { getFollowUpTasks } from './services/callIntelligenceService';
import { getAIApprovals, recalculateAndUpdateLeadScore } from './services/aiWorkforceService';
import {
  getLeads,
  getLastLeadsFetchError,
  getLastLeadUpdateError,
  clearAllLeads,
  addLead,
  updateLead,
  deleteLead,
  bulkUpdateStage,
  bulkDelete,
  addNoteToLead,
  deleteNoteFromLead,
  getActivities,
  addImportHistory,
  syncWithDatabase,
  mapDbLeadToModel,
  markLeadContacted,
  batchImportLeadsToServer,
} from './services/leadService';
import { analyzeLeadWithAI, batchAnalyzeLeads } from './services/geminiService';
import type { BulkProgress } from './services/bulkQueueService';
import { Lead, ActivityEvent, PipelineStage, CallRecord, LeadSMSUnreadInfo, SMSMessage } from './types';
import { AppRole } from './constants.js';
import { normalizeAppRole } from './utils/roleUtils';
import {
  removeDeletedIdsFromSelection,
  filterAndSortLeads,
  getCanonicalLeadId,
  leadMatchesId,
  resolveNextLeadInOrderedCollection,
  type LeadPageQueryContext,
  type BulkDeleteResult,
  type BulkStageUpdateResult,
} from './utils/leadSelection';
import { loadTableState } from './types/tableFilters';
import {
  getPathForTab,
  normalizePathname,
  parseAppLocation,
} from './utils/routeConfig';

export function App() {
  const initialRoute = useMemo(
    () =>
      parseAppLocation(
        typeof window !== 'undefined' ? window.location.pathname : '/'
      ),
    []
  );
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [currentUserRole, setCurrentUserRole] = useState<string>('');
  const [accessDenied, setAccessDenied] = useState<{
    denied: boolean;
    details?: string;
    onboardingState?: string;
  }>({ denied: false });
  const [sampleMode, setSampleMode] = useState(false);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importInitialMode, setImportInitialMode] = useState<'upload' | 'sheets' | 'paste' | 'preset'>('upload');
  const [addLeadModalOpen, setAddLeadModalOpen] = useState(false);
  const [sophiaModalOpen, setSophiaModalOpen] = useState(false);
  const [composerLead, setComposerLead] = useState<Lead | null>(null);
  const [smsComposerLead, setSmsComposerLead] = useState<Lead | null>(null);
  const [dialerModalOpen, setDialerModalOpen] = useState(false);
  const [dialerLead, setDialerLead] = useState<Lead | null>(null);
  const [dialerPhoneNumber, setDialerPhoneNumber] = useState<string>('');
  const [sophiaAICallLead, setSophiaAICallLead] = useState<Lead | null>(null);
  const [activeBulkProgress, setActiveBulkProgress] = useState<BulkProgress | null>(null);
  const [selectedCallRecord, setSelectedCallRecord] = useState<CallRecord | null>(null);
  const [clientPortalScreen, setClientPortalScreen] = useState<'none' | 'login' | 'portal'>('none');
  const [clientPortalActiveUser, setClientPortalActiveUser] = useState<ClientPortalUser | null>(null);
  const [activities, setActivities] = useState<ActivityEvent[]>([]);
  const [smsCount, setSmsCount] = useState(0);
  const [unreadSmsByLead, setUnreadSmsByLead] = useState<Record<string, LeadSMSUnreadInfo>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedLead, setSelectedLead] = useState<Lead | null>(null);
  const [selectedLeadIds, setSelectedLeadIds] = useState<Set<string>>(new Set());
  const [leadTablePageContext, setLeadTablePageContext] = useState<LeadPageQueryContext | null>(null);
  const [customLeadListIds, setCustomLeadListIds] = useState<string[] | null>(null);
  const previousOrderedLeadIdsRef = useRef<string[]>([]);
  const [currentTab, setCurrentTab] = useState<NavigationItem>(
    initialRoute.kind === 'crm' ? initialRoute.tab : 'dashboard'
  );
  const [unknownRoutePath, setUnknownRoutePath] = useState<string | null>(
    initialRoute.kind === 'not_found' ? initialRoute.pathname : null
  );
  const [isAcceptInviteRoute, setIsAcceptInviteRoute] = useState<boolean>(
    initialRoute.kind === 'accept_invite'
  );
  const pendingRouteLeadIdRef = useRef<string | null>(
    initialRoute.kind === 'crm' && initialRoute.leadId ? initialRoute.leadId : null
  );
  const isPopStateNavRef = useRef(false);
  const isInitialRootPathRef = useRef(
    typeof window !== 'undefined' && normalizePathname(window.location.pathname) === '/'
  );
  const [targetSmsThread, setTargetSmsThread] = useState<{ lead: Lead; nonce: number } | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [filters, setFilters] = useState<{ stages: string[], locations: string[] }>({ stages: [], locations: [] });
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const leadsRef = useRef<Lead[]>(leads);
  leadsRef.current = leads;
  const optimisticContactedRef = useRef<
    Map<
      string,
      {
        stage: PipelineStage;
        firstConnectionAttempt?: string;
        firstConnectionLabel?: string;
        expiresAt: number;
      }
    >
  >(new Map());
  const stageRefreshTimerRef = useRef<number | null>(null);
  const stageRefreshSeqRef = useRef(0);
  const reconciledSmsLeadsRef = useRef<Set<string>>(new Set());
  const isReconcilingRef = useRef(false);
  const initSyncedRef = useRef(false);

  // Global search and filter logic
  const filteredLeads = useMemo(() => {
    let result = leads;
    
    // Search
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      result = result.filter(
        (l) =>
          l.lead_id?.toLowerCase().includes(q) ||
          l.business_name.toLowerCase().includes(q) ||
          l.city?.toLowerCase().includes(q) ||
          l.state?.toLowerCase().includes(q) ||
          l.county?.toLowerCase().includes(q) ||
          l.contact_name?.toLowerCase().includes(q) ||
          l.email?.toLowerCase().includes(q) ||
          l.phone?.toLowerCase().includes(q) ||
          l.gmb_status?.toLowerCase().includes(q) ||
          l.website?.toLowerCase().includes(q) ||
          l.yelp_url?.toLowerCase().includes(q) ||
          l.gaps?.some(g => g.toLowerCase().includes(q)) ||
          l.opportunity_angle?.toLowerCase().includes(q) ||
          l.recommended_service?.toLowerCase().includes(q) ||
          String(l.lead_score).includes(q) ||
          String(l.estimated_retainer).includes(q) ||
          l.pipeline_stage.toLowerCase().includes(q) ||
          l.owner.toLowerCase().includes(q) ||
          new Date(l.created_at).toLocaleDateString().toLowerCase().includes(q)
      );
    }

    // Filters
    if (filters.stages.length > 0) {
      result = result.filter(lead => filters.stages.includes(lead.pipeline_stage || 'Unknown'));
    }
    if (filters.locations.length > 0) {
      result = result.filter(lead => filters.locations.includes(lead.city || 'Unknown'));
    }

    return result;
  }, [leads, searchQuery, filters]);

  // Clear selections and reset to page 1 when global search or header filters change
  const hasMountedGlobalFilterRef = useRef(false);
  useEffect(() => {
    if (!hasMountedGlobalFilterRef.current) {
      hasMountedGlobalFilterRef.current = true;
      return;
    }
    setCurrentPage(1);
    setSelectedLeadIds(new Set());
  }, [searchQuery, filters]);
  // Global search results for header dropdown
  const searchResults = useMemo(() => {
    if (!searchQuery.trim()) return [];
    return filteredLeads.slice(0, 6);
  }, [filteredLeads, searchQuery]);

  const handleOpenLeadDetail = useCallback((lead: Lead, listContext?: Lead[]) => {
    if (Array.isArray(listContext) && listContext.length > 0) {
      setCustomLeadListIds(listContext.map((l) => getCanonicalLeadId(l)).filter(Boolean));
    } else {
      setCustomLeadListIds(null);
    }
    previousOrderedLeadIdsRef.current = [];
    setSelectedLead(lead);
  }, []);

  const handleOpenSmsConversationFromHeader = useCallback(
    (msg: SMSMessage) => {
      const matchedLead =
        (msg.lead_id
          ? leads.find((l) => String(l.lead_id) === String(msg.lead_id))
          : undefined) ||
        (msg.metadata?.leadDbId !== undefined
          ? leads.find(
              (l) => l.id !== undefined && String(l.id) === String(msg.metadata?.leadDbId)
            )
          : undefined) ||
        leads.find((l) => messageMatchesLead(msg, l));

      const isUnlinked = Boolean(
        msg.is_unlinked ||
          !msg.lead_id ||
          String(msg.lead_id).startsWith('unlinked:')
      );
      const fallbackPhone = msg.phone_e164 || msg.phone_number || msg.raw_phone || '';
      const last10 = fallbackPhone.replace(/\D/g, '').slice(-10);

      const targetLead: Lead =
        matchedLead ||
        ({
          id: typeof msg.metadata?.leadDbId === 'number' ? msg.metadata.leadDbId : undefined,
          lead_id:
            msg.lead_id ||
            (msg.metadata?.leadDbId !== undefined
              ? String(msg.metadata.leadDbId)
              : last10.length >= 10
              ? `unlinked:${last10}`
              : msg.sms_id),
          business_name:
            msg.business_name ||
            (isUnlinked ? msg.phone_number || msg.phone_e164 || 'Unknown Number' : msg.phone_number || msg.phone_e164 || 'Contractor'),
          contact_name: msg.contact_name,
          phone: fallbackPhone,
          phone_e164: msg.phone_e164 || undefined,
          city: '',
          niche: 'Contractor',
          pipeline_stage: 'Contacted',
          lead_score: 0,
          gaps: [],
          sms_opt_out: Boolean(msg.opt_out_status),
        } as Lead);

      setSelectedLead(null);
      setTargetSmsThread({ lead: targetLead, nonce: Date.now() });
      setCurrentTab('sms');
    },
    [leads]
  );

  const orderedLeadsForDetail = useMemo(() => {
    if (customLeadListIds && customLeadListIds.length > 0) {
      const resolvedCustom = customLeadListIds
        .map((id) => leads.find((l) => leadMatchesId(l, id)))
        .filter((l): l is Lead => Boolean(l));
      if (searchQuery.trim() || filters.stages.length > 0 || filters.locations.length > 0) {
        return filterAndSortLeads(
          resolvedCustom,
          {
            view: 'All Leads',
            columnFilters: {},
            sortField: leadTablePageContext?.sortField || 'lead_score',
            sortOrder: leadTablePageContext?.sortOrder || 'desc',
            searchQuery,
            stages: filters.stages,
            locations: filters.locations,
          },
          activities
        );
      }
      return resolvedCustom;
    }

    const savedTableState = loadTableState();
    return filterAndSortLeads(
      leads,
      {
        view: leadTablePageContext?.view ?? savedTableState?.currentView ?? 'All Leads',
        columnFilters: leadTablePageContext?.columnFilters ?? savedTableState?.columnFilters ?? {},
        sortField:
          leadTablePageContext?.sortField ?? String(savedTableState?.sortField || 'lead_score'),
        sortOrder: leadTablePageContext?.sortOrder ?? savedTableState?.sortOrder ?? 'desc',
        searchQuery,
        stages: filters.stages,
        locations: filters.locations,
      },
      activities
    );
  }, [customLeadListIds, leads, leadTablePageContext, searchQuery, filters, activities]);

  const nextLeadResolution = useMemo(() => {
    if (!selectedLead) {
      return { nextLead: null, nextLeadIndex: -1, currentIndex: -1, orderedIds: [] as string[] };
    }
    return resolveNextLeadInOrderedCollection({
      currentLead: selectedLead,
      orderedLeads: orderedLeadsForDetail,
      authorizedLeads: leads,
      previousOrderedIds: previousOrderedLeadIdsRef.current,
    });
  }, [selectedLead, orderedLeadsForDetail, leads]);

  useEffect(() => {
    if (selectedLead && nextLeadResolution.currentIndex !== -1 && nextLeadResolution.orderedIds.length > 0) {
      previousOrderedLeadIdsRef.current = nextLeadResolution.orderedIds;
    } else if (!selectedLead) {
      previousOrderedLeadIdsRef.current = [];
    }
  }, [selectedLead, nextLeadResolution]);

  const handleSelectNextLead = useCallback(
    (targetLead: Lead) => {
      const targetId = getCanonicalLeadId(targetLead);
      if (!targetId) return;
      const liveAuthorizedLead = leads.find((l) => leadMatchesId(l, targetId));
      if (!liveAuthorizedLead) return;
      setSelectedLead(liveAuthorizedLead);
    },
    [leads]
  );

  const lastTableCtxSigRef = useRef<string>('');
  const handleTablePageStateChange = useCallback(
    (state: { sortedLeads: Lead[]; pageLeads: Lead[]; pageContext: LeadPageQueryContext }) => {
      const sig = JSON.stringify(state.pageContext);
      if (sig === lastTableCtxSigRef.current) return;
      lastTableCtxSigRef.current = sig;
      setLeadTablePageContext(state.pageContext);
    },
    []
  );

  // Open agency action alerts (drives the footer dock badge)
  const agencyAlertsCount = useMemo(() => {
    try {
      return generateAgencyAlerts(leads || [], getFollowUpTasks(), getCampaigns()).length;
    } catch {
      return 0;
    }
  }, [leads]);

  const sidebarCounts = useMemo(() => {
    let hot = 0;
    for (const l of leads) {
      if (l.is_hot_target) hot++;
    }
    return {
      hotCount: hot,
      draftsCount: getEmailDrafts().length,
      callsCount: getStoredCallRecords().length,
      followUpsCount: getFollowUpTasks().filter((f) => f.status === 'Pending').length,
      approvalsCount: getAIApprovals().filter((a) => a.status === 'Pending').length,
    };
  }, [leads, activities, currentTab]);

  useEffect(() => {
    if (!auth) {
      setCurrentUserRole('');
      setAccessDenied({ denied: false });
      setAuthLoading(false);
      return;
    }
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      if (user) {
        // Fetch role from your Neon DB
        try {
          const token = await user.getIdToken();
          const res = await fetch('/api/users/me', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.status === 403) {
            const data = await res.json().catch(() => ({}));
            if (data.code === 'NO_INVITE' || data.error === 'Access denied') {
              // MCA-029: distinguish invited (claim the invite) from
              // no-workspace (self-serve signup) from unverified email,
              // instead of one dead-end Access Denied for everyone.
              let onboardingState: string | undefined;
              let details =
                data.details || 'Your account has not been set up for this application. Contact your administrator at contact@marketingcharmagency.com for an invitation.';
              try {
                const statusRes = await fetch('/api/onboarding/status', {
                  headers: { Authorization: `Bearer ${token}` },
                });
                const statusBody = await statusRes.json().catch(() => ({}));
                if (statusRes.ok && statusBody.status?.state) {
                  onboardingState = statusBody.status.state;
                  if (statusBody.status.guidance) details = statusBody.status.guidance;
                }
              } catch {
                // Status lookup is best-effort; fall back to Access Denied.
              }
              setAccessDenied({ denied: true, details, onboardingState });
              setCurrentUserRole('');
              setAuthLoading(false);
              return;
            }
          }
          if (res.ok) {
            const data = await res.json();
            setAccessDenied({ denied: false });
            setCurrentUserRole(normalizeAppRole(data.role) || '');
            // Sample-mode banner state (flag only; failure = no banner).
            // Fire-and-forget so checklist auto-detection never delays login.
            fetch('/api/onboarding/checklist', {
              headers: { Authorization: `Bearer ${token}` },
            })
              .then((r) => r.json().catch(() => ({})))
              .then((body) => setSampleMode(Boolean(body.checklist?.sampleMode)))
              .catch(() => setSampleMode(false));
          }
        } catch (e) {
          console.warn('Could not fetch user role', e);
        }
      } else {
        setCurrentUserRole('');
        setAccessDenied({ denied: false });
      }
      setAuthLoading(false);
    });
    return () => unsubscribe();
  }, []);

  const handleWorkspaceProvisioned = useCallback(async () => {
    // Re-resolve the freshly provisioned admin, then land on Getting Started.
    try {
      const user = auth?.currentUser;
      if (user) {
        const token = await user.getIdToken();
        const res = await fetch('/api/users/me', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const data = await res.json();
          setCurrentUserRole(normalizeAppRole(data.role) || '');
        }
        const checklistRes = await fetch('/api/onboarding/checklist', {
          headers: { Authorization: `Bearer ${token}` },
        });
        const checklistBody = await checklistRes.json().catch(() => ({}));
        setSampleMode(Boolean(checklistBody.checklist?.sampleMode));
      }
    } catch (e) {
      console.warn('Could not refresh role after workspace creation', e);
    }
    setAccessDenied({ denied: false });
    setCurrentTab('onboarding');
  }, []);

  const mergeOptimisticContacted = useCallback((freshLeads: Lead[]): Lead[] => {
    const now = Date.now();
    for (const [key, entry] of optimisticContactedRef.current.entries()) {
      if (entry.expiresAt <= now) {
        optimisticContactedRef.current.delete(key);
      }
    }
    if (optimisticContactedRef.current.size === 0) return freshLeads;

    return freshLeads.map((l) => {
      const opt =
        optimisticContactedRef.current.get(l.lead_id) ||
        (l.id !== undefined ? optimisticContactedRef.current.get(String(l.id)) : undefined);
      if (!opt) return l;

      const stageNorm = String(l.pipeline_stage || '')
        .trim()
        .toLowerCase()
        .replace(/[-_\s]+/g, ' ');
      const stillNew = !stageNorm || stageNorm === 'new lead' || stageNorm === 'new' || stageNorm === 'new leads';
      const isEarlyStage = stillNew || stageNorm === 'contacted';

      if (opt.stage === 'Fail SMS') {
        if (stageNorm === 'fail sms' || !isEarlyStage) {
          optimisticContactedRef.current.delete(l.lead_id);
          if (l.id !== undefined) optimisticContactedRef.current.delete(String(l.id));
          return l;
        }
        return {
          ...l,
          pipeline_stage: 'Fail SMS',
        };
      }

      if (!stillNew && (l.first_connection_attempt || !opt.firstConnectionAttempt)) {
        optimisticContactedRef.current.delete(l.lead_id);
        if (l.id !== undefined) optimisticContactedRef.current.delete(String(l.id));
        return l;
      }

      return {
        ...l,
        pipeline_stage: stillNew ? opt.stage : l.pipeline_stage,
        first_connection_attempt: l.first_connection_attempt || opt.firstConnectionAttempt,
        first_connection_label: l.first_connection_label || opt.firstConnectionLabel,
      };
    });
  }, []);

  const scheduleStageRefresh = useCallback(() => {
    if (stageRefreshTimerRef.current !== null) {
      window.clearTimeout(stageRefreshTimerRef.current);
    }
    stageRefreshTimerRef.current = window.setTimeout(async () => {
      stageRefreshTimerRef.current = null;
      const seq = ++stageRefreshSeqRef.current;
      const fresh = await getLeads();
      if (seq !== stageRefreshSeqRef.current || getLastLeadsFetchError() || fresh.length === 0) return;
      const merged = mergeOptimisticContacted(fresh);
      setLeads(merged);
      setSelectedLead((prev) =>
        prev
          ? merged.find(
              (l) =>
                l.lead_id === prev.lead_id ||
                (prev.id !== undefined && l.id !== undefined && String(l.id) === String(prev.id))
            ) || prev
          : prev
      );
    }, 1500);
  }, [mergeOptimisticContacted]);

  // Outreach (SMS / email / call) can auto-advance a lead New Lead -> Contacted in the DB;
  // update React state optimistically right away and debounce DB re-sync so rapid bulk SMS never clobbers state.
  useEffect(() => {
    const onStageChanged = (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      const leadId = detail?.leadId ? String(detail.leadId) : undefined;
      setActivities(getActivities());

      if (leadId) {
        const isSms = String(detail?.channel || '').toUpperCase().includes('SMS');
        const isSmsFail =
          detail?.status === 'Fail SMS' || String(detail?.channel || '').toUpperCase() === 'SMS_FAIL';
        const matchesTarget = (l: Lead) =>
          l.lead_id === leadId || (l.id !== undefined && String(l.id) === leadId);
        const isNewStage = (s?: string) => {
          const n = String(s || '').trim().toLowerCase().replace(/[-_\s]+/g, ' ');
          return !n || n === 'new lead' || n === 'new' || n === 'new leads';
        };
        const isEarlyOutreachStage = (s?: string) => {
          const n = String(s || '').trim().toLowerCase().replace(/[-_\s]+/g, ' ');
          return isNewStage(s) || n === 'contacted';
        };

        const detailStage = detail?.status as PipelineStage | undefined;
        const resolvedTargetStage: PipelineStage = isSmsFail
          ? 'Fail SMS'
          : detailStage && !isNewStage(detailStage)
          ? detailStage
          : 'Contacted';
        const attemptIso = isSmsFail ? undefined : detail?.firstConnectionAttempt || new Date().toISOString();
        const label = isSmsFail ? undefined : detail?.firstConnectionLabel || (isSms ? 'SMS-1' : undefined);

        optimisticContactedRef.current.set(leadId, {
          stage: resolvedTargetStage,
          firstConnectionAttempt: attemptIso,
          firstConnectionLabel: label,
          expiresAt: Date.now() + 30000,
        });

        const applyOptimistic = (l: Lead): Lead => {
          if (!matchesTarget(l)) return l;
          if (isSmsFail) {
            if (!isEarlyOutreachStage(l.pipeline_stage)) return l;
            return {
              ...l,
              pipeline_stage: 'Fail SMS',
            };
          }
          const nextStage = isNewStage(l.pipeline_stage) ? resolvedTargetStage : l.pipeline_stage;
          return {
            ...l,
            pipeline_stage: nextStage,
            first_connection_attempt: l.first_connection_attempt || attemptIso,
            first_connection_label:
              l.first_connection_label ||
              detail?.firstConnectionLabel ||
              (isSms && !l.first_connection_attempt ? 'SMS-1' : l.first_connection_label),
          };
        };
        setLeads((prev) => prev.map(applyOptimistic));
        setSelectedLead((prev) => (prev ? applyOptimistic(prev) : prev));
      }

      scheduleStageRefresh();
    };
    window.addEventListener('lead-stage-changed', onStageChanged);
    return () => {
      window.removeEventListener('lead-stage-changed', onStageChanged);
      if (stageRefreshTimerRef.current !== null) {
        window.clearTimeout(stageRefreshTimerRef.current);
      }
    };
  }, [scheduleStageRefresh]);

  // Reconcile any lead on the live page that has SMS-1 / sent SMS / non-failed outbound SMS yet is still New Lead
  useEffect(() => {
    if (!firebaseUser || accessDenied.denied || leads.length === 0 || !initSyncedRef.current) return;
    if (isReconcilingRef.current) return;

    async function runClientSmsReconciliation() {
      isReconcilingRef.current = true;
      try {
        const smsSentLeadIds = new Set<string>();
        const smsSentPhoneLast10 = new Set<string>();

        for (const act of activities) {
          if (
            act.type === 'sms_sent' &&
            String((act.metadata as any)?.status || '').toUpperCase() !== 'FAILED'
          ) {
            if (act.lead_id) smsSentLeadIds.add(String(act.lead_id));
            const pubId = (act.metadata as any)?.publicLeadId;
            if (pubId) smsSentLeadIds.add(String(pubId));
            const ph = normalizePhoneLast10((act.metadata as any)?.phone_e164 || (act.metadata as any)?.phone_number);
            if (ph.length >= 10) smsSentPhoneLast10.add(ph);
          }
        }

        try {
          const cachedSms = await getSMSMessages(undefined, false);
          for (const m of cachedSms) {
            if (m.direction !== 'OUTBOUND') continue;
            const st = String(m.status || '').toUpperCase();
            if (st === 'FAILED') continue;
            if (m.lead_id) smsSentLeadIds.add(String(m.lead_id));
            const dbLeadId = (m.metadata as any)?.leadDbId;
            if (dbLeadId !== undefined) smsSentLeadIds.add(String(dbLeadId));
            const ph = normalizePhoneLast10(m.phone_e164 || m.phone_number || m.raw_phone);
            if (ph.length >= 10) smsSentPhoneLast10.add(ph);
          }
        } catch {
          // ignore cache read failure
        }

        try {
          const comms = getCommunications();
          for (const c of comms) {
            if (c.channel !== 'SMS' || c.direction !== 'OUTBOUND') continue;
            const st = String(c.status || '').toUpperCase();
            if (st === 'FAILED' || st === 'CANCELLED') continue;
            if (c.lead_id) smsSentLeadIds.add(String(c.lead_id));
            const ph = normalizePhoneLast10(c.metadata?.phone_e164 || c.metadata?.phone_number);
            if (ph.length >= 10) smsSentPhoneLast10.add(ph);
          }
        } catch {
          // ignore comm read failure
        }

        const toReconcile = leads.filter((l) => {
          const stageNorm = String(l.pipeline_stage || '')
            .trim()
            .toLowerCase()
            .replace(/[-_\s]+/g, ' ');
          const isNew = !stageNorm || stageNorm === 'new lead' || stageNorm === 'new' || stageNorm === 'new leads';
          if (!isNew) return false;
          const key = String(l.lead_id || l.id || '');
          if (!key || reconciledSmsLeadsRef.current.has(key)) return false;
          const leadPhoneLast10 = normalizePhoneLast10(l.phone_e164 || l.phone);
          const hasSmsConnection =
            l.first_connection_label === 'SMS-1' ||
            smsSentLeadIds.has(l.lead_id) ||
            (l.id !== undefined && smsSentLeadIds.has(String(l.id))) ||
            (leadPhoneLast10.length >= 10 && smsSentPhoneLast10.has(leadPhoneLast10));
          return hasSmsConnection;
        });

        if (toReconcile.length === 0) return;

        let anySucceeded = false;
        for (const l of toReconcile) {
          const key = String(l.lead_id || l.id || '');
          const ok = await markLeadContacted(l.lead_id, 'SMS', l.pipeline_stage);
          if (ok && key) {
            reconciledSmsLeadsRef.current.add(key);
            anySucceeded = true;
          }
        }

        if (anySucceeded) {
          const fresh = await getLeads();
          if (fresh.length > 0) {
            const merged = mergeOptimisticContacted(fresh);
            setLeads(merged);
            setSelectedLead((prev) =>
              prev
                ? merged.find(
                    (l) =>
                      l.lead_id === prev.lead_id ||
                      (prev.id !== undefined && l.id !== undefined && String(l.id) === String(prev.id))
                  ) || prev
                : prev
            );
          }
        }
      } finally {
        isReconcilingRef.current = false;
      }
    }

    runClientSmsReconciliation();
  }, [firebaseUser, accessDenied.denied, leads, activities, mergeOptimisticContacted]);

  // Data Loading Effect
  useEffect(() => {
    if (!firebaseUser || accessDenied.denied) return;
    let active = true;
    async function initData() {
      const loadedLeads = await getLeads();
      if (!active) return;
      const fetchErr = getLastLeadsFetchError();
      if (fetchErr) {
        setSyncNotice(fetchErr);
      } else {
        setSyncNotice(null);
        setLeads(mergeOptimisticContacted(loadedLeads));
      }
      const loadedActivities = getActivities();
      setActivities(loadedActivities);

      // Upload any historical browser-only SMS to Neon (0 requests when local store is empty);
      // stage reconciliation runs daily via server cron (/api/cron/reconcile-sms)
      await backfillLocalSmsToServer(loadedLeads).catch(() => null);

      const messages = await getSMSMessages(undefined, false);
      if (!active) return;
      setSmsCount(messages.length);
      initSyncedRef.current = true;

      const activePortalSession = getCurrentClientPortalSession();
      if (activePortalSession && activePortalSession.user) {
        setClientPortalActiveUser(activePortalSession.user);
      }
    }
    initData();
    return () => {
      active = false;
    };
  }, [firebaseUser, accessDenied.denied, mergeOptimisticContacted]);

  const lastUnreadSigRef = useRef<string | null>(null);

  const handleUnreadSnapshot = useCallback(
    async (safeMap: Record<string, LeadSMSUnreadInfo>) => {
      setUnreadSmsByLead(safeMap);

      const nextSig = Object.keys(safeMap)
        .sort()
        .map((k) => `${k}:${safeMap[k]?.unreadCount ?? 0}:${safeMap[k]?.latestMessageId ?? ''}`)
        .join('|');
      const prevSig = lastUnreadSigRef.current;
      lastUnreadSigRef.current = nextSig;

      // Whenever unread SMS state changes (e.g., new live inbound reply arrived), refresh messages count
      // and refresh leads only if an unread lead is new or still shows New Lead locally
      if (prevSig !== null && prevSig !== nextSig) {
        const syncedMsgs = await getSMSMessages(undefined, false);
        setSmsCount(syncedMsgs.length);

        const currentLeads = leadsRef.current;
        const needsLeadRefresh = Object.keys(safeMap).some((unreadLeadId) => {
          const found = currentLeads.find(
            (l) =>
              String(l.lead_id) === unreadLeadId ||
              (l.id !== undefined && String(l.id) === String(safeMap[unreadLeadId]?.leadDbId))
          );
          if (!found) return true;
          const stageNorm = String(found.pipeline_stage || '')
            .trim()
            .toLowerCase()
            .replace(/[-_\s]+/g, ' ');
          return !stageNorm || stageNorm === 'new lead' || stageNorm === 'new' || stageNorm === 'new leads';
        });

        if (needsLeadRefresh) {
          const freshLeads = await getLeads();
          if (!getLastLeadsFetchError() && freshLeads.length > 0) {
            const merged = mergeOptimisticContacted(freshLeads);
            setLeads(merged);
            setSelectedLead((prev) =>
              prev
                ? merged.find(
                    (l) =>
                      l.lead_id === prev.lead_id ||
                      (prev.id !== undefined && l.id !== undefined && String(l.id) === String(prev.id))
                  ) || prev
                : prev
            );
          }
        }
      }
    },
    [mergeOptimisticContacted]
  );

  const refreshUnreadSms = useCallback(() => {
    void runSharedSmsPoll({ force: true });
  }, []);

  useEffect(() => {
    if (!firebaseUser || accessDenied.denied) {
      lastUnreadSigRef.current = null;
      setUnreadSmsByLead({});
      return;
    }

    const unsubscribe = subscribeSharedSmsPoller(
      (snapshot) => {
        void handleUnreadSnapshot(snapshot.unreadByLead || {});
      },
      { immediate: true }
    );

    const onUnreadChanged = (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      if (detail?.markAll === true) {
        setUnreadSmsByLead({});
        void runSharedSmsPoll({ force: true });
        return;
      }
      const targetLeadId = detail?.leadId ? String(detail.leadId) : undefined;
      const nextCount = typeof detail?.unreadCount === 'number' ? detail.unreadCount : undefined;
      if (targetLeadId && nextCount !== undefined) {
        setUnreadSmsByLead((prev) => {
          const updated = { ...prev };
          if (nextCount <= 0) {
            delete updated[targetLeadId];
          } else if (updated[targetLeadId]) {
            updated[targetLeadId] = { ...updated[targetLeadId], unreadCount: nextCount };
          }
          return updated;
        });
      }
      void runSharedSmsPoll({ force: true });
    };

    const onMcaNewSmsNoop = () => {
      // Kept as a compatibility no-op event hook after SSE removal
    };

    window.addEventListener('sms-unread-changed', onUnreadChanged);
    window.addEventListener('mca-new-sms', onMcaNewSmsNoop);
    return () => {
      unsubscribe();
      window.removeEventListener('sms-unread-changed', onUnreadChanged);
      window.removeEventListener('mca-new-sms', onMcaNewSmsNoop);
    };
  }, [firebaseUser, accessDenied.denied, handleUnreadSnapshot]);

  useLayoutEffect(() => {
    const container = document.querySelector('.hud-main-content');
    if (container) {
      container.scrollTop = 0;
    }
  }, [currentTab, selectedLead]);



  // Resolve deep-linked /leads/:leadId once leads are loaded
  useEffect(() => {
    const requestedId = pendingRouteLeadIdRef.current;
    if (!requestedId || leads.length === 0) return;
    const matched = leads.find(
      (l) =>
        String(l.lead_id) === requestedId ||
        (l.id !== undefined && String(l.id) === requestedId)
    );
    if (matched) {
      setSelectedLead(matched);
      pendingRouteLeadIdRef.current = null;
    }
  }, [leads]);

  // Listen to browser Back/Forward navigation
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      const parsed = parseAppLocation(window.location.pathname);
      isPopStateNavRef.current = true;

      if (parsed.kind === 'accept_invite') {
        setIsAcceptInviteRoute(true);
        setUnknownRoutePath(null);
        return;
      }

      setIsAcceptInviteRoute(false);

      if (parsed.kind === 'not_found') {
        setUnknownRoutePath(parsed.pathname);
        setSelectedLead(null);
        return;
      }

      setUnknownRoutePath(null);
      setCurrentTab(parsed.tab);

      if (parsed.leadId) {
        const matched = leadsRef.current.find(
          (l) =>
            String(l.lead_id) === parsed.leadId ||
            (l.id !== undefined && String(l.id) === parsed.leadId)
        );
        if (matched) {
          setSelectedLead(matched);
          pendingRouteLeadIdRef.current = null;
        } else {
          pendingRouteLeadIdRef.current = parsed.leadId;
          setSelectedLead(null);
        }
      } else {
        pendingRouteLeadIdRef.current = null;
        setSelectedLead(null);
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Synchronize URL pathname when tab or selected lead changes inside the CRM
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (isAcceptInviteRoute) return;
    if (clientPortalScreen !== 'none') return;

    if (isPopStateNavRef.current) {
      isPopStateNavRef.current = false;
      return;
    }

    if (unknownRoutePath) {
      return;
    }

    const currentNormalized = normalizePathname(window.location.pathname);
    if (
      isInitialRootPathRef.current &&
      currentNormalized === '/' &&
      currentTab === 'dashboard' &&
      !selectedLead
    ) {
      isInitialRootPathRef.current = false;
      return;
    }
    isInitialRootPathRef.current = false;

    const desiredPath = getPathForTab(currentTab, selectedLead?.lead_id || null);
    if (currentNormalized !== desiredPath) {
      window.history.pushState({ tab: currentTab, leadId: selectedLead?.lead_id || null }, '', desiredPath);
    }
  }, [currentTab, selectedLead, unknownRoutePath, isAcceptInviteRoute, clientPortalScreen]);

  // Early returns (all Hooks must remain above this line)
  if (isAcceptInviteRoute || normalizePathname(window.location.pathname).toLowerCase() === '/accept-invite') {
    return (
      <Suspense fallback={<FullScreenLoadingFallback />}>
        <AcceptInvitePage />
      </Suspense>
    );
  }

  if (authLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#050608] text-slate-100">
        <p className="font-mono text-xs uppercase tracking-[0.12em] text-emerald-400 animate-pulse">Loading MCA Lead Suite…</p>
      </div>
    );
  }

  if (
    accessDenied.denied &&
    (accessDenied.onboardingState === 'no_workspace' ||
      accessDenied.onboardingState === 'email_unverified')
  ) {
    return (
      <Suspense fallback={<FullScreenLoadingFallback />}>
        <OnboardingSignup
          email={firebaseUser?.email || null}
          emailVerified={accessDenied.onboardingState !== 'email_unverified'}
          onProvisioned={handleWorkspaceProvisioned}
          onSignOut={async () => {
            await auth.signOut();
            setAccessDenied({ denied: false });
          }}
        />
      </Suspense>
    );
  }

  if (accessDenied.denied) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#050608] text-slate-100 p-4">
        <div className="w-full max-w-md bg-[#0d0f17] border border-white/10 border-t-2 border-t-rose-500 p-8 text-center space-y-6 shadow-2xl">
          <div className="mx-auto w-12 h-12 border border-rose-500/40 flex items-center justify-center font-mono font-bold text-rose-400 bg-rose-500/10">
            !
          </div>
          <div className="space-y-3">
            <h1 className="text-2xl font-bold tracking-tight text-white">Access Denied</h1>
            <p className="font-mono text-xs text-slate-300 leading-relaxed">
              {accessDenied.details ||
                'Your account has not been set up for this application. Contact your administrator for an invitation.'}
            </p>
          </div>
          <button
            onClick={async () => {
              await auth.signOut();
              setAccessDenied({ denied: false });
            }}
            className="w-full px-6 py-3 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-mono text-xs font-bold uppercase tracking-[0.08em] transition-colors cursor-pointer"
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  if (!auth) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#050608] text-slate-100 p-4">
        <div className="w-full max-w-md bg-[#0d0f17] border border-white/10 border-t-2 border-t-amber-400 p-8 text-center space-y-4">
          <h1 className="text-xl font-bold tracking-tight text-white">Authentication Unavailable</h1>
          <p className="font-mono text-xs text-slate-300 leading-relaxed">
            {firebaseInitError || 'Firebase authentication could not be initialized in this environment.'}
          </p>
        </div>
      </div>
    );
  }

  if (!firebaseUser) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#050608] text-slate-100">
        <div className="w-full max-w-sm bg-[#0d0f17] border border-white/10 border-t-2 border-t-emerald-400 p-8 text-center space-y-5">
          <div className="mx-auto w-12 h-12 border border-emerald-400/40 flex items-center justify-center font-mono font-bold text-emerald-400">
            MCA
          </div>
          <div>
            <h1 className="text-2xl font-bold tracking-tight">MCA Lead Agency Suite</h1>
            <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-slate-400 mt-1">Sign in to continue</p>
          </div>
          <button
            onClick={() => signInWithPopup(auth, googleAuthProvider)}
            className="w-full px-6 py-3 bg-emerald-400 text-slate-950 font-mono text-xs font-bold uppercase tracking-[0.08em] hover:shadow-[0_0_14px_rgba(0,255,157,0.55)] transition-shadow"
          >
            Sign in with Google
          </button>
        </div>
      </div>
    );
  }

  // Lead CRUD handlers
  const handleAddLead = async (
    newLead: Lead,
    options?: { allowPossibleDuplicate?: boolean }
  ) => {
    const saved = await addLead(newLead, options);
    setLeads(await getLeads());
    setActivities(getActivities());
    setSelectedLead(saved);
    return saved;
  };

  const handleOpenExistingLead = async (leadRef: { id?: number | string; lead_id?: string }) => {
    const match = leads.find(
      (l) =>
        (leadRef.lead_id && l.lead_id === leadRef.lead_id) ||
        (leadRef.id !== undefined && String(l.id) === String(leadRef.id))
    );
    if (match) {
      setCurrentTab('leads');
      setSelectedLead(match);
      return;
    }
    const fresh = await getLeads();
    setLeads(fresh);
    const found = fresh.find(
      (l) =>
        (leadRef.lead_id && l.lead_id === leadRef.lead_id) ||
        (leadRef.id !== undefined && String(l.id) === String(leadRef.id))
    );
    setCurrentTab('leads');
    if (found) setSelectedLead(found);
  };

  const handleUpdateLead = async (leadId: string, updates: Partial<Lead>) => {
    const currentLead =
      leads.find((l) => l.lead_id === leadId || String(l.id) === String(leadId)) ||
      (selectedLead && (selectedLead.lead_id === leadId || String(selectedLead.id) === String(leadId))
        ? selectedLead
        : undefined);

    let effectiveUpdates: Partial<Lead> = { ...updates };
    if (currentLead) {
      const recalc = await recalculateAndUpdateLeadScore(currentLead, updates, {
        persist: false,
        triggerSource: 'handleUpdateLead',
      });
      if (recalc) {
        effectiveUpdates = recalc.updates_with_score;
      }
    }

    // 1. Optimistic Update: Update React state immediately with recalculated scores
    setLeads((prevLeads) =>
      prevLeads.map((l) =>
        l.lead_id === leadId || String(l.id) === String(leadId)
          ? { ...l, ...effectiveUpdates }
          : l
      )
    );

    // Also update selectedLead if it matches
    if (selectedLead && (selectedLead.lead_id === leadId || String(selectedLead.id) === String(leadId))) {
      setSelectedLead((prev) => (prev ? { ...prev, ...effectiveUpdates } : null));
    }

    try {
      // 2. Perform backend mutation with current state validation
      const updated = await updateLead(leadId, effectiveUpdates, currentLead);

      if (updated) {
        let finalUpdated: Lead = {
          ...updated,
          ...(effectiveUpdates.intelligence ? { intelligence: effectiveUpdates.intelligence } : {}),
          ...(effectiveUpdates.overall_priority_score !== undefined
            ? { overall_priority_score: effectiveUpdates.overall_priority_score }
            : {}),
          ...(effectiveUpdates.priority_tier !== undefined ? { priority_tier: effectiveUpdates.priority_tier } : {}),
          ...(effectiveUpdates.opportunity_score !== undefined
            ? { opportunity_score: effectiveUpdates.opportunity_score }
            : {}),
          ...(effectiveUpdates.service_match_score !== undefined
            ? { service_match_score: effectiveUpdates.service_match_score }
            : {}),
          ...(effectiveUpdates.revenue_potential_score !== undefined
            ? { revenue_potential_score: effectiveUpdates.revenue_potential_score }
            : {}),
          ...(effectiveUpdates.contactability_score !== undefined
            ? { contactability_score: effectiveUpdates.contactability_score }
            : {}),
          ...(effectiveUpdates.buying_intent_score !== undefined
            ? { buying_intent_score: effectiveUpdates.buying_intent_score }
            : {}),
          ...(effectiveUpdates.data_confidence_score !== undefined
            ? { data_confidence_score: effectiveUpdates.data_confidence_score }
            : {}),
        };

        if (!currentLead) {
          const fallbackRecalc = await recalculateAndUpdateLeadScore(finalUpdated, updates, {
            persist: true,
            triggerSource: 'handleUpdateLead',
          });
          if (fallbackRecalc) {
            finalUpdated = fallbackRecalc.updated_lead;
          }
        }

        // 3. On success, ensure state matches backend
        setLeads((prevLeads) =>
          prevLeads.map((l) =>
            l.lead_id === leadId || String(l.id) === String(leadId) ? finalUpdated : l
          )
        );
        if (selectedLead && (selectedLead.lead_id === leadId || String(selectedLead.id) === String(leadId))) {
          setSelectedLead(finalUpdated);
        }
        setActivities(getActivities()); // Optional: Refresh activities if needed
      } else {
        // 4. On failure, surface why and revert safely without wiping leads on a failed fetch
        const errMsg = getLastLeadUpdateError() || 'Failed to save lead update. Please try again.';
        console.warn(`Lead update for ${leadId} failed (returned null): ${errMsg}`);
        setSyncNotice(errMsg);
        const freshLeads = await getLeads();
        if (!getLastLeadsFetchError() && freshLeads.length > 0) {
          setLeads(freshLeads);
          if (selectedLead && (selectedLead.lead_id === leadId || String(selectedLead.id) === String(leadId))) {
            setSelectedLead(
              freshLeads.find((l) => l.lead_id === leadId || String(l.id) === String(leadId)) || null
            );
          }
        }
      }
    } catch (error: any) {
      // 4. On failure, surface error and revert safely
      console.error(`Update failed for ${leadId}, reverting...`, error);
      setSyncNotice(error?.message || getLastLeadUpdateError() || 'Failed to save lead update.');
      const freshLeads = await getLeads();
      if (!getLastLeadsFetchError() && freshLeads.length > 0) {
        setLeads(freshLeads);
        if (selectedLead && (selectedLead.lead_id === leadId || String(selectedLead.id) === String(leadId))) {
          setSelectedLead(
            freshLeads.find((l) => l.lead_id === leadId || String(l.id) === String(leadId)) || null
          );
        }
      }
    }
  };

  const handleDeleteLead = async (leadId: string) => {
    await deleteLead(leadId);
    setLeads(await getLeads());
    setActivities(getActivities());
    if (selectedLead && selectedLead.lead_id === leadId) {
      setSelectedLead(null);
    }
  };

  const handleBulkUpdateStage = async (
    leadIds: string[],
    stage: PipelineStage | string
  ): Promise<BulkStageUpdateResult> => {
    const normalizedStage = (
      String(stage || '').trim().toLowerCase() === 'archive' ? 'Archived' : String(stage || '').trim()
    ) as PipelineStage;
    const normalizedIds = Array.from(
      new Set((Array.isArray(leadIds) ? leadIds : []).map((id) => String(id).trim()).filter(Boolean))
    );

    if (normalizedIds.length === 0) {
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

    const idSet = new Set(normalizedIds);
    const isMatch = (l: Lead) =>
      Boolean(
        (l.lead_id && idSet.has(String(l.lead_id))) ||
          ((l as any).leadId && idSet.has(String((l as any).leadId))) ||
          (l.id !== undefined && l.id !== null && idSet.has(String(l.id)))
      );

    const previousByKey = new Map<string, { pipeline_stage: PipelineStage; updated_at: string }>();
    for (const l of leads) {
      if (isMatch(l)) {
        const canonical = getCanonicalLeadId(l);
        if (canonical) {
          previousByKey.set(canonical, {
            pipeline_stage: l.pipeline_stage,
            updated_at: l.updated_at,
          });
        }
      }
    }

    const nowIso = new Date().toISOString();
    // Instant optimistic update so UI reflects stage change immediately
    setLeads((prev) =>
      prev.map((l) =>
        isMatch(l) ? { ...l, pipeline_stage: normalizedStage, updated_at: nowIso } : l
      )
    );
    setSelectedLead((prev) =>
      prev && isMatch(prev) ? { ...prev, pipeline_stage: normalizedStage, updated_at: nowIso } : prev
    );

    const result = await bulkUpdateStage(normalizedIds, normalizedStage);

    if (!result.success) {
      setLeads((prev) =>
        prev.map((l) => {
          const prevSnap = previousByKey.get(getCanonicalLeadId(l));
          return prevSnap ? { ...l, ...prevSnap } : l;
        })
      );
      setSelectedLead((prev) => {
        if (!prev) return prev;
        const prevSnap = previousByKey.get(getCanonicalLeadId(prev));
        return prevSnap ? { ...prev, ...prevSnap } : prev;
      });
    } else if (result.partialSuccess && Array.isArray(result.failedIds) && result.failedIds.length > 0) {
      const failedSet = new Set(result.failedIds.map((id) => String(id).trim()));
      const isFailed = (l: Lead) =>
        Boolean(
          (l.lead_id && failedSet.has(String(l.lead_id))) ||
            ((l as any).leadId && failedSet.has(String((l as any).leadId))) ||
            (l.id !== undefined && l.id !== null && failedSet.has(String(l.id)))
        );
      setLeads((prev) =>
        prev.map((l) => {
          if (!isFailed(l)) return l;
          const prevSnap = previousByKey.get(getCanonicalLeadId(l));
          return prevSnap ? { ...l, ...prevSnap } : l;
        })
      );
      setSelectedLead((prev) => {
        if (!prev || !isFailed(prev)) return prev;
        const prevSnap = previousByKey.get(getCanonicalLeadId(prev));
        return prevSnap ? { ...prev, ...prevSnap } : prev;
      });
    }

    setActivities(getActivities());
    return result;
  };

  const handleBulkDelete = async (
    leadIds: string[],
    pageContext?: LeadPageQueryContext
  ): Promise<BulkDeleteResult> => {
    console.log('[handleBulkDelete] Deleting multi-page selected leads:', leadIds);
    const result = await bulkDelete(leadIds, pageContext);
    const deletedIds = Array.isArray(result.deletedIds) ? result.deletedIds : [];
    const deletedSet = new Set(deletedIds);

    if (deletedSet.size > 0) {
      const deletedRecords = leads.filter(
        (l) =>
          (l.lead_id && deletedSet.has(l.lead_id)) ||
          (l.id !== undefined && l.id !== null && deletedSet.has(String(l.id)))
      );
      setLeads((prev) =>
        prev.filter(
          (l) =>
            !(l.lead_id && deletedSet.has(l.lead_id)) &&
            !(l.id !== undefined && l.id !== null && deletedSet.has(String(l.id)))
        )
      );
      setSelectedLeadIds((prev) =>
        removeDeletedIdsFromSelection(prev, deletedIds, deletedRecords)
      );
      if (
        selectedLead &&
        ((selectedLead.lead_id && deletedSet.has(selectedLead.lead_id)) ||
          (selectedLead.id !== undefined &&
            selectedLead.id !== null &&
            deletedSet.has(String(selectedLead.id))))
      ) {
        setSelectedLead(null);
      }
      const freshLeads = await getLeads();
      setLeads(freshLeads);
      setActivities(getActivities());
      refreshUnreadSms();
    }
    return result;
  };

  const handleAddNote = (
    leadId: string,
    content: string,
    activityType: any
  ) => {
    addNoteToLead(leadId, content, activityType);
    getLeads().then((fresh) => setLeads(fresh));
    setActivities(getActivities());
    // Refresh selected lead
    const current = leads.find((l) => l.lead_id === leadId);
    if (current) setSelectedLead(current);
  };

  const handleDeleteNote = async (leadId: string, noteId: string) => {
    await deleteNoteFromLead(leadId, noteId);
    const updatedLeads = await getLeads();
    setLeads(updatedLeads);
    const current = updatedLeads.find((l) => l.lead_id === leadId);
    if (current) setSelectedLead(current);
  };

  // Trigger Gemini enrichment on selected leads
  const handleTriggerAIEnrichment = async (leadIds: string[]) => {
    console.log('[handleTriggerAIEnrichment] PRE-REQUEST: Initiating AI enrichment for leadIds:', leadIds);
    const currentLeads = leads.length > 0 ? leads : await getLeads();
    const targetLeads = currentLeads.filter(
      (l) => leadIds.includes(l.lead_id) || leadIds.includes(String(l.id)) || ((l as any).leadId && leadIds.includes((l as any).leadId))
    );
    console.log('[handleTriggerAIEnrichment] PRE-REQUEST: Matched targetLeads count:', targetLeads.length, targetLeads.map(l => ({ id: l.id, lead_id: l.lead_id, name: l.business_name })));

    if (targetLeads.length === 0) {
      console.warn('[handleTriggerAIEnrichment] No leads found matching leadIds:', leadIds);
      return;
    }

    try {
      console.log('[handleTriggerAIEnrichment] PRE-REQUEST: Calling batchAnalyzeLeads API with target leads count:', targetLeads.length);
      console.log('[handleTriggerAIEnrichment] PRE-REQUEST: Exact JSON payload trace:', JSON.stringify({
        leadsCount: targetLeads.length,
        leadIds: targetLeads.map(l => l.lead_id || String(l.id)),
        leads: targetLeads.map((l, idx) => ({ arrayIndex: idx, id: l.id, lead_id: l.lead_id, leadId: (l as any).leadId, business_name: l.business_name })),
      }));

      const results = await batchAnalyzeLeads(targetLeads);
      console.log('[handleTriggerAIEnrichment] POST-REQUEST: Full response structure received:', JSON.stringify(results));
      console.log('[handleTriggerAIEnrichment] POST-REQUEST: Result keys count:', Object.keys(results || {}).length, 'keys:', Object.keys(results || {}));

      // Array index mismatch check in App.tsx
      console.log('[handleTriggerAIEnrichment] === ARRAY INDEX MISMATCH AUDIT ===');
      targetLeads.forEach((targetLead, index) => {
        const foundByLeadId = !!results[targetLead.lead_id];
        const foundByNumericId = targetLead.id ? !!results[String(targetLead.id)] : false;
        const foundByCamelId = (targetLead as any).leadId ? !!results[(targetLead as any).leadId] : false;
        const foundByIndex = !!(results[String(index)] || (results as any)[index]);
        const isMismatch = !foundByLeadId && !foundByNumericId && !foundByCamelId && foundByIndex;

        console.log(`[handleTriggerAIEnrichment] Lead [Index ${index}]: "${targetLead.business_name}" (lead_id: ${targetLead.lead_id}, id: ${targetLead.id}) ->`, {
          foundByLeadId,
          foundByNumericId,
          foundByCamelId,
          foundByIndex,
          arrayIndexMismatchDetected: isMismatch,
        });

        if (isMismatch) {
          console.warn(`[handleTriggerAIEnrichment] ARRAY INDEX MISMATCH DETECTED for targetLeads[${index}]: Result found at index "${index}", but not by lead ID!`);
        }
      });

      // Explicit validation step: Check for null or undefined enrichment results for specific lead indices
      console.log('[handleTriggerAIEnrichment] === VALIDATING BATCH ENRICHMENT RESULTS PER INDEX ===');
      const missingIndices: number[] = [];
      targetLeads.forEach((targetLead, index) => {
        const enrichment = results?.[targetLead.lead_id] || 
          (targetLead.id ? results?.[String(targetLead.id)] : undefined) || 
          ((targetLead as any).leadId ? results?.[(targetLead as any).leadId] : undefined) ||
          results?.[String(index)] ||
          (results as any)?.[index];

        if (enrichment === null || enrichment === undefined) {
          missingIndices.push(index);
          console.error(`[handleTriggerAIEnrichment] VALIDATION FAILURE: Backend failed to process lead at batch array index [${index}]! Lead ID: ${targetLead.lead_id}, DB ID: ${targetLead.id}, Name: "${targetLead.business_name}"`);
        } else {
          console.log(`[handleTriggerAIEnrichment] VALIDATION SUCCESS: Valid enrichment result confirmed for lead at batch array index [${index}] (Lead ID: ${targetLead.lead_id})`);
        }
      });

      if (missingIndices.length > 0) {
        console.warn(`[handleTriggerAIEnrichment] Batch enrichment completed with missing/failed results at indices: [${missingIndices.join(', ')}]. Will attempt single-lead fallback for missing leads.`);
      }

      const updatePromises = targetLeads.map(async (targetLead, index) => {
        let enrichment = results[targetLead.lead_id] || 
          (targetLead.id ? results[String(targetLead.id)] : undefined) || 
          ((targetLead as any).leadId ? results[(targetLead as any).leadId] : undefined) ||
          results[String(index)] ||
          (results as any)[index];

        if (!enrichment) {
          console.warn(`[handleTriggerAIEnrichment] Missing enrichment entry for lead ${targetLead.lead_id} at index ${index}. Running single lead fallback...`);
          try {
            enrichment = await analyzeLeadWithAI(targetLead);
          } catch (err) {
            console.error(`[handleTriggerAIEnrichment] Single lead fallback failed for ${targetLead.lead_id}:`, err);
            return null;
          }
        }

        console.log(`[handleTriggerAIEnrichment] MAPPING: Applying AI enrichment to lead index ${index} (${targetLead.lead_id}):`, {
          confidence_score: enrichment.confidence_score,
          opportunity_angle: enrichment.opportunity_angle,
          recommended_service: enrichment.recommended_service,
          retainer: enrichment.estimated_retainer,
        });

        const updated = await updateLead(targetLead.lead_id, {
          ai_enrichment: enrichment,
          opportunity_angle: enrichment.opportunity_angle,
          recommended_service: enrichment.recommended_service,
          estimated_retainer: enrichment.estimated_retainer,
          estimated_revenue_lift: enrichment.estimated_revenue_lift,
          lead_score: enrichment.confidence_score || targetLead.lead_score,
        }, targetLead);

        console.log(`[handleTriggerAIEnrichment] Persisted lead update result for ${targetLead.lead_id} (index ${index}):`, updated ? 'Success' : 'Failed');
        return { targetLead, enrichment, updated };
      });

      const processedResults = await Promise.all(updatePromises);

      // Build a map of lead_id -> enrichment for accurate local state updating
      const enrichmentByLeadKey = new Map<string, any>();
      processedResults.forEach((res) => {
        if (res && res.enrichment) {
          if (res.targetLead.lead_id) enrichmentByLeadKey.set(res.targetLead.lead_id, res.enrichment);
          if (res.targetLead.id) enrichmentByLeadKey.set(String(res.targetLead.id), res.enrichment);
          if ((res.targetLead as any).leadId) enrichmentByLeadKey.set((res.targetLead as any).leadId, res.enrichment);
        }
      });

      // Immediately reflect updates in local state so UI updates instantly
      setLeads((prev) =>
        prev.map((l) => {
          const enrichment = enrichmentByLeadKey.get(l.lead_id) || 
            (l.id ? enrichmentByLeadKey.get(String(l.id)) : undefined) || 
            ((l as any).leadId ? enrichmentByLeadKey.get((l as any).leadId) : undefined);
          if (!enrichment) return l;
          return {
            ...l,
            ai_enrichment: enrichment,
            opportunity_angle: enrichment.opportunity_angle || l.opportunity_angle,
            recommended_service: enrichment.recommended_service || l.recommended_service,
            estimated_retainer: enrichment.estimated_retainer || l.estimated_retainer,
            estimated_revenue_lift: enrichment.estimated_revenue_lift || l.estimated_revenue_lift,
            lead_score: enrichment.confidence_score || l.lead_score,
          };
        })
      );
    } catch (e: any) {
      console.error('[handleTriggerAIEnrichment] ERROR: Batch enrichment API call failed! Raw error details:', {
        name: e?.name,
        message: e?.message,
        stack: e?.stack,
        rawError: e,
      });
      for (const target of targetLeads) {
        try {
          console.log('[handleTriggerAIEnrichment] Fallback analyzing single lead:', target.lead_id);
          const enrichment = await analyzeLeadWithAI(target);
          console.log('[handleTriggerAIEnrichment] Single lead analysis API response for', target.lead_id, ':', enrichment);
          await updateLead(target.lead_id, {
            ai_enrichment: enrichment,
            opportunity_angle: enrichment.opportunity_angle,
            recommended_service: enrichment.recommended_service,
            estimated_retainer: enrichment.estimated_retainer,
            estimated_revenue_lift: enrichment.estimated_revenue_lift,
            lead_score: enrichment.confidence_score || target.lead_score,
          }, target);
          setLeads((prev) =>
            prev.map((l) =>
              l.lead_id === target.lead_id
                ? {
                    ...l,
                    ai_enrichment: enrichment,
                    opportunity_angle: enrichment.opportunity_angle || l.opportunity_angle,
                    recommended_service: enrichment.recommended_service || l.recommended_service,
                    estimated_retainer: enrichment.estimated_retainer || l.estimated_retainer,
                    estimated_revenue_lift: enrichment.estimated_revenue_lift || l.estimated_revenue_lift,
                    lead_score: enrichment.confidence_score || l.lead_score,
                  }
                : l
            )
          );
        } catch (err) {
          console.error('[handleTriggerAIEnrichment] Fallback enrichment failed for lead', target.lead_id, err);
        }
      }
    }
    const fresh = await getLeads();
    if (fresh && fresh.length > 0) setLeads(fresh);
    setActivities(getActivities());
  };

  // Handle successful import
  const handleImportComplete = async (
    newLeads: Lead[],
    fileName: string,
    totalCount: number,
    _skipDuplicateCheck?: boolean,
    options?: {
      allowPossible?: boolean;
      allowPossibleRowIndices?: number[];
      alreadySyncedToServer?: boolean;
      serverResult?: any;
    }
  ) => {
    let serverResult: any = {
      insertedCount: 0,
      validCount: 0,
      skippedCount: totalCount,
      mergedCount: 0,
      duplicatesCount: totalCount,
      failedCount: 0,
      mergedLeads: [],
      skippedDuplicates: [],
    };

    try {
      if (options?.alreadySyncedToServer) {
        if (options.serverResult) {
          serverResult = options.serverResult;
        }
        const freshLeads = await getLeads();
        setLeads(freshLeads);
      } else if (newLeads.length > 0) {
        // Persist batch import in safe chunks with strict global duplicate detection and safe JSON parsing
        serverResult = await batchImportLeadsToServer({
          rows: newLeads,
          meta: {
            fileName,
            rowsCount: totalCount,
            source: 'Excel / CSV Import Engine',
          },
          allowPossible: Boolean(options?.allowPossible),
          allowPossibleRowIndices: options?.allowPossibleRowIndices,
        });

        const freshLeads = await getLeads();
        setLeads(freshLeads);
      }

      addImportHistory({
        id: `imp-${Date.now()}`,
        file_name: fileName,
        imported_date: new Date().toLocaleDateString(),
        rows_count: totalCount,
        valid_count: serverResult.validCount !== undefined ? serverResult.validCount : 0,
        duplicates_count:
          serverResult.duplicatesCount !== undefined
            ? serverResult.duplicatesCount
            : Math.max(0, totalCount - (serverResult.validCount || 0)),
        rejected_count: serverResult.failedCount !== undefined ? serverResult.failedCount : 0,
        imported_by: 'Sophia (AI Sales Rep)',
        status:
          serverResult.failedCount > 0 && (serverResult.validCount || 0) === 0
            ? 'Failed'
            : 'Completed',
      });
    } catch (err: any) {
      console.error('[Batch Import Sync Error]:', err);
      serverResult = {
        ...serverResult,
        success: false,
        failedCount: totalCount,
        error: err?.message || 'Batch import failed to sync with the server.',
      };
      addImportHistory({
        id: `imp-${Date.now()}`,
        file_name: fileName,
        imported_date: new Date().toLocaleDateString(),
        rows_count: totalCount,
        valid_count: 0,
        duplicates_count: 0,
        rejected_count: totalCount,
        imported_by: 'Sophia (AI Sales Rep)',
        status: 'Failed',
      });
    }

    setActivities(getActivities());
    setCurrentTab('leads');
    return serverResult;
  };

  const handleClearAllLeads = async () => {
    if (!window.confirm('Are you absolutely sure you want to PERMANENTLY delete all leads from the database? This cannot be undone.')) {
      return;
    }
    try {
      await clearAllLeads();
      setLeads([]);
      setActivities([]);
      setSelectedLead(null);
      alert('All leads have been deleted.');
      // Force re-fetch from Neon to ensure UI reflects database state
      setTimeout(() => {
        getLeads().then((freshLeads) => setLeads(freshLeads));
      }, 500);
    } catch (e: any) {
      console.error('Failed to clear leads:', e);
      alert('Failed to delete all leads: ' + (e?.message || 'Unknown error'));
    }
  };

  // Full-Screen Client Portal Override (Strict Multi-Tenant Isolation from Agency Suite)
  if (clientPortalScreen === 'portal' && clientPortalActiveUser) {
    return (
      <Suspense fallback={<FullScreenLoadingFallback />}>
        <ClientPortalLayout
          currentUser={clientPortalActiveUser}
          onLogout={() => {
            clearCurrentClientPortalSession();
            setClientPortalActiveUser(null);
            setClientPortalScreen('login');
          }}
          onExitToAgencySuite={() => {
            setClientPortalScreen('none');
            setCurrentTab('client_portal');
          }}
        />
      </Suspense>
    );
  }

  if (clientPortalScreen === 'login') {
    return (
      <Suspense fallback={<FullScreenLoadingFallback />}>
        <ClientLoginView
          onLoginSuccess={(user) => {
            setClientPortalActiveUser(user);
            setClientPortalScreen('portal');
          }}
          onExitToAgencySuite={() => {
            setClientPortalScreen('none');
            setCurrentTab('client_portal');
          }}
        />
      </Suspense>
    );
  }

  return (
    <div id="mca-app-root" className="flex h-screen text-slate-300 antialiased font-sans selection:bg-mca-neonGreen selection:text-black">
      {/* Sidebar */}
      <Sidebar
        currentTab={currentTab}
        onNavigate={(tab) => {
          sessionStorage.removeItem('leads-scroll-top');
          sessionStorage.removeItem('leads-scroll-left');
          setUnknownRoutePath(null);
          pendingRouteLeadIdRef.current = null;
          setSelectedLead(null);
          setCustomLeadListIds(null);
          setTargetSmsThread(null);
          setCurrentTab(tab);
        }}
        onOpenImport={() => setImportModalOpen(true)}
        leadsCount={leads.length}
        hotCount={sidebarCounts.hotCount}
        draftsCount={sidebarCounts.draftsCount}
        smsCount={smsCount}
        callsCount={sidebarCounts.callsCount}
        followUpsCount={sidebarCounts.followUpsCount}
        approvalsCount={sidebarCounts.approvalsCount}
        currentUserRole={currentUserRole}
      />
      
      {/* Main Content Area */}
      <div className="flex-1 flex flex-col h-full min-w-0 bg-mca-bg">
        {/* Header */}
        <Header
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          onOpenSophia={() => setSophiaModalOpen(true)}
          searchResults={searchResults}
          onSelectLead={(lead) => {
            setSelectedLead(lead);
            setSearchQuery('');
          }}
          notificationsCount={activities.length}
          filters={filters}
          onFilterChange={setFilters}
          leads={leads}
          onOpenSmsConversation={handleOpenSmsConversationFromHeader}
        />

        {/* View Routing */}
        <main className="hud-main-content flex-1 flex flex-col overflow-y-auto min-h-0">
          {sampleMode && (
            <Suspense fallback={null}>
              <SampleModeBanner />
            </Suspense>
          )}
          {syncNotice && (
            <div className="mx-5 mt-3 px-4 py-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-200 text-xs flex items-center justify-between gap-3">
              <span>{syncNotice}</span>
              <button
                type="button"
                onClick={() => setSyncNotice(null)}
                className="text-amber-300 hover:text-white font-semibold px-2 py-0.5 rounded"
              >
                Dismiss
              </button>
            </div>
          )}
          <Suspense fallback={<ViewLoadingFallback />}>
          {unknownRoutePath ? (
            <div className="flex flex-1 items-center justify-center p-8">
              <div className="w-full max-w-md rounded-xl border border-slate-800 bg-slate-900/90 p-8 text-center shadow-2xl space-y-4">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-lg border border-amber-500/30 bg-amber-500/10 font-mono text-sm font-bold text-amber-400">
                  404
                </div>
                <div className="space-y-2">
                  <h2 className="text-lg font-bold text-white">Page Not Found</h2>
                  <p className="text-xs text-slate-400">
                    No CRM workspace route matches{' '}
                    <span className="font-mono text-slate-200">{unknownRoutePath}</span>.
                  </p>
                </div>
                <div className="flex items-center justify-center gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      setUnknownRoutePath(null);
                      setSelectedLead(null);
                      setCurrentTab('dashboard');
                    }}
                    className="px-4 py-2 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-xs font-semibold hover:bg-emerald-500/30 transition cursor-pointer"
                  >
                    Return to Dashboard
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setUnknownRoutePath(null);
                      setSelectedLead(null);
                      setCurrentTab('leads');
                    }}
                    className="px-4 py-2 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 text-xs font-semibold hover:bg-slate-700 transition cursor-pointer"
                  >
                    Open Leads
                  </button>
                </div>
              </div>
            </div>
          ) : selectedLead ? (
            <LeadDetail
              key={selectedLead.lead_id}
              lead={selectedLead}
              leads={leads}
              orderedLeads={orderedLeadsForDetail}
              nextLead={nextLeadResolution.nextLead}
              onSelectNextLead={handleSelectNextLead}
              unreadSmsCount={
                unreadSmsByLead[selectedLead.lead_id]?.unreadCount ||
                (selectedLead.id ? unreadSmsByLead[String(selectedLead.id)]?.unreadCount : 0) ||
                0
              }
              onBack={() => {
                setSelectedLead(null);
                setCustomLeadListIds(null);
              }}
              onUpdateLead={handleUpdateLead}
              onAddNote={handleAddNote}
              onDeleteNote={handleDeleteNote}
            />
          ) : currentTab === 'command_center' ? (
            <div className="p-5">
              <CommandCenter
                leads={leads}
                activities={activities}
                onOpenLead={(leadId) => {
                  if (leadId) {
                    const found = leads.find((l) => l.lead_id === leadId);
                    if (found) setSelectedLead(found);
                  } else {
                    setAddLeadModalOpen(true);
                  }
                }}
                onOpenDialer={(leadId) => {
                  const targetLead = leadId ? leads.find((l) => l.lead_id === leadId) : null;
                  setDialerLead(targetLead || null);
                  setDialerPhoneNumber(targetLead?.phone || '');
                  setDialerModalOpen(true);
                }}
                onStartAICall={(leadId) => {
                  const normalizedRole = normalizeAppRole(currentUserRole || '') || currentUserRole;
                  const blockedRoles = ['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'];
                  if (blockedRoles.includes(normalizedRole as string)) {
                    alert('AI calling is not available for your role. Please use the manual dialer.');
                    return;
                  }
                  const targetLead = leads.find((l) => l.lead_id === leadId);
                  if (targetLead) setSophiaAICallLead(targetLead);
                }}
                onOpenEmailModal={(leadId) => {
                  const targetLead = leadId ? leads.find((l) => l.lead_id === leadId) : leads[0];
                  if (targetLead) setComposerLead(targetLead);
                }}
                onOpenSMSModal={(leadId) => {
                  const targetLead = leadId ? leads.find((l) => l.lead_id === leadId) : leads[0];
                  if (targetLead) setSmsComposerLead(targetLead);
                }}
                onViewPipeline={() => setCurrentTab('pipeline')}
                onViewFollowUps={() => setCurrentTab('follow_ups')}
                onViewCampaigns={() => setCurrentTab('email_outreach')}
                onViewCallIntelligence={() => setCurrentTab('call_intelligence')}
                onFilterByStage={(stage) => {
                  setCurrentTab('pipeline');
                }}
                onRefreshData={() => {
                  getLeads().then((fresh) => setLeads(fresh));
                  setActivities(getActivities());
                }}
              />
            </div>
          ) : currentTab === 'call_intelligence' ? (
            <CallIntelligenceDashboard
              leads={leads}
              onSelectLead={(lead) => setSelectedLead(lead)}
              onOpenCallDetail={(call) => setSelectedCallRecord(call)}
              onOpenDialer={(lead, phone) => {
                setDialerLead(lead || null);
                setDialerPhoneNumber(phone || lead?.phone || '');
                setDialerModalOpen(true);
              }}
              onOpenAICall={(lead) => {
                const normalizedRole = normalizeAppRole(currentUserRole || '') || currentUserRole;
                const blockedRoles = ['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'];
                if (blockedRoles.includes(normalizedRole as string)) {
                  alert('AI calling is not available for your role. Please use the manual dialer.');
                  return;
                }
                setSophiaAICallLead(lead);
              }}
            />
          ) : currentTab === 'follow_ups' ? (
            <FollowUpQueueView
              leads={leads}
              onSelectLead={(lead) => setSelectedLead(lead)}
              onOpenEmail={(lead) => setComposerLead(lead)}
              onOpenSMS={(lead) => setSmsComposerLead(lead)}
              onOpenDialer={(lead, phone) => {
                setDialerLead(lead || null);
                setDialerPhoneNumber(phone || lead?.phone || '');
                setDialerModalOpen(true);
              }}
              onOpenAICall={(lead) => {
                const normalizedRole = normalizeAppRole(currentUserRole || '') || currentUserRole;
                const blockedRoles = ['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'];
                if (blockedRoles.includes(normalizedRole as string)) {
                  alert('AI calling is not available for your role. Please use the manual dialer.');
                  return;
                }
                setSophiaAICallLead(lead);
              }}
            />
          ) : currentTab === 'ai_workforce' || currentTab === 'ai_approvals' ? (
            <div className="p-5">
              <AIWorkforceCenter
                key={currentTab}
                initialTab={currentTab === 'ai_approvals' ? 'approvals' : 'roster'}
                leads={leads}
                onOpenEmailComposer={(lead) => setComposerLead(lead)}
                onOpenSMSComposer={(lead) => setSmsComposerLead(lead)}
                onNavigateToLeads={() => setCurrentTab('leads')}
                onNavigateToFollowUps={() => setCurrentTab('follow_ups')}
              />
            </div>
          ) : currentTab === 'dashboard' ? (
            <Dashboard
              leads={leads}
              activities={activities}
              onSelectLead={(lead) => setSelectedLead(lead)}
              onOpenSophia={() => setSophiaModalOpen(true)}
              onNavigateToLeads={() => setCurrentTab('leads')}
              onNavigateToPipeline={() => setCurrentTab('pipeline')}
              onNavigateTab={(t) => setCurrentTab(t === 'revenue' ? 'revenue' : t === 'ai_workforce' ? 'ai_workforce' : 'command_center')}
            />
          ) : currentTab === 'lead_intelligence' ? (
            <LeadIntelligenceView
              leads={leads}
              onSelectLead={(lead) => setSelectedLead(lead)}
              onUpdateLead={handleUpdateLead}
              onOpenCall={(lead) => {
                setDialerLead(lead);
                setDialerPhoneNumber(lead.phone || '');
                setDialerModalOpen(true);
              }}
              onOpenAICall={(lead) => {
                const normalizedRole = normalizeAppRole(currentUserRole || '') || currentUserRole;
                const blockedRoles = ['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'];
                if (blockedRoles.includes(normalizedRole as string)) {
                  alert('AI calling is not available for your role. Please use the manual dialer.');
                  return;
                }
                setSophiaAICallLead(lead);
              }}
              onOpenEmail={(lead) => {
                setComposerLead(lead);
              }}
              onOpenSMS={(lead) => {
                setSmsComposerLead(lead);
              }}
            />
          ) : currentTab === 'import_leads' ? (
            <ImportLeadsView
              leads={leads}
              onOpenImport={() => {
                setImportInitialMode('upload');
                setImportModalOpen(true);
              }}
              onNavigateToLeads={() => setCurrentTab('leads')}
            />
          ) : currentTab === 'ai_analysis' ? (
            <AIAnalysisView leads={leads} onSelectLead={(lead) => handleOpenLeadDetail(lead)} />
          ) : currentTab === 'lead_scoring' ? (
            <LeadScoringView leads={leads} onSelectLead={(lead) => handleOpenLeadDetail(lead)} />
          ) : currentTab === 'opportunities' ? (
            <OpportunitiesView
              leads={leads}
              onSelectLead={(lead) => handleOpenLeadDetail(lead)}
              onNavigateToPipeline={() => setCurrentTab('pipeline')}
            />
          ) : currentTab === 'leads' ? (
            <LeadsPage
              leads={filteredLeads}
              activities={activities}
              unreadSmsByLead={unreadSmsByLead}
              selectedLeadIds={selectedLeadIds}
              onSelectionChange={setSelectedLeadIds}
              onSelectLead={(lead) => handleOpenLeadDetail(lead)}
              onTableStateChange={handleTablePageStateChange}
              onOpenImport={(mode) => {
                setImportInitialMode(mode || 'upload');
                setImportModalOpen(true);
              }}
              onOpenAddLead={() => setAddLeadModalOpen(true)}
              onBulkUpdateStage={handleBulkUpdateStage}
              onBulkDelete={handleBulkDelete}
              onTriggerAIEnrichment={handleTriggerAIEnrichment}
              onClearAllLeads={handleClearAllLeads}
              onOpenDialer={(lead) => {
                setDialerLead(lead);
                setDialerPhoneNumber(lead.phone || '');
                setDialerModalOpen(true);
              }}
              onOpenAICall={(lead) => {
                const normalizedRole = normalizeAppRole(currentUserRole || '') || currentUserRole;
                const blockedRoles = ['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'];
                if (blockedRoles.includes(normalizedRole as string)) {
                  alert('AI calling is not available for your role. Please use the manual dialer.');
                  return;
                }
                setSophiaAICallLead(lead);
              }}
              activeBulkProgress={activeBulkProgress}
              setActiveBulkProgress={setActiveBulkProgress}
              onImportComplete={handleImportComplete}
              onRefreshData={() => {
                getLeads().then((fresh) => setLeads(fresh));
                setActivities(getActivities());
                refreshUnreadSms();
              }}
              currentPage={currentPage}
              onPageChange={setCurrentPage}
              globalSearchQuery={searchQuery}
              globalFilters={filters}
            />
          ) : currentTab === 'pipeline' ? (
            <PipelineView
              leads={leads}
              onSelectLead={(lead, stageLeads) => handleOpenLeadDetail(lead, stageLeads)}
              onUpdateStage={(leadId, stage) => handleUpdateLead(leadId, { pipeline_stage: stage })}
            />
          ) : currentTab === 'audits_proposals' ? (
            <div className="p-5">
              <AuditsProposalsView
                leads={leads}
                onSelectLead={(lead) => setSelectedLead(lead)}
                onRefreshLeads={() => {
                  getLeads().then((fresh) => setLeads(fresh));
                  setActivities(getActivities());
                }}
                onLaunchClientPortal={(user) => {
                  createClientPortalSession(user, true);
                  setClientPortalActiveUser(user);
                  setClientPortalScreen('portal');
                }}
              />
            </div>
          ) : currentTab === 'client_portal' ? (
            <ClientPortalAgencyHub
              onLaunchPortalAsUser={(user) => {
                createClientPortalSession(user, true);
                setClientPortalActiveUser(user);
                setClientPortalScreen('portal');
              }}
              onOpenDirectLogin={() => {
                setClientPortalScreen('login');
              }}
              onNavigateTab={(tab) => setCurrentTab(tab as NavigationItem)}
            />
          ) : currentTab === 'lead_management' ? (
            <LeadManagementView />
          ) : currentTab === 'lead_lists' ? (
            <LeadListsView
              leads={leads}
              onSelectLead={(lead, listLeads) => handleOpenLeadDetail(lead, listLeads)}
              onNavigateToLeads={() => setCurrentTab('leads')}
            />
          ) : currentTab === 'email_outreach' ? (
            <EmailOutreachView
              leads={leads}
              onSelectLead={(lead) => setSelectedLead(lead)}
              onOpenEmailComposer={(lead) => setComposerLead(lead)}
            />
          ) : currentTab === 'sms' ? (
            <SMSOutreachView
              leads={leads}
              unreadSmsByLead={unreadSmsByLead}
              onSelectLead={(lead) => setSelectedLead(lead)}
              onRefreshLeads={async () => setLeads(await getLeads())}
              initialThreadLead={targetSmsThread}
              currentUserRole={currentUserRole}
            />
          ) : currentTab === 'calls' ? (
            <CallsView
              leads={leads}
              onSelectLead={(lead) => setSelectedLead(lead)}
              onOpenDialer={(lead, phoneNumber) => {
                setDialerLead(lead || null);
                setDialerPhoneNumber(phoneNumber || lead?.phone || '');
                setDialerModalOpen(true);
              }}
              onRefreshLeads={async () => setLeads(await getLeads())}
            />
          ) : currentTab === 'analytics' || currentTab === 'revenue' ? (
            <AnalyticsView leads={leads} mode={currentTab === 'revenue' ? 'revenue' : 'analytics'} />
          ) : currentTab === 'agency_settings' ? (
            <AgencySettings />
          ) : currentTab === 'integrations' ? (
            <IntegrationsView />
          ) : currentTab === 'billing' ? (
            <BillingUsageView />
          ) : currentTab === 'onboarding' ? (
            <OnboardingChecklistView
              onSampleModeChange={setSampleMode}
              canEdit={['AGENCY_DIRECTOR', 'SALES_MANAGER'].includes(
                normalizeAppRole(currentUserRole || '') || currentUserRole
              )}
            />
          ) : currentTab === 'team' ? (
            <TeamPage currentUserRole={currentUserRole as AppRole} />
          ) : currentTab === 'migrations' ? (
            <MigrationAdminView />
          ) : (
            <LeadsTable
              leads={leads}
              activities={activities}
              unreadSmsByLead={unreadSmsByLead}
              selectedLeadIds={selectedLeadIds}
              onSelectionChange={setSelectedLeadIds}
              onSelectLead={(lead) => handleOpenLeadDetail(lead)}
              onPageStateChange={handleTablePageStateChange}
              onOpenImport={() => setImportModalOpen(true)}
              onOpenAddLead={() => setAddLeadModalOpen(true)}
              onBulkUpdateStage={handleBulkUpdateStage}
              onBulkDelete={handleBulkDelete}
              onDeleteLead={(id, ctx) => handleBulkDelete([id], ctx)}
              currentPage={currentPage}
              onPageChange={setCurrentPage}
              onTriggerAIEnrichment={handleTriggerAIEnrichment}
              onClearAllLeads={handleClearAllLeads}
              onRefreshData={async () => {
                setLeads(await getLeads());
                setActivities(getActivities());
                refreshUnreadSms();
              }}
              onOpenDialer={(lead) => {
                setDialerLead(lead);
                setDialerPhoneNumber(lead.phone || '');
                setDialerModalOpen(true);
              }}
            />
          )}
          </Suspense>
        </main>

        {/* Quick Action Dock (Stitch footer) */}
        <QuickActionDock
          alertsCount={agencyAlertsCount}
          onNewLead={() => setAddLeadModalOpen(true)}
          onSophiaCall={() => {
            const normalizedRole = normalizeAppRole(currentUserRole || '') || currentUserRole;
            if (['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'].includes(normalizedRole as string)) {
              alert('AI calling is not available for your role. Please use the manual dialer.');
              return;
            }
            const target = selectedLead || leads.find((l) => l.is_hot_target) || leads[0];
            if (target) setSophiaAICallLead(target);
            else setAddLeadModalOpen(true);
          }}
          onOpenDialer={() => {
            setDialerLead(selectedLead || null);
            setDialerPhoneNumber(selectedLead?.phone || '');
            setDialerModalOpen(true);
          }}
          onEmail={() => {
            const target = selectedLead || leads[0];
            if (target) setComposerLead(target);
          }}
          onSMS={() => {
            const target = selectedLead || leads[0];
            if (target) setSmsComposerLead(target);
          }}
          onDataQuality={() => {
            setSelectedLead(null);
            setCurrentTab('command_center');
          }}
          onExport={() => {
            setSelectedLead(null);
            setCurrentTab('leads');
          }}
          onSearchCRM={() => document.getElementById('global-search-input')?.focus()}
          onAlerts={() => {
            setSelectedLead(null);
            setCurrentTab('command_center');
          }}
        />
      </div>

      {/* Import Modal */}
      {importModalOpen && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <ImportModal
            isOpen={importModalOpen}
            initialMode={importInitialMode}
            onClose={() => setImportModalOpen(false)}
            existingLeads={leads}
            onImportComplete={handleImportComplete}
          />
        </Suspense>
      )}

      {/* Add Lead Modal */}
      {addLeadModalOpen && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <AddLeadModal
            isOpen={addLeadModalOpen}
            onClose={() => setAddLeadModalOpen(false)}
            existingLeads={leads}
            onAddLead={handleAddLead}
            onOpenExistingLead={handleOpenExistingLead}
          />
        </Suspense>
      )}

      {/* Sophia AI Assistant Modal */}
      {sophiaModalOpen && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <SophiaModal
            isOpen={sophiaModalOpen}
            onClose={() => setSophiaModalOpen(false)}
            leads={leads}
            activeLead={selectedLead}
            onSelectLead={(lead) => setSelectedLead(lead)}
          />
        </Suspense>
      )}

      {/* Global Email Outreach Composer Modal */}
      {composerLead && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <EmailComposerModal
            lead={composerLead}
            isOpen={Boolean(composerLead)}
            activities={activities}
            onClose={() => setComposerLead(null)}
            onEmailPrepared={() => {
              setActivities(getActivities());
              getLeads().then((fresh) => setLeads(fresh));
            }}
            onDraftSaved={() => {
              setActivities(getActivities());
            }}
          />
        </Suspense>
      )}

      {/* PHASE 2D: Global Professional CRM Dialer Modal */}
      {dialerModalOpen && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <DialerModal
            isOpen={dialerModalOpen}
            initialLead={dialerLead}
            initialPhoneNumber={dialerPhoneNumber}
            allLeads={leads}
            onOpenAICall={(lead) => {
              setDialerModalOpen(false);
              setSophiaAICallLead(lead);
            }}
            onClose={async () => {
              setDialerModalOpen(false);
              setDialerLead(null);
              setDialerPhoneNumber('');
              
              // Only force return to Leads tab if a bulk session is running, 
              // ensuring standard dialer sessions respect the user's current context.
              if (activeBulkProgress) {
                  setCurrentTab('leads');
              }
              
              setLeads(await getLeads());
              setActivities(getActivities());
            }}
            onLeadUpdated={handleUpdateLead}
          />
        </Suspense>
      )}

      {/* PHASE 2E: Sophia AI Voice Calling Agent Modal */}
      {sophiaAICallLead && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <SophiaAICallModal
            isOpen={Boolean(sophiaAICallLead)}
            lead={sophiaAICallLead}
            onClose={() => {
              setSophiaAICallLead(null);
              getLeads().then((fresh) => setLeads(fresh));
              setActivities(getActivities());
            }}
            onLeadUpdated={(leadId, updates) => {
              handleUpdateLead(leadId, updates);
            }}
            onOpenEmailComposer={() => {
              setComposerLead(sophiaAICallLead);
            }}
          />
        </Suspense>
      )}

      {/* Global SMS Composer Modal */}
      {smsComposerLead && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <SMSComposerModal
            lead={smsComposerLead}
            isOpen={Boolean(smsComposerLead)}
            onClose={() => setSmsComposerLead(null)}
            onSMSSent={() => {
              setActivities(getActivities());
              scheduleStageRefresh();
            }}
          />
        </Suspense>
      )}

      {/* PHASE 2F: Call Intelligence Detail Modal */}
      {selectedCallRecord && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <CallDetailModal
            isOpen={Boolean(selectedCallRecord)}
            call={selectedCallRecord}
            onClose={() => setSelectedCallRecord(null)}
            onSelectLead={(lead) => {
              setSelectedCallRecord(null);
              setSelectedLead(lead);
            }}
            onOpenDialer={(lead, phone) => {
              setSelectedCallRecord(null);
              setDialerLead(lead || null);
              setDialerPhoneNumber(phone || lead?.phone || '');
              setDialerModalOpen(true);
            }}
            onOpenAICall={(lead) => {
              setSelectedCallRecord(null);
              setSophiaAICallLead(lead);
            }}
            matchedLead={leads.find((l) => l.lead_id === selectedCallRecord.lead_id)}
          />
        </Suspense>
      )}
    </div>
  );
}

export default App;
