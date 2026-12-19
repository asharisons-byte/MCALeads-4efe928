import React, { useState, useEffect } from 'react';
import { Client, OnboardingTask } from '../types';
import { updateOnboardingTask } from '../services/conversionService';
import {
  X,
  Award,
  CheckCircle2,
  Clock,
  FileText,
  Calendar,
  DollarSign,
  Briefcase,
  ListChecks,
  Phone,
  Mail,
  ShieldCheck,
  Building,
  UserCheck,
  ExternalLink,
  Users,
  FolderLock,
  Lock,
  Unlock,
  Plus,
  UserPlus,
  Activity,
  Trash2,
} from 'lucide-react';

interface ClientDetailModalProps {
  client: Client;
  onClose: () => void;
  onUpdate: () => void;
}

export const ClientDetailModal: React.FC<ClientDetailModalProps> = ({
  client,
  onClose,
  onUpdate,
}) => {
  const [activeTab, setActiveTab] = useState<'handoff_brief' | 'onboarding'>('handoff_brief');
  const [currentClient, setCurrentClient] = useState<Client>(client);

  const completedTasks = currentClient.onboarding_checklist.filter((t) => t.completed).length;
  const totalTasks = currentClient.onboarding_checklist.length;
  const progressPct = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

  const handleToggleTask = (taskId: string, currentCompleted: boolean) => {
    const updated = updateOnboardingTask(currentClient.client_id, taskId, !currentCompleted);
    if (updated) {
      setCurrentClient(updated);
      onUpdate();
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-mca-hover/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-mca-card rounded-xl border border-white/10 shadow-2xl max-w-4xl w-full max-h-[92vh] flex flex-col overflow-hidden my-4">
        {/* Header */}
        <div className="px-6 py-4 border-b border-white/10 flex items-center justify-between bg-mca-void/80">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
              <Award className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-bold text-white">{currentClient.business_name}</h2>
                <span
                  className={`px-2 py-0.5 rounded text-xs font-bold ${
                    currentClient.status === 'Active'
                      ? 'bg-emerald-950 text-emerald-300'
                      : 'bg-amber-950 text-amber-300'
                  }`}
                >
                  {currentClient.status}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Marketing Charm Agency Client • MRR: ${currentClient.actual_mrr.toLocaleString()}/mo • Contract: {currentClient.contract_length}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-1.5 text-slate-500 hover:text-slate-200 hover:bg-mca-hover rounded-lg transition-colors"
           aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Buttons */}
        <div className="px-6 border-b border-white/10 flex gap-2 bg-mca-card">
          <button
            onClick={() => setActiveTab('handoff_brief')}
            className={`py-3 px-3 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
              activeTab === 'handoff_brief'
                ? 'border-emerald-600 text-emerald-400'
                : 'border-transparent text-slate-300 hover:text-white'
            }`}
          >
            <FileText className="w-4 h-4" />
            Client Handoff Brief
          </button>
          <button
            onClick={() => setActiveTab('onboarding')}
            className={`py-3 px-3 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
              activeTab === 'onboarding'
                ? 'border-emerald-600 text-emerald-400'
                : 'border-transparent text-slate-300 hover:text-white'
            }`}
          >
            <ListChecks className="w-4 h-4" />
            Onboarding Checklist ({completedTasks}/{totalTasks})
          </button>
          {/* MCA-052: legacy browser-only portal tab hidden — it used
              localStorage users + a base64 PIN and could not be
              secured. Use the server-side Client Portal page. */}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Key Metrics Banner */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-4 rounded-xl bg-mca-void/40 border border-white/10 text-xs">
            <div>
              <span className="text-slate-400 block mb-0.5">Active MRR</span>
              <span className="text-base font-bold text-white">
                ${currentClient.actual_mrr.toLocaleString()}/mo
              </span>
            </div>
            <div>
              <span className="text-slate-400 block mb-0.5">Setup Fee Paid</span>
              <span className="text-base font-bold text-white">
                ${currentClient.setup_fee.toLocaleString()}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block mb-0.5">Commencement</span>
              <span className="text-base font-bold text-white">
                {currentClient.contract_start_date}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block mb-0.5">Onboarding Progress</span>
              <div className="flex items-center gap-2 mt-1">
                <div className="flex-1 bg-slate-700 rounded-full h-1.5 overflow-hidden">
                  <div
                    className="bg-emerald-500 h-full rounded-full transition-all"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <span className="font-bold text-white">{progressPct}%</span>
              </div>
            </div>
          </div>

          {activeTab === 'handoff_brief' ? (
            /* CLIENT HANDOFF BRIEF */
            <div className="space-y-6 max-w-3xl mx-auto">
              <div className="p-4 rounded-xl bg-mca-hover text-white space-y-1">
                <div className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                  Fulfillment & Account Management Blueprint
                </div>
                <h3 className="text-base font-bold">Client Handoff Brief</h3>
                <p className="text-xs text-slate-500">
                  Synthesized from Sophia's qualification, verified digital audit, and accepted proposal.
                </p>
              </div>

              {/* Business & Contacts */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl bg-mca-void/40 border border-white/10 space-y-1 text-xs">
                  <span className="font-bold text-slate-100 uppercase tracking-wider block mb-1">
                    Business Profile
                  </span>
                  <p className="text-slate-200">{currentClient.handoff_brief.business_information}</p>
                </div>
                <div className="p-4 rounded-xl bg-mca-void/40 border border-white/10 space-y-1 text-xs">
                  <span className="font-bold text-slate-100 uppercase tracking-wider block mb-1">
                    Primary Contacts
                  </span>
                  <p className="text-slate-200">{currentClient.handoff_brief.primary_contacts}</p>
                </div>
              </div>

              {/* Services Purchased */}
              <div className="p-4 rounded-xl border border-white/10 space-y-2">
                <h4 className="text-xs font-bold text-white uppercase tracking-wider">
                  Services Sold & Active Retainer Scope
                </h4>
                <div className="flex flex-wrap gap-2">
                  {currentClient.services.map((s, idx) => (
                    <span
                      key={idx}
                      className="px-3 py-1 rounded-lg text-xs font-bold bg-emerald-950/50 text-emerald-300 border border-emerald-800/50"
                    >
                      ✓ {s}
                    </span>
                  ))}
                </div>
              </div>

              {/* Promises Made & Objections Resolved */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl bg-mca-card border border-white/10 space-y-2 text-xs">
                  <h4 className="font-bold text-white uppercase tracking-wider">
                    Promises & Commitments Made
                  </h4>
                  <ul className="space-y-1.5 text-slate-200">
                    {currentClient.handoff_brief.promises_made.map((p, idx) => (
                      <li key={idx} className="flex items-start gap-1.5">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                        <span>{p}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="p-4 rounded-xl bg-mca-card border border-white/10 space-y-2 text-xs">
                  <h4 className="font-bold text-white uppercase tracking-wider">
                    Objections Resolved During Sales
                  </h4>
                  <ul className="space-y-1.5 text-slate-200">
                    {currentClient.handoff_brief.objections_resolved.map((obj, idx) => (
                      <li key={idx} className="flex items-start gap-1.5">
                        <ShieldCheck className="w-3.5 h-3.5 text-blue-400 shrink-0 mt-0.5" />
                        <span>{obj}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              {/* Recommended Onboarding Steps */}
              <div className="p-4 rounded-xl bg-mca-void/40 border border-white/10 space-y-2 text-xs">
                <h4 className="font-bold text-white uppercase tracking-wider">
                  Recommended Fulfillment Steps
                </h4>
                <div className="space-y-1">
                  {currentClient.handoff_brief.recommended_onboarding_steps.map((st, idx) => (
                    <p key={idx} className="text-slate-200 font-medium">{st}</p>
                  ))}
                </div>
              </div>
            </div>
          ) : activeTab === 'onboarding' ? (
            /* ONBOARDING CHECKLIST */
            <div className="space-y-4 max-w-3xl mx-auto">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                    Onboarding Implementation Checklist
                  </h3>
                  <p className="text-xs text-slate-400">
                    Complete these tasks to activate full client management
                  </p>
                </div>
                <span className="text-xs font-bold text-slate-200">
                  {completedTasks} of {totalTasks} Completed
                </span>
              </div>

              <div className="space-y-3">
                {currentClient.onboarding_checklist.map((task) => (
                  <div
                    key={task.id}
                    className={`p-4 rounded-xl border transition-all ${
                      task.completed
                        ? 'bg-mca-void/40 border-white/10 opacity-75'
                        : 'bg-mca-card border-white/10 shadow-sm'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-3">
                        <input
                          type="checkbox"
                          checked={task.completed}
                          onChange={() => handleToggleTask(task.id, task.completed)}
                          className="w-4 h-4 rounded text-emerald-400 focus:ring-emerald-500 mt-1 cursor-pointer"
                        />
                        <div>
                          <div className="flex items-center gap-2">
                            <h4
                              className={`text-sm font-bold ${
                                task.completed ? 'line-through text-slate-400' : 'text-white'
                              }`}
                            >
                              {task.title}
                            </h4>
                            <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-mca-hover text-slate-200">
                              {task.category}
                            </span>
                          </div>
                          <p className="text-xs text-slate-300 mt-1">{task.description}</p>
                        </div>
                      </div>

                      <div className="text-right shrink-0 text-xs">
                        <span className="text-slate-500 block">Due: {task.due_date}</span>
                        <span className="text-slate-400 font-medium">{task.assignee}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            /* MCA-052: legacy browser-only portal removed; use the
               server-side Client Portal page (grant-scoped invites). */
            <div className="p-4 rounded-xl border border-white/10 text-sm text-slate-300">
              Client portal access is managed from the Client Portal page:
              invite external viewers with explicit grants and a magic link.
              The previous browser-only portal was retired because it could
              not be secured.
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-white/10 bg-mca-void/40 flex items-center justify-between">
          <span className="text-xs text-slate-400 font-mono">
            Client ID: {currentClient.client_id}
          </span>
          <button
            onClick={onClose}
            className="px-5 py-2 rounded-xl text-xs font-semibold bg-mca-hover hover:bg-slate-800 text-white transition-colors"
          >
            Close Client File
          </button>
        </div>
      </div>
    </div>
  );
};
