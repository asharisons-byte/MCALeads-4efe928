import React from 'react';
import { Lead } from '../types';
import { computeRevenueMetrics, ACTIVE_PIPELINE_STAGES } from '../services/metricDefinitions';
import { LeadCountProps, serverTotalLeads, serverStageCount, serverStageSum, loadedPageLabel } from '../services/leadCounts';

/**
 * Dedicated pages for routes that previously aliased silently to Leads
 * (Sprint 1 batch 4, MCA-025). Each shows only real lead data with an
 * honest empty state — no fabricated rows or metrics.
 */

const panel = 'p-5 rounded-2xl bg-[#0d121f] border border-slate-800 space-y-4';
const statCard = 'p-4 rounded-xl bg-slate-900/80 border border-slate-800';

function EmptyState({ message }: { message: string }) {
  return (
    <div className="p-8 rounded-xl border border-dashed border-slate-700 text-center text-xs text-slate-400">
      {message}
    </div>
  );
}

function LeadRows({
  leads,
  onSelectLead,
  right,
}: {
  leads: Lead[];
  onSelectLead: (lead: Lead) => void;
  right: (lead: Lead) => string;
}) {
  return (
    <div className="divide-y divide-slate-800/60">
      {leads.map((lead) => (
        <button
          key={lead.lead_id}
          onClick={() => onSelectLead(lead)}
          className="w-full py-2.5 flex items-center justify-between gap-4 text-left hover:bg-slate-800/40 px-2 rounded"
        >
          <span className="min-w-0">
            <span className="block text-xs font-semibold text-white truncate">{lead.business_name}</span>
            <span className="block text-[11px] text-slate-400 truncate">
              {[lead.city, lead.state].filter(Boolean).join(', ') || 'Location not recorded'} · {lead.pipeline_stage}
            </span>
          </span>
          <span className="text-xs font-mono text-emerald-400 whitespace-nowrap">{right(lead)}</span>
        </button>
      ))}
    </div>
  );
}

export const ImportLeadsView: React.FC<{
  leads: Lead[];
  onOpenImport: () => void;
  onNavigateToLeads: () => void;
} & LeadCountProps> = ({ leads, onOpenImport, onNavigateToLeads, totalAll, stageCounts }) => (
  <div className="p-6 space-y-6 max-w-5xl mx-auto">
    <div>
      <h1 className="text-xl font-bold text-white">Import Leads</h1>
      <p className="text-xs text-slate-400 mt-1">
        Bring new prospects into your organisation. Imports are deduplicated and consent/opt-out checked.
      </p>
    </div>
    <div className={panel}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className={statCard}>
          <div className="text-xs text-slate-400">Leads currently in CRM</div>
          <div className="text-2xl font-extrabold text-white font-mono mt-1">{serverTotalLeads({ totalAll, stageCounts }, leads.length).toLocaleString()}</div>
        </div>
        <div className={statCard}>
          <div className="text-xs text-slate-400">New Lead stage</div>
          <div className="text-2xl font-extrabold text-white font-mono mt-1">
            {serverStageCount({ totalAll, stageCounts }, 'New Lead', leads.filter((l) => l.pipeline_stage === 'New Lead').length).toLocaleString()}
          </div>
        </div>
      </div>
      <div className="flex gap-3">
        <button
          onClick={onOpenImport}
          className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white"
        >
          Start import
        </button>
        <button
          onClick={onNavigateToLeads}
          className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-200"
        >
          View leads
        </button>
      </div>
      {serverTotalLeads({ totalAll, stageCounts }, leads.length) === 0 && (
        <EmptyState message="No leads yet. Import a CSV/Excel list to get started — nothing is pre-loaded." />
      )}
    </div>
  </div>
);

export const AIAnalysisView: React.FC<{
  leads: Lead[];
  onSelectLead: (lead: Lead) => void;
} & LeadCountProps> = ({ leads, onSelectLead, totalAll, stageCounts }) => {
  const analysed = leads.filter((l) => l.ai_enrichment || (l.audit_count || 0) > 0);
  const pending = leads.filter((l) => !l.ai_enrichment && !(l.audit_count || 0));
  return (
    <div className="p-6 space-y-6 max-w-5xl mx-auto">
      <div>
        <h1 className="text-xl font-bold text-white">AI Analysis</h1>
        <p className="text-xs text-slate-400 mt-1">
          Leads with completed AI enrichment or audits, from real CRM records only.{loadedPageLabel({ totalAll, stageCounts }, leads.length) ? ` Counts from ${loadedPageLabel({ totalAll, stageCounts }, leads.length)}.` : ''}
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className={statCard}>
          <div className="text-xs text-slate-400">Analysed</div>
          <div className="text-2xl font-extrabold text-white font-mono mt-1">{analysed.length}</div>
        </div>
        <div className={statCard}>
          <div className="text-xs text-slate-400">Awaiting analysis</div>
          <div className="text-2xl font-extrabold text-white font-mono mt-1">{pending.length}</div>
        </div>
        <div className={statCard}>
          <div className="text-xs text-slate-400">Coverage</div>
          <div className="text-2xl font-extrabold text-white font-mono mt-1">
            {leads.length > 0 ? Math.round((analysed.length / leads.length) * 100) : 0}%
          </div>
        </div>
      </div>
      <div className={panel}>
        <h2 className="text-sm font-bold text-white">Recently analysed leads</h2>
        {analysed.length === 0 ? (
          <EmptyState message="No AI analysis has been run yet. Run enrichment from a lead or the Leads page — results will appear here." />
        ) : (
          <LeadRows
            leads={analysed.slice(0, 25)}
            onSelectLead={onSelectLead}
            right={(l) => (l.ai_enrichment ? 'Enriched' : `${l.audit_count} audit(s)`)}
          />
        )}
      </div>
    </div>
  );
};

