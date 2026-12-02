import React from 'react';
import {
  TrendingUp,
  FileText,
  Clock,
  CheckCircle,
  Layers,
  MessageSquare,
  Calendar,
  Sparkles,
  ArrowRight,
  Video,
  Package,
} from 'lucide-react';
import {
  ClientServiceProgress,
  ClientDeliverable,
  ClientPerformanceReport,
  ClientApproval,
  ClientRequest,
  ClientMeeting,
  ClientPortalUser,
} from '../../types/clientPortal';

interface ClientPortalDashboardProps {
  businessName: string;
  currentUser: ClientPortalUser;
  services: ClientServiceProgress[];
  deliverables: ClientDeliverable[];
  reports: ClientPerformanceReport[];
  approvals: ClientApproval[];
  requests: ClientRequest[];
  meetings: ClientMeeting[];
  onNavigateTab: (tab: string) => void;
  onOpenSophia: () => void;
  onOpenRequestModal: () => void;
}

export const ClientPortalDashboard: React.FC<ClientPortalDashboardProps> = ({
  businessName,
  currentUser,
  services,
  deliverables,
  reports,
  approvals,
  requests,
  meetings,
  onNavigateTab,
  onOpenSophia,
  onOpenRequestModal,
}) => {
  const latestReport = reports[0] || null;
  const canManageApprovals = currentUser.role !== 'Client Member';
  const pendingApprovals = canManageApprovals
    ? approvals.filter((a) => a.status === 'Pending')
    : [];
  const openRequests = requests.filter((r) => r.status !== 'Completed' && r.status !== 'Closed');
  const upcomingMeeting = meetings.find((m) => m.status === 'Upcoming');
  const activeServices = services.filter((s) => s.status === 'Active');
  const hasActiveRetainer = activeServices.length > 0;

  return (
    <div className="space-y-6">
      {/* Welcome Header */}
      <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white p-6 sm:p-8 rounded-xl border border-indigo-900/50 shadow-xl relative overflow-hidden">
        <div className="absolute right-0 top-0 w-96 h-96 bg-blue-500/10 rounded-full blur-3xl pointer-events-none -mr-20 -mt-20"></div>

        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              {hasActiveRetainer ? (
                <span className="px-3 py-1 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
                  Active Retainer • In Good Standing
                </span>
              ) : (
                <span className="px-3 py-1 rounded-full text-xs font-bold bg-sky-500/20 text-sky-300 border border-sky-500/30 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-400"></span>
                  Account Active
                </span>
              )}
              <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-indigo-500/20 text-indigo-200 border border-indigo-400/30">
                {currentUser.role}
                {currentUser.role === 'Client Owner'
                  ? ' • Full Access'
                  : currentUser.role === 'Client Admin'
                  ? ' • Approvals & Team'
                  : ' • Reports & Requests'}
              </span>
              <span className="text-xs text-indigo-300">
                Marketing Charm Agency Client Portal
              </span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
              Welcome back, {businessName}
            </h1>
            {latestReport ? (
              <p className="text-xs sm:text-sm text-slate-300 max-w-2xl leading-relaxed">
                Here’s what’s happening with your digital growth for {latestReport.period}. Your campaigns generated{' '}
                <strong className="text-white font-bold">
                  {latestReport.metrics.calls_generated.value.toLocaleString()} direct telephone inquiries
                </strong>{' '}
                and{' '}
                <strong className="text-white font-bold">
                  {latestReport.metrics.impressions.value.toLocaleString()} total impressions
                </strong>{' '}
                ({latestReport.metrics.impressions.change_pct >= 0 ? '+' : ''}
                {latestReport.metrics.impressions.change_pct}%).
              </p>
            ) : (
              <p className="text-xs sm:text-sm text-slate-300 max-w-2xl leading-relaxed">
                Your account is active. Your first performance report will appear here once published by your account manager.
              </p>
            )}
          </div>

          {/* Quick Sophia Concierge Access */}
          <div className="shrink-0 flex items-center gap-3">
            <button
              onClick={onOpenSophia}
              className="px-5 py-3 rounded-xl bg-gradient-to-r from-indigo-500 to-purple-600 hover:from-indigo-600 hover:to-purple-700 text-white text-xs font-bold shadow-lg shadow-indigo-500/20 flex items-center gap-2 transition-all"
            >
              <Sparkles className="w-4 h-4 text-purple-200" />
              <span>Ask Sophia (AI Concierge)</span>
            </button>
          </div>
        </div>
      </div>

      {/* Pending Approvals Urgent Callout Banner */}
      {pendingApprovals.length > 0 && (
        <div className="bg-amber-950/50 dark:bg-amber-950/30 border-2 border-amber-700/60 dark:border-amber-800/80 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm animate-fadeIn">
          <div className="flex items-start gap-3.5">
            <div className="w-10 h-10 rounded-xl bg-amber-950 dark:bg-amber-900/60 text-amber-300 dark:text-amber-300 flex items-center justify-center shrink-0 mt-0.5">
              <Clock className="w-5 h-5 animate-pulse" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-amber-200">
                  {pendingApprovals.length} Approval
                  {pendingApprovals.length === 1 ? '' : 's'} Awaiting Your Decision
                </h3>
                <span className="text-[10px] font-bold bg-amber-900/60 dark:bg-amber-900/80 text-amber-300 dark:text-amber-200 px-2 py-0.5 rounded-full">
                  Action Required
                </span>
              </div>
              <p className="text-xs text-amber-300/90 mt-0.5">
                Latest: "{pendingApprovals[0].title}". Review supporting details and record your sign-off.
              </p>
            </div>
          </div>

          <button
            onClick={() => onNavigateTab('approvals')}
            className="px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shadow-sm transition-colors shrink-0 flex items-center gap-1.5"
          >
            <span>Review Approvals</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Quick Action Navigation Bar */}
      <div className={`grid grid-cols-2 sm:grid-cols-3 ${canManageApprovals ? 'lg:grid-cols-6' : 'lg:grid-cols-5'} gap-3`}>
        {[
          { label: 'View Reports', tab: 'reports', icon: FileText, color: 'text-indigo-400' },
          { label: 'Deliverables', tab: 'deliverables', icon: CheckCircle, color: 'text-emerald-400' },
          { label: 'Submit Request', action: onOpenRequestModal, icon: Layers, color: 'text-purple-400' },
          { label: 'Message Agency', tab: 'messages', icon: MessageSquare, color: 'text-blue-400' },
          ...(canManageApprovals
            ? [{ label: 'Review Approvals', tab: 'approvals', icon: Clock, color: 'text-amber-400', badge: pendingApprovals.length }]
            : []),
          { label: 'Schedule Meeting', tab: 'meetings', icon: Calendar, color: 'text-rose-400' },
        ].map((action, i) => {
          const Icon = action.icon;
          return (
            <button
              key={i}
              onClick={() => {
                if (action.action) action.action();
                else if (action.tab) onNavigateTab(action.tab);
              }}
              className="p-4 rounded-xl bg-mca-card dark:bg-mca-hover border border-white/10 dark:border-slate-800 hover:border-indigo-700/60 dark:hover:border-indigo-700 shadow-sm transition-all text-left flex flex-col justify-between group"
            >
              <div className="flex items-center justify-between mb-2">
                <div className={`p-2 rounded-xl bg-mca-void/40 dark:bg-slate-800 ${action.color}`}>
                  <Icon className="w-4 h-4" />
                </div>
                {action.badge ? (
                  <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white">
                    {action.badge}
                  </span>
                ) : null}
              </div>
              <span className="text-xs font-bold text-slate-100 dark:text-slate-200 group-hover:text-indigo-400 transition-colors">
                {action.label}
              </span>
            </button>
          );
        })}
      </div>

      {/* Main Content Layout: 2 Columns */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left 2 Cols: Services & Performance Highlights */}
        <div className="lg:col-span-2 space-y-6">
          {/* Active Services Card */}
          <div className="bg-mca-card dark:bg-mca-hover rounded-xl border border-white/10 dark:border-slate-800 p-6 shadow-sm space-y-5">
            <div className="flex items-center justify-between pb-3 border-b border-white/5 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-indigo-950/50 dark:bg-indigo-950/60 text-indigo-400 flex items-center justify-center">
                  <TrendingUp className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">
                    Active Retainer Services
                  </h3>
                  <span className="text-[11px] text-slate-400">
                    {activeServices.length} Growth channel{activeServices.length === 1 ? '' : 's'} actively managed
                  </span>
                </div>
              </div>

              <button
                onClick={() => onNavigateTab('services')}
                className="text-xs font-semibold text-indigo-400 hover:text-indigo-300 flex items-center gap-1"
              >
                <span>View Milestones</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {activeServices.length > 0 ? (
              <div className="space-y-4">
                {activeServices.map((service) => (
                  <div
                    key={service.service_id}
                    className="p-4 rounded-xl bg-mca-void/40 dark:bg-slate-850 border border-white/10 dark:border-slate-800 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-white">
                        {service.service_name}
                      </span>
                      <span className="text-xs font-black text-indigo-400 font-mono">
                        {service.progress_pct}%
                      </span>
                    </div>

                    <div className="w-full bg-slate-700 rounded-full h-1.5 overflow-hidden">
                      <div
                        className="bg-blue-600 h-1.5 rounded-full"
                        style={{ width: `${service.progress_pct}%` }}
                      ></div>
                    </div>

                    <div className="flex items-center justify-between text-[11px] text-slate-400 pt-1">
                      <span>Stage: {service.current_stage}</span>
                      <span className="text-slate-400 font-mono">
                        {service.completed_milestones.length} milestone{service.completed_milestones.length === 1 ? '' : 's'} done
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-8 text-center text-xs text-slate-400">
                No active retainer services configured yet for {currentUser.name}. Contact your account manager to finalize service enrollment.
              </div>
            )}
          </div>

          {/* Recent Monthly Report Digest Card */}
          {latestReport ? (
            <div className="bg-mca-card dark:bg-mca-hover rounded-xl border border-white/10 dark:border-slate-800 p-6 shadow-sm space-y-4">
              <div className="flex items-center justify-between pb-3 border-b border-white/5 dark:border-slate-800">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-lg bg-emerald-950/50 text-emerald-400 flex items-center justify-center">
                    <FileText className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-white">
                      Latest Performance Digest ({latestReport.period})
                    </h3>
                    <span className="text-[11px] text-slate-400">
                      Verified search & telephone inquiry metrics
                    </span>
                  </div>
                </div>

                <button
                  onClick={() => onNavigateTab('reports')}
                  className="text-xs font-semibold text-indigo-400 hover:text-indigo-300 flex items-center gap-1"
                >
                  <span>Full Report</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3 bg-mca-void/40 dark:bg-slate-850 rounded-xl border border-white/10 dark:border-slate-800">
                  <span className="text-[10px] text-slate-400 block">Direct Calls</span>
                  <span className="text-lg font-black text-white">
                    {latestReport.metrics.calls_generated.value.toLocaleString()}
                  </span>
                  <span className="text-[10px] font-bold text-emerald-400 block mt-0.5">
                    {latestReport.metrics.calls_generated.change_pct >= 0 ? '+' : ''}
                    {latestReport.metrics.calls_generated.change_pct}%
                  </span>
                </div>

                <div className="p-3 bg-mca-void/40 dark:bg-slate-850 rounded-xl border border-white/10 dark:border-slate-800">
                  <span className="text-[10px] text-slate-400 block">Qualified Leads</span>
                  <span className="text-lg font-black text-white">
                    {latestReport.metrics.qualified_inquiries.value.toLocaleString()}
                  </span>
                  <span className="text-[10px] font-bold text-emerald-400 block mt-0.5">
                    {latestReport.metrics.qualified_inquiries.change_pct >= 0 ? '+' : ''}
                    {latestReport.metrics.qualified_inquiries.change_pct}%
                  </span>
                </div>

                <div className="p-3 bg-mca-void/40 dark:bg-slate-850 rounded-xl border border-white/10 dark:border-slate-800">
                  <span className="text-[10px] text-slate-400 block">Website Visitors</span>
                  <span className="text-lg font-black text-white">
                    {latestReport.metrics.website_traffic.value.toLocaleString()}
                  </span>
                  <span className="text-[10px] font-bold text-emerald-400 block mt-0.5">
                    {latestReport.metrics.website_traffic.change_pct >= 0 ? '+' : ''}
                    {latestReport.metrics.website_traffic.change_pct}%
                  </span>
                </div>

                <div className="p-3 bg-mca-void/40 dark:bg-slate-850 rounded-xl border border-white/10 dark:border-slate-800">
                  <span className="text-[10px] text-slate-400 block">Google Maps Views</span>
                  <span className="text-lg font-black text-white">
                    {latestReport.metrics.google_maps_views.value.toLocaleString()}
                  </span>
                  <span className="text-[10px] font-bold text-emerald-400 block mt-0.5">
                    {latestReport.metrics.google_maps_views.change_pct >= 0 ? '+' : ''}
                    {latestReport.metrics.google_maps_views.change_pct}%
                  </span>
                </div>
              </div>

              <p className="text-xs text-slate-300 leading-relaxed bg-mca-void/40 dark:bg-slate-850 p-3.5 rounded-xl border border-white/10 dark:border-slate-800">
                {latestReport.executive_summary}
              </p>
            </div>
          ) : (
            <div className="bg-mca-card dark:bg-mca-hover rounded-xl border border-white/10 dark:border-slate-800 p-8 shadow-sm text-center">
              <FileText className="w-10 h-10 text-slate-600 mx-auto mb-2.5" />
              <h3 className="text-sm font-bold text-white mb-1">No Reports Published Yet</h3>
              <p className="text-xs text-slate-400 max-w-md mx-auto">
                Your monthly performance reports will appear here once published by your account manager.
              </p>
            </div>
          )}
        </div>

        {/* Right 1 Col: Meetings, Deliverables & Requests */}
        <div className="space-y-6">
          {/* Upcoming Strategy Session Card */}
          {upcomingMeeting && (
            <div className="bg-gradient-to-br from-indigo-950/40 to-purple-950/40 rounded-xl border border-indigo-800/50 p-6 shadow-sm space-y-4">
              <div className="flex items-center justify-between">
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-blue-600 text-white uppercase">
                  Strategy Session
                </span>
                <span className="text-xs text-indigo-400 font-semibold flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5" />{' '}
                  {new Date(upcomingMeeting.scheduled_for).toLocaleDateString()}
                </span>
              </div>

              <div>
                <h4 className="text-sm font-bold text-white">
                  {upcomingMeeting.title}
                </h4>
                <div className="text-xs text-slate-300 mt-1">
                  Hosted by {upcomingMeeting.host_name} • {upcomingMeeting.duration_minutes} min
                </div>
              </div>

              {upcomingMeeting.meeting_link && (
                <a
                  href={upcomingMeeting.meeting_link}
                  target="_blank"
                  rel="noreferrer"
                  className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold flex items-center justify-center gap-2 shadow-sm transition-colors"
                >
                  <Video className="w-3.5 h-3.5" />
                  <span>Join Google Meet</span>
                </a>
              )}
            </div>
          )}

          {/* Recent Deliverables Card */}
          <div className="bg-mca-card dark:bg-mca-hover rounded-xl border border-white/10 dark:border-slate-800 p-6 shadow-sm space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-white/5 dark:border-slate-800">
              <h4 className="text-xs font-bold text-white uppercase tracking-wider">
                Recent Deliverables
              </h4>
              <button
                onClick={() => onNavigateTab('deliverables')}
                className="text-[11px] font-semibold text-indigo-400 hover:text-indigo-300"
              >
                View All ({deliverables.length})
              </button>
            </div>

            {deliverables.length > 0 ? (
              <div className="space-y-3">
                {deliverables.slice(0, 3).map((del) => (
                  <div
                    key={del.deliverable_id}
                    onClick={() => onNavigateTab('deliverables')}
                    className="p-3 rounded-xl bg-mca-void/40 dark:bg-slate-850 border border-white/10 dark:border-slate-800 hover:border-indigo-700/60 transition-colors cursor-pointer space-y-1"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-slate-100 truncate max-w-[180px]">
                        {del.title}
                      </span>
                      <span className="text-[10px] font-bold text-indigo-400">
                        {del.status}
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-400">
                      {del.service_name} • {del.file_size}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-6 text-center text-slate-400 space-y-1.5">
                <Package className="w-8 h-8 text-slate-600 mx-auto" />
                <p className="text-xs font-semibold text-slate-300">No Deliverables Yet</p>
                <p className="text-[11px] text-slate-500">
                  Deliverables will appear here once uploaded by your account manager.
                </p>
              </div>
            )}
          </div>

          {/* Open Requests Status */}
          <div className="bg-mca-card dark:bg-mca-hover rounded-xl border border-white/10 dark:border-slate-800 p-6 shadow-sm space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-white/5 dark:border-slate-800">
              <h4 className="text-xs font-bold text-white uppercase tracking-wider">
                Open Client Requests
              </h4>
              <button
                onClick={() => onNavigateTab('requests')}
                className="text-[11px] font-semibold text-indigo-400 hover:text-indigo-300"
              >
                View ({openRequests.length})
              </button>
            </div>

            <div className="space-y-2.5">
              {openRequests.map((req) => (
                <div
                  key={req.request_id}
                  onClick={() => onNavigateTab('requests')}
                  className="p-3 rounded-xl bg-mca-void/40 dark:bg-slate-850 border border-white/10 dark:border-slate-800 hover:border-indigo-700/60 transition-colors cursor-pointer text-xs space-y-1"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-100 truncate max-w-[170px]">
                      {req.subject}
                    </span>
                    <span className="text-[10px] font-bold text-amber-400">
                      {req.status}
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-400">
                    {req.category} • Priority: {req.priority}
                  </div>
                </div>
              ))}

              {openRequests.length === 0 && (
                <p className="text-xs text-slate-500 py-2 text-center">
                  No open requests. Need a website update or campaign change?
                </p>
              )}

              <button
                onClick={onOpenRequestModal}
                className="w-full py-2 rounded-xl border border-white/10 dark:border-slate-700 hover:bg-mca-void/40 dark:hover:bg-slate-800 text-slate-200 text-xs font-semibold transition-colors mt-2"
              >
                + Submit New Request
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
