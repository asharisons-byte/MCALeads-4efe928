import React, { useState } from 'react';
import {
  CheckCircle2,
  ShieldCheck,
  Key,
  ChevronDown,
  ChevronUp,
  FileCheck,
  HelpCircle,
} from 'lucide-react';
import {
  ClientOnboardingProgress,
  ClientAccessRequest,
  ClientPortalUser,
  ClientPerformanceReport,
  ClientDeliverable,
} from '../../types/clientPortal';
import { toggleOnboardingStep } from '../../services/clientPortalService';

interface ClientOnboardingViewProps {
  onboarding: ClientOnboardingProgress;
  accessRequests: ClientAccessRequest[];
  currentUser: ClientPortalUser;
  businessName: string;
  reports?: ClientPerformanceReport[];
  deliverables?: ClientDeliverable[];
  users?: ClientPortalUser[];
  onRefresh: () => void;
}

export const ClientOnboardingView: React.FC<ClientOnboardingViewProps> = ({
  onboarding,
  accessRequests,
  currentUser,
  businessName,
  reports = [],
  deliverables = [],
  users = [],
  onRefresh,
}) => {
  const [expandedAccessId, setExpandedAccessId] = useState<string | null>(null);

  // Derive real step completion from actual client portal state
  const derivedSteps = onboarding.steps.map((step) => {
    const titleLower = step.title.toLowerCase();
    let isAutoStep = false;
    let completed = step.completed;

    if (titleLower.includes('account created')) {
      isAutoStep = true;
      completed = Boolean(currentUser);
    } else if (titleLower.includes('first report published')) {
      isAutoStep = true;
      completed = reports.length > 0;
    } else if (titleLower.includes('first deliverable approved')) {
      isAutoStep = true;
      completed = deliverables.some((d) => d.status === 'Approved');
    } else if (titleLower.includes('team member added')) {
      isAutoStep = true;
      completed = users.length > 1;
    }

    return {
      ...step,
      isAutoStep,
      completed,
      action_label: completed ? 'Completed' : 'Pending',
    };
  });

  const completedStepsCount = derivedSteps.filter((s) => s.completed).length;
  const progressPct =
    derivedSteps.length > 0 ? Math.round((completedStepsCount / derivedSteps.length) * 100) : 0;

  const canModifyOnboarding =
    currentUser.role === 'Client Owner' || currentUser.role === 'Client Admin';

  const handleToggleStep = (stepId: string, isAutoStep: boolean) => {
    if (isAutoStep || !canModifyOnboarding) return;
    toggleOnboardingStep(currentUser.client_id, stepId);
    onRefresh();
  };

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-mca-card dark:bg-slate-900 p-6 rounded-xl border border-white/10 dark:border-slate-800 shadow-sm">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-indigo-950/50 text-indigo-300 border border-indigo-800/50 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-indigo-500" />
              Onboarding Command Center
            </span>
          </div>
          <h2 className="text-xl font-bold text-white">
            Client Launch & Technical Access
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Track onboarding milestones and review zero-password access delegation for {businessName}.
          </p>
        </div>

        {/* Progress Badge */}
        <div className="sm:text-right shrink-0">
          <div className="text-2xl font-black text-indigo-400">
            {progressPct}% Complete
          </div>
          <span className="text-[11px] text-slate-400">
            {completedStepsCount} of {derivedSteps.length} Milestones Completed
          </span>
        </div>
      </div>

      {/* Progress Bar */}
      <div className="w-full bg-mca-hover dark:bg-slate-800 rounded-full h-2.5 overflow-hidden">
        <div
          className="bg-gradient-to-r from-indigo-600 to-emerald-500 h-2.5 rounded-full transition-all duration-500"
          style={{ width: `${progressPct}%` }}
        ></div>
      </div>

      {/* Onboarding Checklist Steps */}
      <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 shadow-sm p-6 space-y-4">
        <h3 className="text-sm font-bold text-white uppercase tracking-wider flex items-center gap-2">
          <FileCheck className="w-4 h-4 text-indigo-500" />
          Onboarding Roadmap Milestones
        </h3>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {derivedSteps.map((step, idx) => (
            <div
              key={step.id}
              onClick={() => handleToggleStep(step.id, step.isAutoStep)}
              className={`p-4 rounded-xl border transition-all flex items-start gap-3.5 ${
                step.isAutoStep ? 'cursor-default' : 'cursor-pointer'
              } ${
                step.completed
                  ? 'bg-emerald-950/40 border-emerald-800/50'
                  : 'bg-mca-void/80 dark:bg-slate-850 border-white/10 hover:border-indigo-700/60'
              }`}
            >
              <div
                className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 mt-0.5 ${
                  step.completed
                    ? 'bg-emerald-600 text-white'
                    : 'border-2 border-white/15 dark:border-slate-600 text-transparent'
                }`}
              >
                <CheckCircle2 className="w-4 h-4" />
              </div>

              <div className="flex-1 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                    Step {idx + 1} • {step.category}
                  </span>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                      step.completed
                        ? 'bg-emerald-950 text-emerald-300'
                        : 'bg-slate-700 text-slate-300'
                    }`}
                  >
                    {step.action_label}
                  </span>
                </div>
                <h4 className="text-xs font-bold text-white">
                  {step.title}
                </h4>
                <p className="text-[11px] text-slate-400 leading-snug">
                  {step.description}
                </p>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Access Requirements Management */}
      <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 shadow-sm p-6 space-y-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-xs font-bold text-indigo-400 uppercase tracking-wider">
              Technical Platform Access
            </span>
          </div>
          <h3 className="text-base font-bold text-white">
            Zero-Password Platform Delegation
          </h3>
          <p className="text-xs text-slate-400 mt-1 max-w-2xl leading-relaxed">
            In compliance with agency security standards, never send passwords in email or chat. Platform delegation requests from your account manager appear here when needed.
          </p>
        </div>

        <div className="space-y-3 pt-2">
          {accessRequests.map((req) => {
            const isExpanded = expandedAccessId === req.access_id;
            const isGranted = req.status === 'Granted & Verified';

            return (
              <div
                key={req.access_id}
                className="border border-white/10 dark:border-slate-800 rounded-xl overflow-hidden transition-all"
              >
                <div
                  onClick={() => setExpandedAccessId(isExpanded ? null : req.access_id)}
                  className="p-4 bg-mca-void/50 dark:bg-slate-850/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3 cursor-pointer hover:bg-mca-hover/60"
                >
                  <div className="flex items-center gap-3">
                    <div
                      className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                        isGranted
                          ? 'bg-emerald-950 text-emerald-400'
                          : 'bg-amber-950 text-amber-400'
                      }`}
                    >
                      <Key className="w-4 h-4" />
                    </div>
                    <div>
                      <h4 className="text-xs font-bold text-white">
                        {req.platform}
                      </h4>
                      <p className="text-[11px] text-slate-400">
                        {req.why_needed}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <span
                      className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full ${
                        isGranted
                          ? 'bg-emerald-950/50 text-emerald-300 border border-emerald-800/50'
                          : 'bg-amber-950/50 text-amber-300 border border-amber-800/50 animate-pulse'
                      }`}
                    >
                      {req.status}
                    </span>
                    <button className="text-slate-400">
                      {isExpanded ? (
                        <ChevronUp className="w-4 h-4" />
                      ) : (
                        <ChevronDown className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="p-5 bg-mca-card dark:bg-slate-900 border-t border-white/10 space-y-3">
                    <h5 className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                      <HelpCircle className="w-3.5 h-3.5 text-indigo-500" />
                      Step-by-Step Delegation Instructions (Zero Passwords Required):
                    </h5>
                    <ol className="space-y-2 text-xs text-slate-300 list-decimal list-inside bg-mca-void/40 dark:bg-slate-800/40 p-4 rounded-xl border border-white/5">
                      {req.instructions.map((stepText, sIdx) => (
                        <li key={sIdx} className="leading-relaxed">
                          {stepText}
                        </li>
                      ))}
                    </ol>

                    <div className="flex items-center justify-between text-[11px] text-slate-400 pt-1">
                      <span>Agency Delegate: access@marketingcharmagency.com</span>
                      {req.verified_at && (
                        <span className="text-emerald-400 font-mono">
                          Verified on {new Date(req.verified_at).toLocaleDateString()}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {accessRequests.length === 0 && (
            <div className="p-6 rounded-xl border border-white/10 bg-mca-void/30 text-center text-xs text-slate-400">
              No pending technical platform access delegations requested at this time.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
