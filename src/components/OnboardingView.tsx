import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';
import { SenderSetupWizard } from './SenderSetupWizard.js';

/**
 * Self-serve onboarding UI (Sprint 3, MCA-029).
 *
 * OnboardingSignup: shown to an authenticated user with no workspace
 * (instead of the old dead-end Access Denied). Invited users never see
 * this — App routes them to claim guidance; unverified emails see the
 * verify-first state. Workspace creation starts the card-free local
 * trial; sample mode is an explicitly-labelled flag that creates NO
 * sample rows (counts stay real), off by default.
 *
 * OnboardingChecklistView: the Getting Started checklist for members,
 * auto-detected steps labelled, manual completion for admins, sample
 * mode banner/toggle, and honest empty-state guidance (zero leads,
 * empty consent registry, no verified sender = cannot send).
 */

export interface ChecklistStep {
  id: string;
  title: string;
  description: string;
  guidance: string;
  completed: boolean;
  source: 'auto' | 'manual' | 'provisioning' | null;
  completedAt: string | null;
  detail: string | null;
}

export interface Checklist {
  organizationId: number;
  persisted: boolean;
  storeAvailable: boolean;
  sampleMode: boolean;
  sampleDataStatus: string;
  sampleModeNote: string;
  dismissedAt: string | null;
  completedAt: string | null;
  steps: ChecklistStep[];
  completedCount: number;
  totalCount: number;
  allComplete: boolean;
}

export function SampleModeBanner() {
  return (
    <div className="mx-5 mt-3 px-4 py-2.5 rounded-lg border border-sky-500/40 bg-sky-500/10 text-sky-200 text-xs">
      <span className="font-semibold">Sample mode is on.</span> No sample data has been
      added to this workspace — every count, lead and metric shown is your real data.
      Turn it off in Getting Started when you no longer need the guidance.
    </div>
  );
}

