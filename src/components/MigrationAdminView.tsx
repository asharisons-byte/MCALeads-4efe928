import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Database migrations admin (Sprint 5 follow-up).
 *
 * Director-only (server enforces 'migrations.manage'; this page is
 * hidden from other roles and the API still re-checks). Replaces
 * manual Neon SQL-editor pastes, which kept truncating
 * mid-migration: the bundled migration runs server-side against
 * the database THIS deployment points to — staging preview =
 * staging DB, production site = production DB. The environment
 * label from the API is shown before the admin types the exact
 * confirmation, and the result shows statement/table/leads counts.
 */

interface EnvironmentInfo {
  vercelEnv: string | null;
  gitRef: string | null;
  label: string;
  warning: string;
}

interface MigrationStatus {
  migration: string;
  sourceFile: string;
  expectedTables: number;
  presentTables: string[];
  missingTables: string[];
  presentCount: number;
  complete: boolean;
  leadsTotal: number | null;
  leadsInOrganization: number | null;
}

interface RunResult {
  statementsTotal: number;
  statementsExecuted: number;
  failedStatementIndex: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  success: boolean;
  /** Guarded steps skipped over legacy data (fix data, re-run). */
  warnings?: string[];
  warningCount?: number;
}

const MIGRATION_ID = '0013';

export function MigrationAdminView() {
  const [environment, setEnvironment] = useState<EnvironmentInfo | null>(null);
  const [status, setStatus] = useState<MigrationStatus | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [typed, setTyped] = useState('');
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runResult, setRunResult] = useState<RunResult | null>(null);
  const [runMessage, setRunMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch(
        `/api/admin/migrations/status?migration=${MIGRATION_ID}`
      );
      const body = await res.json().catch(() => ({}));
      if (body.environment) setEnvironment(body.environment);
      if (!res.ok || !body.status) {
        throw new Error(body.error || `Status request failed (${res.status})`);
      }
      setStatus(body.status as MigrationStatus);
      setConfirmText(body.confirmText || `APPLY ${MIGRATION_ID}`);
    } catch (err: any) {
      setError(err?.message || 'Could not load migration status');
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = useCallback(async () => {
    setRunning(true);
    setError(null);
    setRunResult(null);
    setRunMessage(null);
    try {
      const res = await authFetch('/api/admin/migrations/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ migration: MIGRATION_ID, confirm: typed }),
      });
      const body = await res.json().catch(() => ({}));
      if (body.environment) setEnvironment(body.environment);
      if (body.status) setStatus(body.status as MigrationStatus);
      if (body.result) setRunResult(body.result as RunResult);
      if (!res.ok || !body.success) {
        setRunMessage(body.error || `Migration run failed (${res.status})`);
      } else {
        setRunMessage(
          'Migration applied. Running it again is safe — already-applied parts are skipped.'
        );
        setTyped('');
      }
    } catch (err: any) {
      setRunMessage(
        err?.message ||
          'Migration run request failed. Check status before retrying — a run may still have applied.'
      );
    } finally {
      setRunning(false);
      load();
    }
  }, [typed, load]);

  const isProduction = environment?.vercelEnv === 'production';
  const canRun = !running && confirmText !== '' && typed === confirmText;

  return (
    <div className="p-5 space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-100">Database Migrations</h1>
          <p className="text-sm text-slate-400">
            Apply bundled database migrations server-side — no SQL copy-paste.
            Agency Director only; every run is audit-logged.
          </p>
        </div>
        <button
          onClick={load}
          className="shrink-0 rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800"
        >
          Refresh status
        </button>
      </div>

      {environment && (
        <div
          className={`rounded border p-4 text-sm space-y-1 ${
            isProduction
              ? 'border-red-900 bg-red-950/40 text-red-200'
              : 'border-amber-900 bg-amber-950/40 text-amber-200'
          }`}
        >
          <div className="font-medium">
            You are on: {environment.label}
            {isProduction ? ' — this changes the PRODUCTION database.' : ''}
          </div>
          <div>{environment.warning}</div>
        </div>
      )}

      {loading && <p className="text-sm text-slate-400">Loading migration status…</p>}

      {!loading && error && (
        <div className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">
          {error}
        </div>
      )}

      {!loading && status && (
        <div className="rounded border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-300 space-y-2">
          <div>
            Migration{' '}
            <span className="font-medium text-slate-100">{status.migration}</span>{' '}
            ({status.sourceFile})
          </div>
          <div>
            Tables:{' '}
            <span className="font-medium text-slate-100">
              {status.presentCount} of {status.expectedTables} present
            </span>
            {status.complete ? (
              <span className="text-emerald-300"> — complete</span>
            ) : (
              <span className="text-amber-300">
                {' '}
                — {status.missingTables.length} missing, run the migration to finish
              </span>
            )}
          </div>
          <div>
            Leads in database:{' '}
            {status.leadsTotal == null
              ? 'unknown'
              : status.leadsTotal.toLocaleString()}
            {status.leadsInOrganization != null &&
              ` (${status.leadsInOrganization.toLocaleString()} in your organisation)`}
          </div>
          {!status.complete && (
            <div className="text-xs text-slate-400">
              Missing: {status.missingTables.join(', ')}
            </div>
          )}
        </div>
      )}

      {status && (
        <div className="rounded border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-300 space-y-3">
          <div>
            To apply migration {MIGRATION_ID} to the database above, type{' '}
            <span className="font-mono font-medium text-slate-100">{confirmText}</span>{' '}
            exactly, then run. The migration is additive and idempotent: parts
            already applied are skipped, and a stopped run can simply be run
            again to resume.
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={confirmText}
              autoComplete="off"
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-sm text-slate-100 placeholder:text-slate-600"
            />
            <button
              onClick={run}
              disabled={!canRun}
              className={`rounded px-4 py-1.5 text-sm font-medium ${
                canRun
                  ? isProduction
                    ? 'bg-red-700 text-white hover:bg-red-600'
                    : 'bg-emerald-700 text-white hover:bg-emerald-600'
                  : 'cursor-not-allowed bg-slate-800 text-slate-500'
              }`}
            >
              {running ? 'Running migration…' : `Run migration ${MIGRATION_ID}`}
            </button>
          </div>
          {runMessage && (
            <div
              className={
                runResult?.success ? 'text-emerald-300' : 'text-amber-300'
              }
            >
              {runMessage}
            </div>
          )}
          {runResult && (
            <div className="text-xs text-slate-400">
              Statements executed: {runResult.statementsExecuted} of{' '}
              {runResult.statementsTotal}
              {runResult.failedStatementIndex != null &&
                ` · stopped at statement ${runResult.failedStatementIndex}` +
                  (runResult.errorCode ? ` (${runResult.errorCode})` : '')}
            </div>
          )}
          {runResult && (runResult.warningCount ?? 0) > 0 && (
            <div className="rounded border border-amber-900 bg-amber-950/40 p-3 text-xs text-amber-200 space-y-1">
              <div className="font-medium">
                {runResult.warningCount} guarded step
                {runResult.warningCount === 1 ? '' : 's'} skipped over
                legacy data — fix the data named below, then run again to
                complete them:
              </div>
              {(runResult.warnings || []).map((warning, i) => (
                <div key={i} className="font-mono">
                  {warning}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
