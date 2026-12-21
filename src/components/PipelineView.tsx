import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Lead, PipelineStage } from '../types';
import { Flame, GripVertical } from 'lucide-react';
import { getLeadsPage } from '../services/leadService';

interface PipelineViewProps {
  leads: Lead[];
  stageCounts?: Record<string, number>;
  onSelectLead: (lead: Lead, listContext?: Lead[]) => void;
  onUpdateStage: (leadId: string, stage: PipelineStage) => void;
}

const STAGES: PipelineStage[] = [
  'New Lead',
  'Contacted',
  'Audit Sent',
  'Proposal Sent',
  'Won',
  'Retainer',
];

export const PipelineView: React.FC<PipelineViewProps> = ({
  leads,
  stageCounts,
  onSelectLead,
  onUpdateStage,
}) => {
  const [draggedLeadId, setDraggedLeadId] = useState<string | null>(null);
  const [dragSourceStage, setDragSourceStage] = useState<PipelineStage | null>(null);
  const [dragOverStage, setDragOverStage] = useState<PipelineStage | null>(null);
  const [recentlyMovedLeadId, setRecentlyMovedLeadId] = useState<string | null>(null);
  const [serverStageLeads, setServerStageLeads] = useState<Record<string, Lead[]>>({});
  const [serverStageCounts, setServerStageCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const entries = await Promise.all(STAGES.map(async (stage) => {
        try { const r = await getLeadsPage({ page: 1, pageSize: 100, status: stage }); return [stage, r] as const; }
        catch { return [stage, null] as const; }
      }));
      if (cancelled) return;
      const byStage: Record<string, Lead[]> = {}; let counts: Record<string, number> = {};
      for (const [stage, r] of entries) { if (r) { byStage[stage] = r.leads; if (Object.keys(r.stageCounts||{}).length) counts = r.stageCounts; } }
      setServerStageLeads(byStage); if (Object.keys(counts).length) setServerStageCounts(counts);
    })();
    return () => { cancelled = true; };
  }, []);
  const settleTimerRef = useRef<number | null>(null);
  const dragFrameRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
      if (dragFrameRef.current !== null) window.cancelAnimationFrame(dragFrameRef.current);
    };
  }, []);

  const resetDragState = useCallback(() => {
    if (dragFrameRef.current !== null) {
      window.cancelAnimationFrame(dragFrameRef.current);
      dragFrameRef.current = null;
    }
    setDraggedLeadId(null);
    setDragSourceStage(null);
    setDragOverStage(null);
  }, []);

  const triggerSettleFeedback = useCallback((leadId: string) => {
    setRecentlyMovedLeadId(leadId);
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
    }
    settleTimerRef.current = window.setTimeout(() => {
      setRecentlyMovedLeadId(null);
      settleTimerRef.current = null;
    }, 650);
  }, []);

  const handleCardDragStart = useCallback(
    (e: React.DragEvent<HTMLDivElement>, lead: Lead, stage: PipelineStage) => {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', lead.lead_id);
      if (dragFrameRef.current !== null) {
        window.cancelAnimationFrame(dragFrameRef.current);
      }
      // Defer visual source-card dim/tilt by one animation frame so the native drag ghost captures crisp full-opacity UI
      dragFrameRef.current = window.requestAnimationFrame(() => {
        dragFrameRef.current = null;
        setDraggedLeadId(lead.lead_id);
        setDragSourceStage(stage);
      });
    },
    []
  );

  const handleColumnDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>, stage: PipelineStage) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (dragOverStage !== stage) {
        setDragOverStage(stage);
      }
    },
    [dragOverStage]
  );

  const handleColumnDragEnter = useCallback(
    (e: React.DragEvent<HTMLDivElement>, stage: PipelineStage) => {
      e.preventDefault();
      if (dragOverStage !== stage) {
        setDragOverStage(stage);
      }
    },
    [dragOverStage]
  );

  const handleColumnDragLeave = useCallback(
    (e: React.DragEvent<HTMLDivElement>, stage: PipelineStage) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        if (dragOverStage === stage) {
          setDragOverStage(null);
        }
      }
    },
    [dragOverStage]
  );

  const handleColumnDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>, targetStage: PipelineStage) => {
      e.preventDefault();
      const leadId = e.dataTransfer.getData('text/plain') || draggedLeadId;
      const sourceStage = dragSourceStage;
      resetDragState();

      if (!leadId) return;
      const leadRecord = leads.find((l) => l.lead_id === leadId) || Object.values(serverStageLeads).flat().find((l) => l.lead_id === leadId);
      const effectiveSource = sourceStage || leadRecord?.pipeline_stage;
      if (effectiveSource === targetStage) return;

      onUpdateStage(leadId, targetStage);
      triggerSettleFeedback(leadId);
    },
    [draggedLeadId, dragSourceStage, leads, onUpdateStage, resetDragState, triggerSettleFeedback]
  );

  const handleSelectStageChange = useCallback(
    (leadId: string, nextStage: PipelineStage) => {
      onUpdateStage(leadId, nextStage);
      triggerSettleFeedback(leadId);
    },
    [onUpdateStage, triggerSettleFeedback]
  );

  return (
    <div id="mca-pipeline-kanban" className="p-8 space-y-6 max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold text-white tracking-tight">Pipeline Board</h1>
          <p className="text-xs text-slate-400 mt-1">
            Visual kanban tracking deals from initial cold import through high-ticket retainers. Drag cards between columns to advance stages.
          </p>
        </div>
      </div>

      {/* Kanban Columns Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-6 gap-4 overflow-x-auto pb-4">
        {STAGES.map((stage) => {
          const stageLeads = serverStageLeads[stage] ?? leads.filter((l) => l.pipeline_stage === stage);
          const stageTotal = stageCounts?.[stage] ?? serverStageCounts[stage] ?? stageLeads.length;
          const stageMRR = stageLeads.reduce((acc, l) => acc + (l.estimated_retainer || 0), 0);
          const isDropTarget =
            Boolean(draggedLeadId) &&
            dragOverStage === stage &&
            dragSourceStage !== stage;

          return (
            <div
              key={stage}
              onDragOver={(e) => handleColumnDragOver(e, stage)}
              onDragEnter={(e) => handleColumnDragEnter(e, stage)}
              onDragLeave={(e) => handleColumnDragLeave(e, stage)}
              onDrop={(e) => handleColumnDrop(e, stage)}
              aria-dropeffect={draggedLeadId ? 'move' : 'none'}
              className={`flex flex-col rounded-2xl min-w-[220px] max-h-[78vh] overflow-hidden transform-gpu transition-[transform,border-color,background-color,box-shadow] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none ${
                isDropTarget
                  ? 'bg-indigo-950/25 border border-indigo-400/70 shadow-[0_0_24px_-6px_rgba(99,102,241,0.4)] scale-[1.01]'
                  : 'bg-[#0c101d] border border-slate-800/80'
              }`}
            >
              {/* Column Header */}
              <div
                className={`p-3.5 border-b space-y-1 transition-colors duration-200 ${
                  isDropTarget
                    ? 'border-indigo-500/40 bg-indigo-950/40'
                    : 'border-slate-800 bg-slate-900/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-white truncate">{stage}</span>
                  <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-bold">
                    {stageTotal}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-mono tabular-nums text-emerald-400 font-semibold">
                    ${stageMRR.toLocaleString()}/mo
                  </span>
                  {isDropTarget && (
                    <span className="text-[10px] font-medium text-indigo-300">
                      Drop here
                    </span>
                  )}
                </div>
              </div>

              {/* Cards Container */}
              <div className="flex-1 overflow-y-auto p-2.5 space-y-2.5">
                {isDropTarget && (
                  <div className="px-3 py-2.5 rounded-xl border border-dashed border-indigo-400/70 bg-indigo-500/10 text-center text-[11px] font-medium text-indigo-200 transition-opacity duration-150">
                    Move to {stage}
                  </div>
                )}

                {stageLeads.length === 0 ? (
                  !isDropTarget && (
                    <div className="p-6 text-center text-[11px] text-slate-400 border border-dashed border-slate-800 rounded-xl">
                      No leads in this stage
                    </div>
                  )
                ) : (
                  stageLeads.map((lead) => {
                    const isDragging = draggedLeadId === lead.lead_id;
                    const isRecentlyMoved = recentlyMovedLeadId === lead.lead_id;

                    return (
                      <div
                        key={lead.lead_id}
                        draggable
                        onDragStart={(e) => handleCardDragStart(e, lead, stage)}
                        onDragEnd={resetDragState}
                        aria-grabbed={isDragging}
                        className={`p-3 rounded-xl border space-y-2 group cursor-grab active:cursor-grabbing select-none transform-gpu transition-[transform,opacity,border-color,box-shadow,background-color] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none ${
                          isDragging
                            ? 'opacity-40 scale-[0.97] -rotate-1 border-dashed border-indigo-400/70 bg-slate-900/60 shadow-inner'
                            : isRecentlyMoved
                            ? 'bg-emerald-950/25 border-emerald-400/70 ring-2 ring-emerald-400/40 scale-[1.02] shadow-[0_12px_26px_-8px_rgba(16,185,129,0.35)]'
                            : 'bg-slate-900/90 border-slate-800 shadow-sm hover:scale-[1.02] hover:-translate-y-0.5 hover:bg-slate-900 hover:border-indigo-400/60 hover:shadow-[0_12px_24px_-8px_rgba(99,102,241,0.28)]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-1.5">
                          <div className="flex items-start gap-1.5 min-w-0 flex-1">
                            <GripVertical
                              className="w-3.5 h-3.5 mt-0.5 text-slate-600 group-hover:text-indigo-400 transition-colors flex-shrink-0"
                              aria-hidden="true"
                            />
                            <button
                              type="button"
                              onClick={() => onSelectLead(lead, stageLeads)}
                              className="text-left font-bold text-xs text-white group-hover:text-indigo-300 transition-colors cursor-pointer line-clamp-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-indigo-400 rounded"
                            >
                              {lead.business_name}
                            </button>
                          </div>
                          {lead.is_hot_target && (
                            <Flame className="w-3.5 h-3.5 text-amber-400 fill-amber-400 flex-shrink-0" />
                          )}
                        </div>

                        <div className="text-[10px] text-slate-400 flex items-center justify-between gap-2">
                          <span className="truncate">{lead.niche}</span>
                          <span className="font-mono tabular-nums text-emerald-400 font-bold shrink-0">
                            ${(lead.estimated_retainer ?? 0).toLocaleString()}/mo
                          </span>
                        </div>

                        {/* Score & Stage Control */}
                        <div className="flex items-center justify-between pt-1 text-[10px] gap-2">
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono tabular-nums">
                            Score: {lead.lead_score}
                          </span>

                          {/* Move Stage Selector */}
                          <select
                            value={lead.pipeline_stage}
                            aria-label={`Move ${lead.business_name} to stage`}
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) =>
                              handleSelectStageChange(
                                lead.lead_id,
                                e.target.value as PipelineStage
                              )
                            }
                            className="bg-slate-800 hover:bg-slate-700/80 text-[10px] text-slate-300 rounded border border-slate-700 px-1 py-0.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-indigo-400"
                          >
                            {STAGES.map((s) => (
                              <option key={s} value={s}>
                                Move: {s}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
