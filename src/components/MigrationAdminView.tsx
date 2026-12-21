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

// Derived from server registry (status.available); fallback only pre-load.
const FALLBACK_MIGRATION_IDS = ['0012', '0013', '0014', '0015', '0016', '0017', '0018'];

interface KeepOnlyPreview {
  activeTotal: number;
  keepCount: number;
  archiveCount: number;
  archivedCount: number;
  remainingCount: number;
  keepLeads: Array<{ id: string; business: string }>;
  missingLeadIds: string[];
}

export function MigrationAdminView() {
  const [environment, setEnvironment] = useState<EnvironmentInfo | null>(null);
  const [statuses, setStatuses] = useState<Record<string, MigrationStatus | null>>({});
  const [confirmTexts, setConfirmTexts] = useState<Record<string, string>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runResults, setRunResults] = useState<Record<string, RunResult | null>>({});
  const [runMessages, setRunMessages] = useState<Record<string, string | null>>({});
  const [migrationIds, setMigrationIds] = useState<string[]>(FALLBACK_MIGRATION_IDS);
  const [keepIdsText, setKeepIdsText] = useState('');
  const [keepPreview, setKeepPreview] = useState<KeepOnlyPreview | null>(null);
  const [keepPreviewKey, setKeepPreviewKey] = useState('');
  const [keepTyped, setKeepTyped] = useState('');
  const [keepBusy, setKeepBusy] = useState<'preview' | 'execute' | null>(null);
  const [keepMessage, setKeepMessage] = useState<string | null>(null);
  const [keepMissing, setKeepMissing] = useState<string[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const nextStatuses: Record<string, MigrationStatus | null> = {};
      const nextConfirms: Record<string, string> = {};
      let ids = FALLBACK_MIGRATION_IDS;
      const probe = await authFetch('/api/admin/migrations/status?migration=0018');
      const probeBody = await probe.json().catch(() => ({}));
      if (Array.isArray(probeBody.available) && probeBody.available.length) {
        ids = probeBody.available.map((m: any) => String(m.id));
        setMigrationIds(ids);
      }
      for (const id of ids) {
        const res = await authFetch(`/api/admin/migrations/status?migration=${id}`);
        const body = await res.json().catch(() => ({}));
        if (body.environment) setEnvironment(body.environment);
        if (!res.ok || !body.status) {
          throw new Error(body.error || `Status request failed (${res.status})`);
        }
        nextStatuses[id] = body.status as MigrationStatus;
        nextConfirms[id] = body.confirmText || `APPLY ${id}`;
      }
      setStatuses(nextStatuses);
      setConfirmTexts(nextConfirms);
    } catch (err: any) {
      setError(err?.message || 'Could not load migration status');
      setStatuses({});
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = useCallback(
    async (migrationId: string) => {
      setRunning(migrationId);
      setError(null);
      setRunResults((prev) => ({ ...prev, [migrationId]: null }));
      setRunMessages((prev) => ({ ...prev, [migrationId]: null }));
      try {
        const res = await authFetch('/api/admin/migrations/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ migration: migrationId, confirm: typed[migrationId] || '' }),
        });
        const body = await res.json().catch(() => ({}));
        if (body.environment) setEnvironment(body.environment);
        if (body.status) {
          setStatuses((prev) => ({ ...prev, [migrationId]: body.status as MigrationStatus }));
        }
        if (body.result) {
          setRunResults((prev) => ({ ...prev, [migrationId]: body.result as RunResult }));
        }
        if (!res.ok || !body.success) {
          setRunMessages((prev) => ({
            ...prev,
            [migrationId]: body.error || `Migration run failed (${res.status})`,
          }));
        } else {
          setRunMessages((prev) => ({
            ...prev,
            [migrationId]:
              'Migration applied. Running it again is safe — already-applied parts are skipped.',
          }));
          setTyped((prev) => ({ ...prev, [migrationId]: '' }));
        }
      } catch (err: any) {
        setRunMessages((prev) => ({
          ...prev,
          [migrationId]:
            err?.message ||
            'Migration run request failed. Check status before retrying — a run may still have applied.',
        }));
      } finally {
        setRunning(null);
        load();
      }
    },
    [typed, load]
  );


  const parseKeepIds = useCallback(
    () =>
      Array.from(
        new Set(
          keepIdsText
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        )
      ),
    [keepIdsText]
  );

  const keepOnlyRequest = useCallback(
    async (dryRun: boolean) => {
      const keepLeadIds = parseKeepIds();
      setKeepBusy(dryRun ? 'preview' : 'execute');
      setKeepMessage(null);
      setKeepMissing([]);
      try {
        const res = await authFetch('/api/leads/keep-only', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            keepLeadIds,
            dryRun,
            confirmText: dryRun ? undefined : keepTyped,
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.success) {
          setKeepMissing(Array.isArray(body.missingLeadIds) ? body.missingLeadIds : []);
          throw new Error(body.error || `Keep-only request failed (${res.status})`);
        }
        setKeepPreview(body as KeepOnlyPreview);
        setKeepPreviewKey(keepLeadIds.join(','));
        setKeepMessage(
          dryRun
            ? `Preview only — nothing archived. ${body.archiveCount.toLocaleString()} of ${body.activeTotal.toLocaleString()} active leads would be archived; ${body.keepCount} kept.`
            : `Done: ${body.archivedCount.toLocaleString()} leads archived (soft-deleted, reversible). ${body.remainingCount.toLocaleString()} active leads remain.`
        );
        if (!dryRun) {
          setKeepTyped('');
          load();
        }
      } catch (err: any) {
        setKeepMessage(err?.message || 'Keep-only request failed; nothing was archived.');
      } finally {
        setKeepBusy(null);
      }
    },
    [parseKeepIds, keepTyped, load]
  );

  const keepIdsNow = parseKeepIds();
  const keepConfirmText = keepPreview ? `KEEP ${keepPreview.keepCount}` : '';
  const canExecuteKeepOnly =
    keepBusy === null &&
    keepPreview !== null &&
    keepPreviewKey === keepIdsNow.join(',') &&
    keepTyped === keepConfirmText;

  const isProduction = environment?.vercelEnv === 'production';

  return (
    <div className="p-3 sm:p-5 space-y-5">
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
          className="min-h-[44px] shrink-0 rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800"
        >
          Refresh status
        </button>
      </div>

      {environment && (
        <div
          role="status"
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

      {loading && <p role="status" aria-live="polite" className="text-sm text-slate-400">Loading migration status…</p>}

      {!loading && error && (
        <div role="alert" className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">
          {error}
        </div>
      )}

      <div className="rounded border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-300">
        <span className="font-medium text-slate-100">Recommended order:</span>{' '}
        apply <span className="font-mono">0012</span> (Sprint 4 lead
        management) first, then <span className="font-mono">0013</span>{' '}
        (Sprint 5 calling + AI), then <span className="font-mono">0014</span>{' '}
        (Sprint 6 API keys/OAuth/webhooks, connectors, client portal,
        support, AI cost ledger), then <span className="font-mono">0015</span>{' '}
        (Sprint 7 SSO/MFA/security policy + SOC 2 readiness), then <span className="font-mono">0016</span> (inbound SMS backfill data repair), then <span className="font-mono">0017</span> (SMS persistence backfill + external-id index repair), then <span className="font-mono">0018</span> (per-team-user compliance controls). If 0013 already ran with foreign-key
        warnings naming <span className="font-mono">lead_segments</span> or{' '}
        <span className="font-mono">campaigns</span>, apply 0012 and then
        re-run 0013 to add those foreign keys. Until 0014 is applied, the
        Sprint 6 tabs show storage-unavailable states and API-key/portal
        sign-in fails closed — core CRM is unaffected. Until 0015 is
        applied, Security &amp; Compliance reads degrade and its
        mutations fail closed; applying 0015 never locks legacy users
        out (MFA/SSO policy defaults off + grandfathered-exempt).
      </div>


      <div className="rounded border border-red-900/60 bg-slate-900/60 p-4 text-sm text-slate-300 space-y-3">
        <div className="font-medium text-slate-100">Keep only listed leads</div>
        <p>
          Paste the public lead IDs to keep (one per line or comma-separated,
          max 100). Preview first: every listed ID must exist active in your
          organisation or the run aborts with the missing IDs. Executing
          soft-archives (reversible, never hard-deletes) every other active
          lead in your organisation.
        </p>
        <textarea
          value={keepIdsText}
          onChange={(e) => setKeepIdsText(e.target.value)}
          rows={6}
          placeholder={'MCA-0000000\nMCA-0000001'}
          autoComplete="off"
          aria-label="Lead IDs to keep, one per line"
          className="w-full rounded border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-base sm:text-sm text-slate-100 placeholder:text-slate-500"
        />
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => keepOnlyRequest(true)}
            disabled={keepBusy !== null || keepIdsNow.length === 0}
            className="min-h-[44px] rounded border border-slate-600 px-4 py-1.5 text-sm font-medium text-slate-100 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {keepBusy === 'preview' ? 'Previewing…' : `Preview (${keepIdsNow.length} IDs)`}
          </button>
          {keepPreview && (
            <span>
              Active {keepPreview.activeTotal.toLocaleString()} · keep{' '}
              {keepPreview.keepCount} · archive{' '}
              {keepPreview.archiveCount.toLocaleString()}
            </span>
          )}
        </div>
        {keepPreview && keepPreview.keepLeads.length > 0 && (
          <ul className="list-disc pl-5 text-slate-400">
            {keepPreview.keepLeads.map((lead) => (
              <li key={lead.id}>
                <span className="font-mono">{lead.id}</span> — {lead.business}
              </li>
            ))}
          </ul>
        )}
        {keepMissing.length > 0 && (
          <div role="alert" className="rounded border border-amber-900 bg-amber-950/40 p-3 text-amber-200">
            Missing / not active in your organisation (nothing archived):{' '}
            <span className="font-mono">{keepMissing.join(', ')}</span>
          </div>
        )}
        {keepPreview && (
          <div className="flex flex-wrap items-center gap-3">
            <span>
              Type <span className="font-mono font-medium text-slate-100">{keepConfirmText}</span>{' '}
              exactly to enable:
            </span>
            <input
              value={keepTyped}
              onChange={(e) => setKeepTyped(e.target.value)}
              placeholder={keepConfirmText}
              autoComplete="off"
              aria-label={`Type ${keepConfirmText} to confirm archiving all other leads`}
              className="min-h-[44px] rounded border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-base sm:text-sm text-slate-100 placeholder:text-slate-500"
            />
            <button
              onClick={() => keepOnlyRequest(false)}
              disabled={!canExecuteKeepOnly}
              className={`min-h-[44px] rounded px-4 py-1.5 text-sm font-medium ${
                canExecuteKeepOnly
                  ? 'bg-red-700 text-white hover:bg-red-600'
                  : 'cursor-not-allowed bg-slate-800 text-slate-500'
              }`}
            >
              {keepBusy === 'execute' ? 'Archiving…' : 'Archive all others'}
            </button>
          </div>
        )}
        {keepMessage && (
          <div role="status" aria-live="polite" className="text-slate-200">
            {keepMessage}
          </div>
        )}
      </div>

      {!loading &&
        migrationIds.map((migrationId) => {
          const status = statuses[migrationId];
          if (!status) return null;
          const confirmText = confirmTexts[migrationId] || `APPLY ${migrationId}`;
          const typedValue = typed[migrationId] || '';
          const runResult = runResults[migrationId] || null;
          const runMessage = runMessages[migrationId] || null;
          const canRun = running === null && typedValue === confirmText;
          return (
            <div key={migrationId} className="space-y-3">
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

              <div className="rounded border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-300 space-y-3">
                <div>
                  To apply migration {migrationId} to the database above, type{' '}
                  <span className="font-mono font-medium text-slate-100">{confirmText}</span>{' '}
                  exactly, then run. The migration is additive and idempotent: parts
                  already applied are skipped, and a stopped run can simply be run
                  again to resume.
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    value={typedValue}
                    onChange={(e) =>
                      setTyped((prev) => ({ ...prev, [migrationId]: e.target.value }))
                    }
                    placeholder={confirmText}
                    autoComplete="off"
                    className="min-h-[44px] rounded border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-base sm:text-sm text-slate-100 placeholder:text-slate-400"
                   aria-label={`Type ${confirmText} to confirm migration ${migrationId}`}/>
                  <button
                    onClick={() => run(migrationId)}
                    disabled={!canRun}
                    className={`min-h-[44px] rounded px-4 py-1.5 text-sm font-medium ${
                      canRun
                        ? isProduction
                          ? 'bg-red-700 text-white hover:bg-red-600'
                          : 'bg-emerald-700 text-white hover:bg-emerald-600'
                        : 'cursor-not-allowed bg-slate-800 text-slate-500'
                    }`}
                  >
                    {running === migrationId
                      ? 'Running migration…'
                      : `Run migration ${migrationId}`}
                  </button>
                </div>
                {runMessage && (
                  <div role={runResult?.success ? 'status' : 'alert'} aria-live="polite" className={runResult?.success ? 'text-emerald-300' : 'text-amber-300'}>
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
            </div>
          );
        })}
    </div>
  );
}
