import React from 'react';
import { Lead } from '../types';
import { BarChart3, TrendingUp, DollarSign, Award, Target, MapPin } from 'lucide-react';
import { APIProvider, Map, AdvancedMarker, Pin } from '@vis.gl/react-google-maps';
import { computeRevenueMetrics } from '../services/metricDefinitions';
import { LeadCountProps, serverTotalLeads, loadedPageLabel } from '../services/leadCounts';

interface AnalyticsViewProps extends LeadCountProps {
  leads: Lead[];
  mode?: 'analytics' | 'revenue';
}

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({ leads, mode = 'analytics', totalAll, stageCounts }) => {
  const loadedCount = leads.length;
  const totalLeads = serverTotalLeads({ totalAll, stageCounts }, loadedCount);
  const loadedLabel = loadedPageLabel({ totalAll, stageCounts }, loadedCount);
  const revenue = computeRevenueMetrics(leads);
  const totalMRR = revenue.potentialValue;
  const avgScore = loadedCount > 0 ? Math.round(leads.reduce((acc, l) => acc + l.lead_score, 0) / loadedCount) : 0;

  // Gaps counts
  const gapsCount: Record<string, number> = {};
  leads.forEach((l) => {
    l.gaps?.forEach((g) => {
      gapsCount[g] = (gapsCount[g] || 0) + 1;
    });
  });

  // Service distribution
  const serviceRevenue: Record<string, number> = {};
  leads
    .filter((l) => ['New Lead', 'Contacted', 'Audit Sent', 'Proposal Sent'].includes(l.pipeline_stage))
    .forEach((l) => {
    const service = l.recommended_service || 'Other Services';
    serviceRevenue[service] = (serviceRevenue[service] || 0) + (l.estimated_retainer || 0);
  });

  // Only real stored coordinates are plotted — never fabricated positions.
  const mappedLeads = leads.filter(
    (l) => typeof l.latitude === 'number' && typeof l.longitude === 'number',
  );
  const mapCenter = mappedLeads.length
    ? { lat: mappedLeads[0].latitude as number, lng: mappedLeads[0].longitude as number }
    : { lat: 39.8283, lng: -98.5795 };

  return (
    <div id="mca-analytics" className="p-8 max-w-7xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-extrabold text-white tracking-tight">{mode === 'revenue' ? 'Revenue' : 'Agency Analytics'}</h1>
        <p className="text-xs text-slate-400 mt-1">
          Market penetration insights, gap prevalence, projected retainer revenue, and geographic clustering.{loadedLabel ? ` Lead total is the server count; score/gap/revenue figures from ${loadedLabel}.` : ''}
        </p>
      </div>

      {/* Top Stat Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="p-5 rounded-2xl bg-[#0d121f] border border-slate-800 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">Potential Pipeline Value (New + Active)</div>
            <div className="text-2xl font-extrabold text-emerald-400 font-mono mt-1">
              ${totalMRR.toLocaleString()}/mo
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">Across {totalLeads.toLocaleString()} prospects{loadedLabel ? ` (value from ${loadedLabel})` : ''}</div>
          </div>
          <div className="w-10 h-10 rounded-xl bg-emerald-600/20 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
            <DollarSign className="w-5 h-5" />
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-[#0d121f] border border-slate-800 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">Average Lead Score</div>
            <div className="text-2xl font-extrabold text-purple-400 font-mono mt-1">
              {avgScore}/100
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">Targeting fit rating</div>
          </div>
          <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 flex items-center justify-center text-purple-400">
            <Award className="w-5 h-5" />
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-[#0d121f] border border-slate-800 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">Hot Target Conversion Ratio</div>
            <div className="text-2xl font-extrabold text-amber-400 font-mono mt-1">
              {loadedCount > 0
                ? Math.round((leads.filter((l) => l.is_hot_target).length / loadedCount) * 100)
                : 0}
              %
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">Scoring 88+</div>
          </div>
          <div className="w-10 h-10 rounded-xl bg-amber-600/20 border border-amber-500/30 flex items-center justify-center text-amber-400">
            <Target className="w-5 h-5" />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Identified Gaps Distribution */}
        <div className="p-6 rounded-2xl bg-[#0d121f] border border-slate-800 space-y-4">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-indigo-400" />
            <span>Prevalent Marketing Gaps</span>
          </h3>

          <div className="space-y-3">
            {Object.entries(gapsCount).map(([gap, count]) => {
              const pct = loadedCount > 0 ? Math.round((count / loadedCount) * 100) : 0;
              return (
                <div key={gap} className="space-y-1 text-xs">
                  <div className="flex justify-between text-slate-300">
                    <span>{gap}</span>
                    <span className="font-mono text-slate-400 font-bold">
                      {count} ({pct}%)
                    </span>
                  </div>
                  <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-rose-500 rounded-full"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Projected MRR by Recommended Service */}
        <div className="p-6 rounded-2xl bg-[#0d121f] border border-slate-800 space-y-4">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-emerald-400" />
            <span>Projected Monthly Retainers by Service</span>
          </h3>

          <div className="space-y-3">
            {Object.entries(serviceRevenue).map(([service, mrr]) => {
              const pct = totalMRR > 0 ? Math.round((mrr / totalMRR) * 100) : 0;
              return (
                <div key={service} className="space-y-1 text-xs">
                  <div className="flex justify-between text-slate-300">
                    <span className="truncate max-w-[280px]">{service}</span>
                    <span className="font-mono text-emerald-400 font-bold">
                      ${mrr.toLocaleString()}/mo
                    </span>
                  </div>
                  <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-emerald-500 rounded-full"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Map Visualization */}
      <div className="p-6 rounded-2xl bg-[#0d121f] border border-slate-800 space-y-4">
        <h3 className="text-sm font-bold text-white flex items-center gap-2">
          <MapPin className="w-4 h-4 text-rose-400" />
          <span>Geographic Lead Clusters</span>
        </h3>
        {mappedLeads.length === 0 ? (
          <div className="h-[200px] w-full rounded-xl border border-dashed border-slate-700 flex items-center justify-center text-xs text-slate-400 px-6 text-center">
            No lead coordinates stored yet — geographic clusters will appear once leads carry real latitude/longitude. No placeholder locations are shown.
          </div>
        ) : (
        <div className="h-[400px] w-full rounded-xl overflow-hidden border border-slate-800">
          <APIProvider apiKey={process.env.GOOGLE_MAPS_API_KEY || ''}>
            <Map defaultCenter={mapCenter} defaultZoom={7} disableDefaultUI={true}>
              {mappedLeads.map((lead) => (
                <AdvancedMarker
                  key={lead.lead_id}
                  position={{ lat: lead.latitude as number, lng: lead.longitude as number }}
                  title={lead.business_name}
                >
                  <Pin background={'#fbbf24'} glyphColor={'#000'} borderColor={'#000'} />
                </AdvancedMarker>
              ))}
            </Map>
          </APIProvider>
        </div>
        )}
      </div>
    </div>
  );
};
