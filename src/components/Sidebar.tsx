import React from 'react';

import { canAccess, normalizeAppRole } from '../utils/roleUtils.js';
import { AppRole } from '../constants.js';

export type NavigationItem =
  | 'command_center'
  | 'dashboard'
  | 'leads'
  | 'import_leads'
  | 'lead_lists'
  | 'lead_management'
  | 'lead_intelligence'
  | 'ai_analysis'
  | 'call_intelligence'
  | 'lead_scoring'
  | 'opportunities'
  | 'pipeline'
  | 'audits_proposals'
  | 'follow_ups'
  | 'email_outreach'
  | 'sms'
  | 'calls'
  | 'analytics'
  | 'revenue'
  | 'agency_settings'
  | 'integrations'
  | 'billing'
  | 'onboarding'
  | 'team'
  | 'migrations'
  | 'security_compliance'
  | 'ai_workforce'
  | 'ai_approvals'
  | 'client_portal'
  | 'help_support';

interface SidebarProps {
  currentTab: NavigationItem;
  onNavigate: (tab: NavigationItem) => void;
  onOpenImport?: () => void;
  leadsCount: number;
  hotCount: number;
  draftsCount?: number;
  smsCount?: number;
  callsCount?: number;
  followUpsCount?: number;
  approvalsCount?: number;
  currentUserRole?: string;
  /** MCA-056: on narrow viewports the rail becomes a drawer. */
  mobileOpen?: boolean;
  onMobileClose?: () => void;
}

/**
 * Sidebar — Stitch "MainSidebar" (w-64 rail, unified-shell navigation anchor).
 *
 * Markup, spacing, badges and active-state styling mirror the Stitch
 * Executive Command Dashboard export. All routes / role gates are preserved.
 * The Client Portal module stays isolated from this shell (white-label integrity).
 */

/* ── Badge presets (verbatim from the Stitch markup) ───────────────────── */
const badge = {
  count: 'text-[11px] font-mono bg-slate-800 text-slate-300 px-1.5 rounded',
  countMuted: 'text-[11px] font-mono bg-slate-800 text-slate-400 px-1.5 rounded',
  phaseBlue: 'text-[11px] font-mono bg-blue-900/40 text-blue-400 px-1.5 py-0.5 rounded border border-blue-800/50',
  csv: 'text-[11px] font-mono text-cyan-400 bg-cyan-950/60 px-1 rounded',
  agents: 'text-[11px] font-mono bg-purple-900/50 text-purple-300 px-1.5 rounded',
  whiteLabel: 'font-mono border border-slate-700 text-slate-400 px-1 rounded text-[11px]',
  phaseAmber: 'text-[11px] font-mono bg-amber-950/60 text-amber-400 px-1.5 rounded border border-amber-900/40',
  indigo: 'text-[11px] font-mono bg-indigo-950 text-indigo-300 px-1.5 rounded border border-indigo-800/40',
  purple: 'text-[11px] font-mono bg-purple-950 text-purple-300 px-1.5 rounded',
  hot: 'text-[11px] font-mono bg-amber-500/20 text-amber-400 px-1.5 rounded border border-amber-500/30',
  live: 'text-[11px] font-mono bg-mca-neonGreen/10 text-mca-neonGreen px-1 rounded',
  cyan: 'text-[11px] font-mono bg-cyan-950 text-cyan-300 px-1.5 rounded',
  blue: 'text-[11px] font-mono bg-blue-950 text-blue-300 px-1.5 rounded',
  amber: 'text-[11px] font-mono bg-amber-950/60 text-amber-300 px-1.5 rounded border border-amber-900/40',
  approvalsPending:
    'text-[11px] font-mono bg-amber-500/20 text-amber-300 px-1.5 rounded border border-amber-500/40 animate-pulse',
} as const;

interface NavItemProps {
  id: string;
  active: boolean;
  onClick: () => void;
  icon: string; // font-awesome class (e.g. "fa-terminal")
  iconClass?: string; // colour accent for the icon
  label: React.ReactNode;
  badgeEl?: React.ReactNode;
}

