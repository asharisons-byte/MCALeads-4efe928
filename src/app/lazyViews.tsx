/**
 * Lazy view/modal registry + loading fallbacks (Sprint 7 batch C,
 * MCA-059): extracted verbatim from App.tsx. Dynamic import paths are
 * unchanged in effect (../components from src/app), so code-splitting
 * chunks are the same modules as before.
 */
import { lazyNamed, lazyDefault } from '../utils/lazyRetry';

export const Dashboard = lazyNamed(() => import('../components/Dashboard'), 'Dashboard');
export const LeadsPage = lazyNamed(() => import('../components/LeadsPage'), 'LeadsPage');
export const LeadsTable = lazyNamed(() => import('../components/LeadsTable'), 'LeadsTable');
export const LeadDetail = lazyNamed(() => import('../components/LeadDetail'), 'LeadDetail');
export const PipelineView = lazyNamed(() => import('../components/PipelineView'), 'PipelineView');
export const ImportModal = lazyNamed(() => import('../components/ImportModal'), 'ImportModal');
export const AddLeadModal = lazyNamed(() => import('../components/AddLeadModal'), 'AddLeadModal');
export const SophiaModal = lazyNamed(() => import('../components/SophiaModal'), 'SophiaModal');
export const AgencySettings = lazyNamed(() => import('../components/AgencySettings'), 'AgencySettings');
export const IntegrationsView = lazyNamed(() => import('../components/IntegrationsView'), 'IntegrationsView');
export const BillingUsageView = lazyNamed(() => import('../components/BillingUsageView'), 'BillingUsageView');
export const MigrationAdminView = lazyNamed(() => import('../components/MigrationAdminView'), 'MigrationAdminView');
export const SecurityComplianceView = lazyNamed(() => import('../components/SecurityComplianceView'), 'SecurityComplianceView');
export const OnboardingSignup = lazyNamed(() => import('../components/OnboardingView'), 'OnboardingSignup');
export const OnboardingChecklistView = lazyNamed(() => import('../components/OnboardingView'), 'OnboardingChecklistView');
export const SampleModeBanner = lazyNamed(() => import('../components/OnboardingView'), 'SampleModeBanner');
export const TeamPage = lazyDefault(() => import('../components/TeamPage'));
export const LeadListsView = lazyNamed(() => import('../components/LeadListsView'), 'LeadListsView');
export const LeadManagementView = lazyNamed(() => import('../components/LeadManagementView'), 'LeadManagementView');
export const AnalyticsView = lazyNamed(() => import('../components/AnalyticsView'), 'AnalyticsView');
export const EmailOutreachView = lazyNamed(() => import('../components/EmailOutreachView'), 'EmailOutreachView');
export const SMSOutreachView = lazyNamed(() => import('../components/SMSOutreachView'), 'SMSOutreachView');
export const CallsView = lazyNamed(() => import('../components/CallsView'), 'CallsView');
export const DialerModal = lazyNamed(() => import('../components/DialerModal'), 'DialerModal');
export const SophiaAICallModal = lazyNamed(() => import('../components/SophiaAICallModal'), 'SophiaAICallModal');
export const EmailComposerModal = lazyNamed(() => import('../components/EmailComposerModal'), 'EmailComposerModal');
export const SMSComposerModal = lazyNamed(() => import('../components/SMSComposerModal'), 'SMSComposerModal');
export const CallDetailModal = lazyNamed(() => import('../components/CallDetailModal'), 'CallDetailModal');
export const CommandCenter = lazyNamed(() => import('../components/command-center/CommandCenter'), 'CommandCenter');
export const CallIntelligenceDashboard = lazyNamed(
  () => import('../components/CallIntelligenceDashboard'),
  'CallIntelligenceDashboard'
);
export const FollowUpQueueView = lazyNamed(() => import('../components/FollowUpQueueView'), 'FollowUpQueueView');
export const LeadIntelligenceView = lazyNamed(() => import('../components/LeadIntelligenceView'), 'LeadIntelligenceView');
export const AuditsProposalsView = lazyNamed(() => import('../components/AuditsProposalsView'), 'AuditsProposalsView');
export const AIWorkforceCenter = lazyNamed(
  () => import('../components/ai-workforce/AIWorkforceCenter'),
  'AIWorkforceCenter'
);
export const PortalAdminPanel = lazyNamed(
  () => import('../components/PortalAdminPanel'),
  'PortalAdminPanel'
);
export const PortalClientView = lazyNamed(
  () => import('../components/PortalClientView'),
  'PortalClientView'
);
export const HelpSupportView = lazyNamed(
  () => import('../components/HelpSupportView'),
  'HelpSupportView'
);
export const AcceptInvitePage = lazyDefault(() => import('../components/AcceptInvitePage.js'));
export const ImportLeadsView = lazyNamed(() => import('../components/RouteSummaryViews'), 'ImportLeadsView');
export const AIAnalysisView = lazyNamed(() => import('../components/RouteSummaryViews'), 'AIAnalysisView');
export const LeadScoringView = lazyNamed(() => import('../components/RouteSummaryViews'), 'LeadScoringView');
export const OpportunitiesView = lazyNamed(() => import('../components/RouteSummaryViews'), 'OpportunitiesView');

export const ViewLoadingFallback = () => (
  <div role="status" aria-live="polite" className="flex flex-1 items-center justify-center p-12 text-slate-400">
    <p className="font-mono text-xs uppercase tracking-[0.12em] text-emerald-400 animate-pulse">
      Loading view…
    </p>
  </div>
);

export const FullScreenLoadingFallback = () => (
  <div role="status" aria-live="polite" className="flex h-screen items-center justify-center bg-[#050608] text-slate-100">
    <p className="font-mono text-xs uppercase tracking-[0.12em] text-emerald-400 animate-pulse">
      Loading MCA Lead Suite…
    </p>
  </div>
);

export const ModalLoadingFallback = () => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs">
    <div className="rounded-xl border border-emerald-500/30 bg-[#0d121f] px-5 py-3 shadow-2xl">
      <p className="font-mono text-xs uppercase tracking-[0.12em] text-emerald-400 animate-pulse">
        Loading module…
      </p>
    </div>
  </div>
);
