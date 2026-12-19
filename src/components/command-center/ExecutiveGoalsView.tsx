import React, { useState } from 'react';
import {
  Target,
  TrendingUp,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Edit2,
  Save,
  X,
  Sparkles,
  Award,
} from 'lucide-react';
import { AgencyGoal } from '../../types';
import {
  getAgencyGoals,
  saveAgencyGoal,
  calculateFollowUpCompliance,
} from '../../services/executiveIntelligenceService';
import { FollowUpTask } from '../../types';

interface ExecutiveGoalsViewProps {
  followUps: FollowUpTask[];
}

export const ExecutiveGoalsView: React.FC<ExecutiveGoalsViewProps> = ({ followUps }) => {
  const [goals, setGoals] = useState<AgencyGoal[]>(getAgencyGoals());
  const [editingGoalId, setEditingGoalId] = useState<string | null>(null);
  const [editTargetValue, setEditTargetValue] = useState<number>(0);

  const compliance = calculateFollowUpCompliance(followUps);

  const handleStartEdit = (goal: AgencyGoal) => {
    setEditingGoalId(goal.goal_id);
    setEditTargetValue(goal.target_value);
  };

  const handleSaveEdit = (goal: AgencyGoal) => {
    const updated = saveAgencyGoal({
      ...goal,
      target_value: editTargetValue,
      progress_pct: editTargetValue > 0 ? Math.round((goal.current_value / editTargetValue) * 100) : 0,
    });
    setGoals([...updated]);
    setEditingGoalId(null);
  };

  return (
    <div className="space-y-6">
      {/* 1. AGENCY GOALS & TARGET PACING */}
      <div className="bg-mca-card rounded-xl p-6 border border-white/10">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-white/5">
          <div>
            <div className="flex items-center gap-2">
              <Target className="w-5 h-5 text-indigo-400" />
              <h3 className="text-base font-black text-white">Agency Milestones & Goal Pacing</h3>
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              Live tracking against Q3/Q4 executive benchmarks with Sophia pacing forecasts
            </p>
          </div>
          <span className="text-xs font-bold text-emerald-400 bg-emerald-950/50 px-3 py-1 rounded-full">
            Autonomous Pacing Engine
          </span>
        </div>

        <div className="mt-6 grid grid-cols-1 md:grid-cols-2 gap-4">
          {goals.map((goal) => {
            const isEditing = editingGoalId === goal.goal_id;
            const timeframe = goal.timeframe || goal.period;
            const pacingStatus = goal.pacing_status || goal.status;
            const metricUnit = goal.metric_unit || goal.unit || '';
            const progressPct =
              goal.progress_pct ??
              (goal.target_value > 0 ? Math.round((goal.current_value / goal.target_value) * 100) : 0);
            return (
              <div
                key={goal.goal_id}
                className="p-5 rounded-xl border border-white/10 bg-mca-card space-y-3"
              >
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-400">
                      {timeframe} Goal
                    </span>
                    <h4 className="text-sm font-bold text-white">{goal.title}</h4>
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                      pacingStatus === 'Ahead' || pacingStatus === 'Achieved'
                        ? 'bg-emerald-950 text-emerald-300'
                        : pacingStatus === 'On Track'
                        ? 'bg-blue-950 text-blue-300'
                        : 'bg-amber-950 text-amber-300'
                    }`}
                  >
                    {pacingStatus}
                  </span>
                </div>

                {/* Values & Progress */}
                <div className="space-y-1.5">
                  <div className="flex justify-between items-baseline text-xs">
                    <span className="text-slate-400 font-medium">Current:</span>
                    <div className="flex items-center gap-2">
                      <span className="text-base font-black text-white">
                        {metricUnit === '$'
                          ? `$${goal.current_value.toLocaleString()}`
                          : `${goal.current_value} ${metricUnit}`}
                      </span>
                      <span className="text-slate-500">/</span>
                      {isEditing ? (
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            value={editTargetValue}
                            onChange={(e) => setEditTargetValue(Number(e.target.value))}
                            className="w-20 px-2 py-0.5 rounded border border-indigo-400 text-xs text-right font-bold"
                           aria-label="Edit target value"/>
                          <button
                            onClick={() => handleSaveEdit(goal)}
                            className="p-1 rounded bg-emerald-600 text-white hover:bg-emerald-700"
                           aria-label="Save">
                            <Save className="w-3 h-3" />
                          </button>
                          <button
                            onClick={() => setEditingGoalId(null)}
                            className="p-1 rounded bg-slate-700 text-slate-300 hover:bg-slate-600"
                           aria-label="Close">
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => handleStartEdit(goal)}
                          className="text-slate-400 font-bold hover:text-indigo-400 flex items-center gap-1 group"
                        >
                          <span>
                            {metricUnit === '$'
                              ? `$${goal.target_value.toLocaleString()}`
                              : `${goal.target_value} ${metricUnit}`}
                          </span>
                          <Edit2 className="w-3 h-3 opacity-0 group-hover:opacity-100 transition-opacity" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Progress Bar */}
                  <div className="w-full bg-mca-hover rounded-full h-2 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-500 ${
                        progressPct >= 90
                          ? 'bg-emerald-500'
                          : progressPct >= 60
                          ? 'bg-blue-600'
                          : 'bg-amber-500'
                      }`}
                      style={{ width: `${Math.min(100, progressPct)}%` }}
                    />
                  </div>
                  <div className="text-right text-[10px] text-slate-500 font-semibold">
                    {progressPct}% Accomplished
                  </div>
                </div>

                {/* Sophia Recommendation */}
                <div className="p-2.5 rounded-xl bg-mca-void/40 border border-white/5 text-[11px] text-slate-300 space-y-1">
                  <div className="flex items-center gap-1 font-bold text-indigo-300 text-[10px]">
                    <Sparkles className="w-3 h-3" /> Sophia Guidance:
                  </div>
                  <p className="leading-relaxed">{goal.sophia_recommendation}</p>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 2. FOLLOW-UP COMPLIANCE & TEAM DISCIPLINE */}
      <div className="bg-mca-card rounded-xl p-6 border border-white/10">
        <div className="flex items-center justify-between pb-4 border-b border-white/5">
          <div>
            <h3 className="text-base font-black text-white">Follow-Up Compliance & Sales Pacing</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Ensuring no Oregon contractor lead falls through the cracks
            </p>
          </div>
          <span className="text-xs font-bold text-emerald-400 bg-emerald-950/50 px-3 py-1 rounded-full">
            {compliance.compliance_rate}% Compliance Rate
          </span>
        </div>

        <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
          <div className="p-3 bg-mca-void/40 rounded-xl border border-white/10">
            <span className="text-[10px] text-slate-400 uppercase font-bold">Total Tasks</span>
            <div className="text-2xl font-black text-white mt-1">{compliance.total_tasks}</div>
            <span className="text-[10px] text-slate-500">Scheduled in CRM</span>
          </div>

          <div className="p-3 bg-mca-void/40 rounded-xl border border-white/10">
            <span className="text-[10px] text-slate-400 uppercase font-bold">Completed On Time</span>
            <div className="text-2xl font-black text-emerald-400 mt-1">{compliance.completed_on_time}</div>
            <span className="text-[10px] text-emerald-400 font-semibold">{compliance.compliance_rate}% Compliance</span>
          </div>

          <div className="p-3 bg-mca-void/40 rounded-xl border border-white/10">
            <span className="text-[10px] text-slate-400 uppercase font-bold">Overdue Follow-Ups</span>
            <div className="text-2xl font-black text-rose-400 mt-1">{compliance.overdue_count}</div>
            <span className="text-[10px] text-rose-400 font-semibold">Immediate Priority</span>
          </div>

          <div className="p-3 bg-mca-void/40 rounded-xl border border-white/10">
            <span className="text-[10px] text-slate-400 uppercase font-bold">Avg Response Time</span>
            <div className="text-2xl font-black text-indigo-400 mt-1">{compliance.average_response_time}</div>
            <span className="text-[10px] text-indigo-400 font-semibold">Under 4h target</span>
          </div>
        </div>
      </div>
    </div>
  );
};