const NavItem: React.FC<NavItemProps> = ({ id, active, onClick, icon, iconClass = '', label, badgeEl }) => (
  <button
    id={id}
    onClick={onClick}
    aria-current={active ? 'page' : undefined}
    className={`w-full min-h-[44px] md:min-h-0 text-left flex items-center justify-between px-2.5 py-1.5 rounded-md transition ${
      active
        ? 'bg-gradient-to-r from-mca-neonGreen/10 to-transparent text-mca-neonGreen border-l-2 border-mca-neonGreen font-semibold shadow-glass'
        : 'text-slate-400 hover:text-white hover:bg-mca-hover'
    }`}
  >
    <span className="flex items-center gap-2 min-w-0">
      <i aria-hidden="true" className={`fa-solid ${icon} w-4 text-center shrink-0 ${active ? '' : iconClass}`}></i>
      <span className="truncate">{label}</span>
    </span>
    {badgeEl ? badgeEl : active ? <i aria-hidden="true" className="fa-solid fa-circle text-[6px] animate-pulse"></i> : null}
  </button>
);

const GroupHeader: React.FC<{ title: string; tag?: React.ReactNode }> = ({ title, tag }) => (
  <div className="px-2 mb-1.5 text-[10px] font-mono uppercase tracking-wider text-slate-500 font-semibold flex items-center justify-between">
    <span>{title}</span>
    {tag}
  </div>
);