export function OnboardingSignup({
  email,
  emailVerified,
  onProvisioned,
  onSignOut,
}: {
  email: string | null;
  emailVerified: boolean;
  onProvisioned: () => void;
  onSignOut: () => void;
}) {
  const [workspaceName, setWorkspaceName] = useState('');
  const [sampleMode, setSampleMode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await authFetch('/api/onboarding/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceName: workspaceName.trim(), sampleMode }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || `Workspace creation failed (${res.status})`);
      }
      onProvisioned();
    } catch (err: any) {
      setError(err?.message || 'Could not create workspace');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-screen items-center justify-center bg-[#050608] text-slate-100 p-4">
      <div className="w-full max-w-md bg-[#0d0f17] border border-white/10 border-t-2 border-t-emerald-400 p-8 space-y-6 shadow-2xl">
        <div className="space-y-2 text-center">
          <div className="mx-auto w-12 h-12 border border-emerald-400/40 flex items-center justify-center font-mono font-bold text-emerald-400">
            MCA
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Create your workspace</h1>
          <p className="font-mono text-xs text-slate-300 leading-relaxed">
            {email ? `Signed in as ${email}. ` : ''}
            Start a card-free trial workspace. You will be its admin; no leads, senders or
            consent records are pre-filled — you add real data during setup.
          </p>
        </div>

        {!emailVerified ? (
          <div className="space-y-4">
            <p className="rounded border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200 leading-relaxed">
              Verify your email address first, then sign in again. Workspace creation and
              invite claims both require a verified email. If you were invited to an
              existing workspace, open your invite link after verifying.
            </p>
            <button
              onClick={onSignOut}
              className="w-full px-6 py-3 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-mono text-xs font-bold uppercase tracking-[0.08em] transition-colors cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <label className="block space-y-1.5">
              <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-slate-400">
                Workspace name
              </span>
              <input
                value={workspaceName}
                onChange={(e) => setWorkspaceName(e.target.value)}
                required
                minLength={2}
                maxLength={80}
                placeholder="e.g. Acme Agency"
                className="w-full bg-slate-900 border border-slate-700 px-3 py-2.5 text-sm text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-emerald-400"
               aria-label="Workspace name"/>
            </label>
            <label className="flex items-start gap-2.5 text-xs text-slate-300 leading-relaxed cursor-pointer">
              <input
                type="checkbox"
                checked={sampleMode}
                onChange={(e) => setSampleMode(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                Enable <span className="font-semibold text-slate-100">sample mode</span>{' '}
                (guidance only). No sample leads or data are created — a banner labels the
                workspace and empty-state guidance explains each setup step, so sample
                content can never mix into your real metrics.
              </span>
            </label>
            {error && (
              <p className="rounded border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={submitting || workspaceName.trim().length < 2}
              className="w-full px-6 py-3 bg-emerald-400 text-slate-950 font-mono text-xs font-bold uppercase tracking-[0.08em] hover:shadow-[0_0_14px_rgba(0,255,157,0.55)] transition-shadow disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting ? 'Creating workspace…' : 'Create workspace & start trial'}
            </button>
            <p className="text-center font-mono text-[11px] text-slate-500 leading-relaxed">
              Were you invited to an existing workspace? Open your invite link instead of
              creating a new one.
            </p>
            <button
              type="button"
              onClick={onSignOut}
              className="w-full px-6 py-2.5 bg-transparent hover:bg-slate-800 text-slate-400 border border-slate-800 font-mono text-xs font-bold uppercase tracking-[0.08em] transition-colors cursor-pointer"
            >
              Sign Out
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export function OnboardingChecklistView({
  onSampleModeChange,
  canEdit = true,
}: {
  onSampleModeChange?: (sampleMode: boolean) => void;
  /** Checklist PATCH is org-admin only on the API; hide controls otherwise. */
  canEdit?: boolean;
}) {
  const [checklist, setChecklist] = useState<Checklist | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [patching, setPatching] = useState<string | null>(null);
  const [showWizard, setShowWizard] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch('/api/onboarding/checklist');
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.checklist) {
        throw new Error(body.error || `Checklist request failed (${res.status})`);
      }
      setChecklist(body.checklist as Checklist);
      onSampleModeChange?.(Boolean(body.checklist.sampleMode));
    } catch (err: any) {
      setError(err?.message || 'Could not load checklist');
      setChecklist(null);
    } finally {
      setLoading(false);
    }
  }, [onSampleModeChange]);

  useEffect(() => {
    load();
  }, [load]);

  const patch = async (key: string, payload: Record<string, unknown>) => {
    setPatching(key);
    setError(null);
    try {
      const res = await authFetch('/api/onboarding/checklist', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.checklist) {
        throw new Error(body.error || `Checklist update failed (${res.status})`);
      }
      setChecklist(body.checklist as Checklist);
      onSampleModeChange?.(Boolean(body.checklist.sampleMode));
    } catch (err: any) {
      setError(err?.message || 'Could not update checklist');
    } finally {
      setPatching(null);
    }
  };

  if (showWizard) {
    return (
      <SenderSetupWizard
        canEdit={canEdit}
        onBack={() => {
          setShowWizard(false);
          load();
        }}
      />
    );
  }

  return (
    <div className="p-5 space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-100">Getting Started</h1>
          <p className="text-sm text-slate-400">
            Set up your workspace. Steps complete automatically when the real data exists —
            nothing here is pre-filled or simulated.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            onClick={() => setShowWizard(true)}
            className="rounded bg-emerald-400 px-3 py-1.5 text-sm font-semibold text-slate-950 hover:bg-emerald-300"
          >
            Sender &amp; domain setup
          </button>
          <button
            onClick={load}
            className="rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800"
          >
            Refresh
          </button>
        </div>
      </div>

      {loading && <p className="text-sm text-slate-400">Loading checklist…</p>}

      {!loading && error && (
        <div className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">
          {error}
        </div>
      )}

      {!loading && checklist && (
        <>
          {checklist.sampleMode && (
            <div className="rounded border border-sky-500/40 bg-sky-500/10 p-4 text-sm text-sky-200">
              <span className="font-semibold">Sample mode is on.</span>{' '}
              {checklist.sampleModeNote}
            </div>
          )}
          {!checklist.storeAvailable && (
            <div className="rounded border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-200">
              Onboarding storage is not available yet (database migration not applied), so
              manual completions cannot be saved. Auto-detected steps below are still real.
            </div>
          )}

          <div className="rounded border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-300">
            {checklist.completedCount} of {checklist.totalCount} steps complete
            {checklist.allComplete
              ? ' — workspace setup is complete.'
              : '. A new workspace starts empty: zero leads, no verified sender (sending blocked), and an empty consent registry (send gate fails closed).'}
          </div>

          <div className="space-y-3">
            {checklist.steps.map((step) => (
              <div
                key={step.id}
                className="rounded border border-slate-800 bg-slate-900/60 p-4 flex items-start gap-3"
              >
                <span
                  className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-bold ${
                    step.completed
                      ? 'border-emerald-400 bg-emerald-400/15 text-emerald-300'
                      : 'border-slate-600 text-slate-500'
                  }`}
                >
                  {step.completed ? '✓' : ''}
                </span>
                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="font-medium text-slate-100">{step.title}</span>
                    {step.completed && step.source && (
                      <span className="text-[11px] font-mono uppercase tracking-wide text-slate-500">
                        {step.source === 'auto'
                          ? 'auto-detected'
                          : step.source === 'provisioning'
                            ? 'done at signup'
                            : 'marked done'}
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-slate-400">{step.description}</p>
                  {step.detail && <p className="text-xs text-slate-500">{step.detail}</p>}
                  {!step.completed && (
                    <p className="text-xs text-slate-500">{step.guidance}</p>
                  )}
                </div>
                {(step.id === 'sender_setup' || step.id === 'consent_import') && (
                  <button
                    onClick={() => setShowWizard(true)}
                    className="shrink-0 rounded border border-emerald-400/50 px-3 py-1.5 text-xs text-emerald-200 hover:bg-emerald-400/10"
                  >
                    Open setup wizard
                  </button>
                )}
                {canEdit && step.source !== 'auto' && (
                  <button
                    disabled={patching === step.id || !checklist.storeAvailable}
                    onClick={() =>
                      patch(step.id, { step: step.id, completed: !step.completed })
                    }
                    className="shrink-0 rounded border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                  >
                    {step.completed ? 'Reopen' : 'Mark done'}
                  </button>
                )}
              </div>
            ))}
          </div>

          <label className={`flex items-start gap-2.5 rounded border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-300 leading-relaxed ${canEdit ? 'cursor-pointer' : 'opacity-70'}`}>
            <input
              type="checkbox"
              checked={checklist.sampleMode}
              disabled={!canEdit || patching === 'sampleMode' || !checklist.storeAvailable}
              onChange={(e) => patch('sampleMode', { sampleMode: e.target.checked })}
              className="mt-0.5"
            />
            <span>
              <span className="font-medium text-slate-100">Sample mode</span> (guidance
              only, off by default). {checklist.sampleModeNote}
            </span>
          </label>
        </>
      )}
    </div>
  );
}