export const LeadScoringView: React.FC<{
  leads: Lead[];
  onSelectLead: (lead: Lead) => void;
} & LeadCountProps> = ({ leads, onSelectLead, totalAll, stageCounts }) => {
  const bands = [
    { label: '88–100 (Hot)', count: leads.filter((l) => l.lead_score >= 88).length },
    { label: '70–87', count: leads.filter((l) => l.lead_score >= 70 && l.lead_score < 88).length },
    { label: '50–69', count: leads.filter((l) => l.lead_score >= 50 && l.lead_score < 70).length },
    { label: 'Below 50', count: leads.filter((l) => l.lead_score < 50).length },
  ];
  const top = [...leads].sort((a, b) => b.lead_score - a.lead_score).slice(0, 25);
  return (
    <div className="p-6 space-y-6 max-w-5xl mx-auto">
      <div>
        <h1 className="text-xl font-bold text-white">Lead Scoring</h1>
        <p className="text-xs text-slate-400 mt-1">Score distribution across your real leads.{loadedPageLabel({ totalAll, stageCounts }, leads.length) ? ` Bands from ${loadedPageLabel({ totalAll, stageCounts }, leads.length)}.` : ''}</p>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        {bands.map((b) => (
          <div key={b.label} className={statCard}>
            <div className="text-xs text-slate-400">{b.label}</div>
            <div className="text-2xl font-extrabold text-white font-mono mt-1">{b.count}</div>
          </div>
        ))}
      </div>
      <div className={panel}>
        <h2 className="text-sm font-bold text-white">Highest-scored leads</h2>
        {top.length === 0 ? (
          <EmptyState message="No leads to score yet. Import leads and scores will appear here." />
        ) : (
          <LeadRows leads={top} onSelectLead={onSelectLead} right={(l) => `${l.lead_score}/100`} />
        )}
      </div>
    </div>
  );
};

export const OpportunitiesView: React.FC<{
  leads: Lead[];
  onSelectLead: (lead: Lead) => void;
  onNavigateToPipeline: () => void;
} & LeadCountProps> = ({ leads, onSelectLead, onNavigateToPipeline, totalAll, stageCounts }) => {
  const revenue = computeRevenueMetrics(leads);
  const opportunities = leads
    .filter((l) => ACTIVE_PIPELINE_STAGES.includes(l.pipeline_stage))
    .sort((a, b) => (b.estimated_retainer || 0) - (a.estimated_retainer || 0));
  return (
    <div className="p-6 space-y-6 max-w-5xl mx-auto">
      <div>
        <h1 className="text-xl font-bold text-white">Opportunities</h1>
        <p className="text-xs text-slate-400 mt-1">
          Active pipeline deals (Contacted, Audit Sent, Proposal Sent) — same definitions as every dashboard.
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className={statCard}>
          <div className="text-xs text-slate-400">Active opportunities</div>
          <div className="text-2xl font-extrabold text-white font-mono mt-1">{serverStageSum({ totalAll, stageCounts }, ACTIVE_PIPELINE_STAGES, revenue.activeOpportunities).toLocaleString()}</div>
        </div>
        <div className={statCard}>
          <div className="text-xs text-slate-400">Pipeline MRR (estimated)</div>
          <div className="text-2xl font-extrabold text-emerald-400 font-mono mt-1">
            ${revenue.pipelineMrr.toLocaleString()}/mo
          </div>
        </div>
        <div className={statCard}>
          <div className="text-xs text-slate-400">Won MRR (confirmed)</div>
          <div className="text-2xl font-extrabold text-emerald-400 font-mono mt-1">
            ${revenue.wonMrr.toLocaleString()}/mo
          </div>
        </div>
      </div>
      <div className={panel}>
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-white">Active deals by estimated retainer</h2>
          <button onClick={onNavigateToPipeline} className="text-xs text-indigo-400 hover:text-indigo-300 font-semibold">
            Open pipeline
          </button>
        </div>
        {opportunities.length === 0 ? (
          <EmptyState message="No active opportunities yet. Move a lead to Contacted, Audit Sent, or Proposal Sent and it will appear here." />
        ) : (
          <LeadRows
            leads={opportunities.slice(0, 25)}
            onSelectLead={onSelectLead}
            right={(l) => `$${(l.estimated_retainer || 0).toLocaleString()}/mo est.`}
          />
        )}
      </div>
    </div>
  );
};