export const Sidebar: React.FC<SidebarProps> = ({
  currentTab,
  onNavigate,
  leadsCount,
  hotCount,
  draftsCount = 0,
  smsCount = 0,
  callsCount = 0,
  followUpsCount = 0,
  approvalsCount = 0,
  currentUserRole,
  mobileOpen = false,
  onMobileClose,
}) => {
  const normalizedRole = normalizeAppRole(currentUserRole || '') || (currentUserRole as AppRole);
  const canAccessTeam = canAccess(normalizedRole as AppRole, 'TeamManagement', 'READ');
  const isSalesRep = ['SDR', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST'].includes(normalizedRole as string);

  const is = (t: NavigationItem) => currentTab === t;
  const go = (t: NavigationItem) => () => onNavigate(t);

  return (
    <>
      {/* Mobile drawer scrim (MCA-056) */}
      {mobileOpen && (
        <button
          type="button"
          aria-label="Close navigation menu"
          onClick={onMobileClose}
          className="fixed inset-0 z-30 bg-black/70 md:hidden"
        />
      )}
      <aside
        id="mca-sidebar"
        aria-label="Primary"
        onKeyDown={(event) => {
          if (event.key === 'Escape') onMobileClose?.();
        }}
        className={`w-64 max-w-[85vw] h-[100dvh] bg-mca-surface border-r border-mca-border flex flex-col flex-shrink-0 z-40 select-none max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:shadow-2xl max-md:transition-transform ${
          mobileOpen ? 'max-md:translate-x-0' : 'max-md:-translate-x-full max-md:invisible'
        }`}
        data-purpose="sidebar-navigation"
      >
      {/* Sidebar Branding Header */}
      <div className="h-16 border-b border-mca-border flex items-center px-4 gap-3 bg-mca-void/50 shrink-0">
        <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-cyan-500 to-mca-neonGreen flex items-center justify-center font-mono font-bold text-black shadow-neon-green">
          MCA
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-xs font-bold text-white tracking-widest uppercase">Lead Agency Suite</div>
          <div className="text-[10px] font-mono text-mca-neonGreen flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-mca-neonGreen animate-pulse"></span>
            SWARM ONLINE v5.4
          </div>
        </div>
        <button
          type="button"
          onClick={onMobileClose}
          aria-label="Close navigation menu"
          className="mca-touch flex items-center justify-center rounded-lg text-slate-300 hover:text-white md:hidden"
        >
          <i aria-hidden="true" className="fa-solid fa-xmark text-base"></i>
        </button>
      </div>

      {/* Navigation Directory */}
      <div className="flex-1 overflow-y-auto px-3 py-4 space-y-5 text-xs">
        {/* Group: Workspace */}
        <div>
          <GroupHeader
            title="Workspace"
            tag={<span className="text-[11px] bg-slate-800 text-slate-400 px-1 rounded">HUD</span>}
          />
          <nav aria-label="Workspace" className="space-y-0.5">
            {!isSalesRep && (
              <NavItem
                id="nav-command-center"
                active={is('command_center')}
                onClick={go('command_center')}
                icon="fa-terminal"
                label="Command Center"
              />
            )}
            {!isSalesRep && (
              <NavItem
                id="nav-dashboard"
                active={is('dashboard')}
                onClick={go('dashboard')}
                icon="fa-gauge-high"
                label="Dashboard"
              />
            )}
            <NavItem
              id="nav-leads"
              active={is('leads')}
              onClick={go('leads')}
              icon="fa-user-plus"
              label="Leads"
              badgeEl={<span className={badge.count}>{leadsCount}</span>}
            />
            <NavItem
              id="nav-import-leads"
              active={is('import_leads')}
              onClick={go('import_leads')}
              icon="fa-file-import"
              label="Import Leads"
            />
            <NavItem
              id="nav-lead-management"
              active={is('lead_management')}
              onClick={go('lead_management')}
              icon="fa-sliders"
              label="Lead Management"
            />
            <NavItem
              id="nav-lead-lists"
              active={is('lead_lists')}
              onClick={go('lead_lists')}
              icon="fa-list-check"
              label="Lead Lists"
            />
          </nav>
        </div>

        {/* Group: AI Workforce */}
        <div>
          <GroupHeader
            title="AI Workforce"
          />
          <nav aria-label="AI Workforce" className="space-y-0.5">
            {!isSalesRep && (
              <NavItem
                id="nav-ai-workforce"
                active={is('ai_workforce')}
                onClick={go('ai_workforce')}
                icon="fa-microchip"
                iconClass="text-purple-400"
                label="Agency AI Workforce"
                badgeEl={<span className={badge.agents}>{leadsCount > 0 ? 7 : 0} Agents</span>}
              />
            )}
            <NavItem
              id="nav-ai-approvals"
              active={is('ai_approvals')}
              onClick={go('ai_approvals')}
              icon="fa-shield-halved"
              label="Approval Center"
              badgeEl={
                <span className={approvalsCount > 0 ? badge.approvalsPending : badge.countMuted}>
                  {approvalsCount}
                </span>
              }
            />
          </nav>
        </div>

        {/* Group: Client Experience */}
        <div>
          <GroupHeader
            title="Client Experience"
          />
          <nav aria-label="Client Experience" className="space-y-0.5">
            <NavItem
              id="nav-client-portal"
              active={is('client_portal')}
              onClick={go('client_portal')}
              icon="fa-window-maximize"
              iconClass="text-cyan-400"
              label="Client Portal"
            />
            <NavItem
              id="nav-audits-proposals"
              active={is('audits_proposals')}
              onClick={go('audits_proposals')}
              icon="fa-file-signature"
              label="Audits & Proposals"
            />
          </nav>
        </div>

        {/* Group: Intelligence */}
        <div>
          <GroupHeader title="Intelligence" />
          <nav aria-label="Intelligence" className="space-y-0.5">
            <NavItem
              id="nav-lead-intelligence"
              active={is('lead_intelligence')}
              onClick={go('lead_intelligence')}
              icon="fa-brain"
              iconClass="text-indigo-400"
              label="Lead Intel & Scoring"
            />
            <NavItem
              id="nav-ai-analysis"
              active={is('ai_analysis')}
              onClick={go('ai_analysis')}
              icon="fa-chart-pie"
              label="AI Lead Analysis"
            />
            <NavItem
              id="nav-call-intelligence"
              active={is('call_intelligence')}
              onClick={go('call_intelligence')}
              icon="fa-headset"
              iconClass="text-purple-400"
              label="Call Intel & Objections"
            />
            <NavItem
              id="nav-lead-scoring"
              active={is('lead_scoring')}
              onClick={go('lead_scoring')}
              icon="fa-ranking-star"
              iconClass="text-amber-400"
              label="Lead Scoring"
            />
            <NavItem
              id="nav-opportunities"
              active={is('opportunities')}
              onClick={go('opportunities')}
              icon="fa-fire"
              iconClass="text-amber-500"
              label="Opportunities"
              badgeEl={<span className={badge.hot}>{hotCount} Hot</span>}
            />
          </nav>
        </div>

        {/* Group: Outreach & Ops */}
        <div>
          <GroupHeader title="Outreach & Ops" />
          <nav aria-label="Outreach & Ops" className="space-y-0.5">
            <NavItem
              id="nav-calls"
              active={is('calls')}
              onClick={go('calls')}
              icon="fa-phone-volume"
              iconClass="text-mca-neonGreen"
              label="MCA Dialer LIVE"
              badgeEl={callsCount > 0 ? <span className={badge.live}>{callsCount}</span> : undefined}
            />
            <NavItem
              id="nav-sms-outreach"
              active={is('sms')}
              onClick={go('sms')}
              icon="fa-comments"
              label="SMS Swarm"
              badgeEl={smsCount > 0 ? <span className={badge.cyan}>{smsCount}</span> : undefined}
            />
            <NavItem
              id="nav-email-outreach"
              active={is('email_outreach')}
              onClick={go('email_outreach')}
              icon="fa-envelope"
              label="Email Outreach"
              badgeEl={draftsCount > 0 ? <span className={badge.blue}>{draftsCount}</span> : undefined}
            />
            <NavItem
              id="nav-pipeline"
              active={is('pipeline')}
              onClick={go('pipeline')}
              icon="fa-table-columns"
              iconClass="text-blue-400"
              label="Pipeline / Kanban"
            />
            <NavItem
              id="nav-followups"
              active={is('follow_ups')}
              onClick={go('follow_ups')}
              icon="fa-clock"
              iconClass="text-amber-400"
              label="Follow-Up Queue"
              badgeEl={followUpsCount > 0 ? <span className={badge.amber}>{followUpsCount}</span> : undefined}
            />
          </nav>
        </div>

        {/* Group: Reporting */}
        <div>
          <GroupHeader title="Reporting" />
          <nav aria-label="Reporting" className="space-y-0.5">
            {!isSalesRep && (
              <NavItem
                id="nav-analytics"
                active={is('analytics')}
                onClick={go('analytics')}
                icon="fa-chart-column"
                iconClass="text-emerald-400"
                label="Analytics"
              />
            )}
            <NavItem
              id="nav-revenue"
              active={is('revenue')}
              onClick={go('revenue')}
              icon="fa-dollar-sign"
              iconClass="text-emerald-300"
              label="Revenue Forecast"
            />
          </nav>
        </div>

        {/* Group: Settings */}
        <div>
          <GroupHeader title="Settings" />
          <nav aria-label="Settings" className="space-y-0.5">
            {!isSalesRep && (
              <NavItem
                id="nav-agency-settings"
                active={is('agency_settings')}
                onClick={go('agency_settings')}
                icon="fa-gear"
                label="Agency Settings"
              />
            )}
            {!isSalesRep && (
              <NavItem
                id="nav-integrations"
                active={is('integrations')}
                onClick={go('integrations')}
                icon="fa-puzzle-piece"
                label="Integrations"
              />
            )}
            <NavItem
              id="nav-onboarding"
              active={is('onboarding')}
              onClick={go('onboarding')}
              icon="fa-rocket"
              label="Getting Started"
            />
            {!isSalesRep && (
              <NavItem
                id="nav-billing"
                active={is('billing')}
                onClick={go('billing')}
                icon="fa-credit-card"
                label="Billing & Usage"
              />
            )}
            {canAccessTeam && (
              <NavItem
                id="nav-team"
                active={is('team')}
                onClick={go('team')}
                icon="fa-user-group"
                label="Team"
              />
            )}
            <NavItem
              id="nav-help-support"
              active={is('help_support')}
              onClick={go('help_support')}
              icon="fa-circle-question"
              iconClass="text-cyan-400"
              label="Help & Support"
            />
            <NavItem
              id="nav-security-compliance"
              active={is('security_compliance')}
              onClick={go('security_compliance')}
              icon="fa-shield-halved"
              iconClass="text-emerald-400"
              label="Security & Compliance"
            />
            {normalizedRole === 'AGENCY_DIRECTOR' && (
              <NavItem
                id="nav-migrations"
                active={is('migrations')}
                onClick={go('migrations')}
                icon="fa-database"
                label="Database Migrations"
              />
            )}
          </nav>
        </div>
      </div>

      {/* Sidebar Bottom Telemetry Widget */}
      <div className="p-3 border-t border-mca-border bg-mca-void/60 text-[11px] shrink-0">
        <button
          type="button"
          onClick={() => onNavigate('ai_workforce')}
          aria-label="Open Sophia and AI Workforce"
          className="w-full min-h-[44px] p-2.5 rounded-lg bg-mca-card border border-white/5 flex items-center justify-between text-left hover:border-white/15 transition"
        >
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-md bg-purple-950 border border-purple-800/40 flex items-center justify-center text-purple-300 font-mono text-[10px] font-bold">
              AI
            </div>
            <div>
              <div className="font-bold text-white leading-none">Sophia &amp; Workforce</div>
              <div className="text-[11px] text-mca-neonGreen font-mono mt-0.5">Phase 4A Multi-Agent Ready</div>
            </div>
          </div>
          <span aria-hidden="true" className="text-slate-400">
            <i className="fa-solid fa-chevron-right text-xs"></i>
          </span>
        </button>
      </div>
      </aside>
    </>
  );
};
