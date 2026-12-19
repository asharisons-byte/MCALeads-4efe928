import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  ShieldAlert,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  RotateCcw,
  Layers,
  Trash2,
  Database,
  Link2Off,
  Check,
  GitMerge,
} from 'lucide-react';
import {
  getDuplicateAuditReport,
  getDuplicateBackups,
  executeDuplicateCleanup,
  restoreDuplicateCleanup,
  mergeDuplicatePair,
  dismissDuplicatePair,
  unlinkMismatchedMapsUrl,
} from '../services/leadService';

interface DuplicateCleanupModalProps {
  isOpen: boolean;
  onClose: () => void;
  onLeadsChanged?: () => Promise<void> | void;
}

export const DuplicateCleanupModal: React.FC<DuplicateCleanupModalProps> = ({
  isOpen,
  onClose,
  onLeadsChanged,
}) => {
  const [activeTab, setActiveTab] = useState<'confirmed' | 'possible' | 'backups'>('confirmed');
  const [isLoading, setIsLoading] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [report, setReport] = useState<any>(null);
  const [backups, setBackups] = useState<any[]>([]);
  const [selectedGroupKeys, setSelectedGroupKeys] = useState<Set<string>>(new Set());
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadAuditData = useCallback(async () => {
    setIsLoading(true);
    setStatusMessage(null);
    try {
      const [rep, bks] = await Promise.all([
        getDuplicateAuditReport(),
        getDuplicateBackups().catch(() => []),
      ]);
      setReport(rep);
      setBackups(bks);
      const keys = new Set<string>(
        (rep?.confirmedDuplicateGroups || []).map((g: any) => String(g.groupKey))
      );
      setSelectedGroupKeys(keys);
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to scan database for duplicate leads.',
      });
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      loadAuditData();
    }
  }, [isOpen, loadAuditData]);

  if (!isOpen) return null;

  const confirmedGroups: any[] = report?.confirmedDuplicateGroups || [];
  const possiblePairs: any[] = report?.possibleDuplicatesForReview || [];

  const toggleGroupKey = (key: string) => {
    setSelectedGroupKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleRunCleanup = async () => {
    if (selectedGroupKeys.size === 0 || isMutating) return;
    setIsMutating(true);
    setStatusMessage(null);
    try {
      const res = await executeDuplicateCleanup(Array.from(selectedGroupKeys));
      setStatusMessage({
        type: 'success',
        text: `Consolidated ${res.consolidatedGroupsCount || 0} duplicate group(s) and safely archived ${res.removedCount || 0} duplicate record(s). Reversible backup ${res.batchId || ''} saved.`,
      });
      if (onLeadsChanged) await onLeadsChanged();
      await loadAuditData();
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Duplicate cleanup failed.',
      });
    } finally {
      setIsMutating(false);
    }
  };

  const handleRestoreBatch = async (batchId: string) => {
    if (!batchId || isMutating) return;
    setIsMutating(true);
    setStatusMessage(null);
    try {
      const res = await restoreDuplicateCleanup(batchId);
      setStatusMessage({
        type: 'success',
        text: `Restored ${res.restoredLeadsCount || 0} lead record(s) from backup batch ${batchId}.`,
      });
      if (onLeadsChanged) await onLeadsChanged();
      await loadAuditData();
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to restore backup batch.',
      });
    } finally {
      setIsMutating(false);
    }
  };

  const handleMergePair = async (primaryLead: any, dupLead: any) => {
    const primaryId = Number(primaryLead?.id);
    const duplicateId = Number(dupLead?.id);
    if (!Number.isFinite(primaryId) || !Number.isFinite(duplicateId) || isMutating) return;
    setIsMutating(true);
    setStatusMessage(null);
    try {
      const res = await mergeDuplicatePair(primaryId, duplicateId);
      if (onLeadsChanged) await onLeadsChanged();
      await loadAuditData();
      setStatusMessage({
        type: 'success',
        text: `Merged "${dupLead.businessName}" (#${dupLead.serialNo}) into "${primaryLead.businessName}" (#${primaryLead.serialNo}). Reversible backup ${res.batchId || ''} saved.`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to merge duplicate pair.',
      });
    } finally {
      setIsMutating(false);
    }
  };

  const handleDismissPair = async (pair: any) => {
    const leadAId = Number(pair?.leadA?.id);
    const leadBId = Number(pair?.leadB?.id);
    if (!Number.isFinite(leadAId) || !Number.isFinite(leadBId) || isMutating) return;
    setIsMutating(true);
    setStatusMessage(null);
    try {
      await dismissDuplicatePair(leadAId, leadBId, pair.reason);
      if (onLeadsChanged) await onLeadsChanged();
      await loadAuditData();
      setStatusMessage({
        type: 'success',
        text: `Marked "${pair.leadA.businessName}" and "${pair.leadB.businessName}" as distinct businesses.`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to dismiss duplicate pair.',
      });
    } finally {
      setIsMutating(false);
    }
  };

  const handleUnlinkMaps = async (lead: any) => {
    const leadId = Number(lead?.id);
    if (!Number.isFinite(leadId) || isMutating) return;
    setIsMutating(true);
    setStatusMessage(null);
    try {
      await unlinkMismatchedMapsUrl(leadId);
      if (onLeadsChanged) await onLeadsChanged();
      await loadAuditData();
      setStatusMessage({
        type: 'success',
        text: `Cleared mismatched Google Maps link on "${lead.businessName}" (#${lead.serialNo}).`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to clear Google Maps link.',
      });
    } finally {
      setIsMutating(false);
    }
  };

  return (
    <div
      id="duplicate-cleanup-modal-overlay"
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-5xl bg-[#0e1322] border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between bg-slate-900/60">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <Layers className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white">
                Duplicate Lead Detection, Review &amp; Reversible Cleanup
              </h2>
              <p className="text-xs text-slate-400">
                Global dry-run scan across the entire database with child-activity preservation and rollback backups
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadAuditData}
              disabled={isLoading || isMutating}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 border border-slate-700 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Re-Scan Database</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
             aria-label="Close">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Summary Cards */}
        <div className="px-6 py-4 border-b border-slate-800/80 bg-slate-900/20 grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
            <div className="text-[10px] text-slate-400 uppercase font-semibold">Active Leads Scanned</div>
            <div className="text-lg font-bold text-white font-mono mt-0.5">
              {report?.totalLeadsScanned ?? '—'}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-rose-950/30 border border-rose-500/30">
            <div className="text-[10px] text-rose-400 uppercase font-semibold">Confirmed Groups</div>
            <div className="text-lg font-bold text-rose-300 font-mono mt-0.5">
              {report?.confirmedDuplicateGroupCount ?? 0}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-amber-950/30 border border-amber-500/30">
            <div className="text-[10px] text-amber-400 uppercase font-semibold">Duplicates to Consolidate</div>
            <div className="text-lg font-bold text-amber-300 font-mono mt-0.5">
              {report?.totalDuplicateRecordsToRemove ?? 0}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-indigo-950/30 border border-indigo-500/30">
            <div className="text-[10px] text-indigo-300 uppercase font-semibold">Possible (Manual Review)</div>
            <div className="text-lg font-bold text-indigo-200 font-mono mt-0.5">
              {report?.possibleDuplicatesCount ?? 0}
            </div>
          </div>
        </div>

        {/* Tabs */}
        <div className="px-6 pt-2 border-b border-slate-800 flex items-center gap-2 bg-slate-900/30 text-xs font-semibold">
          <button
            type="button"
            onClick={() => setActiveTab('confirmed')}
            className={`px-3.5 py-2 border-b-2 transition-colors ${
              activeTab === 'confirmed'
                ? 'border-rose-400 text-rose-300'
                : 'border-transparent text-slate-400 hover:text-white'
            }`}
          >
            Confirmed Duplicates ({confirmedGroups.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('possible')}
            className={`px-3.5 py-2 border-b-2 transition-colors ${
              activeTab === 'possible'
                ? 'border-amber-400 text-amber-300'
                : 'border-transparent text-slate-400 hover:text-white'
            }`}
          >
            Possible Duplicates — Review ({possiblePairs.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('backups')}
            className={`px-3.5 py-2 border-b-2 transition-colors ${
              activeTab === 'backups'
                ? 'border-emerald-400 text-emerald-300'
                : 'border-transparent text-slate-400 hover:text-white'
            }`}
          >
            Reversible Backups ({backups.length})
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {statusMessage && (
            <div
              className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
                statusMessage.type === 'success'
                  ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300'
                  : 'bg-rose-950/40 border-rose-500/40 text-rose-300'
              }`}
            >
              {statusMessage.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              )}
              <span>{statusMessage.text}</span>
            </div>
          )}

          {isLoading ? (
            <div className="py-12 text-center text-xs text-slate-400 flex flex-col items-center gap-3">
              <RefreshCw className="w-6 h-6 animate-spin text-indigo-400" />
              <span>Scanning entire active leads database...</span>
            </div>
          ) : activeTab === 'confirmed' ? (
            confirmedGroups.length === 0 ? (
              <div className="py-12 text-center space-y-2">
                <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
                <div className="text-sm font-bold text-white">Zero Confirmed Duplicate Groups Found</div>
                <p className="text-xs text-slate-400">
                  Every business scanned in the database is unique across phone, website, Google Maps, email, and name + street address rules.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {confirmedGroups.map((group) => {
                  const checked = selectedGroupKeys.has(group.groupKey);
                  return (
                    <div
                      key={group.groupKey}
                      className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-3 text-xs"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <label className="flex items-start gap-2.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleGroupKey(group.groupKey)}
                            className="mt-1 rounded border-slate-600 bg-slate-800 text-indigo-500"
                          />
                          <div>
                            <div className="font-bold text-white flex flex-wrap items-center gap-2">
                              <span>Primary Retained: {group.primaryLead.businessName}</span>
                              <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-mono text-[10px]">
                                Serial No. {group.primaryLead.serialNo}
                              </span>
                              <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px]">
                                {group.primaryLead.leadStatus}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5">
                              {group.primaryLead.phone || 'No phone'} • {group.primaryLead.website || 'No website'} •{' '}
                              {group.primaryLead.city || ''}{group.primaryLead.state ? `, ${group.primaryLead.state}` : ''}
                            </div>
                          </div>
                        </label>
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 shrink-0">
                          -{group.duplicateLeads.length} Duplicate{group.duplicateLeads.length === 1 ? '' : 's'}
                        </span>
                      </div>

                      <div className="pl-6 space-y-1.5">
                        {group.duplicateLeads.map((dup: any) => (
                          <div
                            key={dup.serialNo}
                            className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                          >
                            <div>
                              <span className="font-semibold text-slate-200">{dup.businessName}</span>{' '}
                              <span className="font-mono text-slate-400">(Serial No. {dup.serialNo})</span>
                              <div className="text-slate-400">{dup.matchReason}</div>
                            </div>
                            <span className="text-[10px] text-amber-300">
                              Child records &amp; missing fields merged into Serial No. {group.primaryLead.serialNo}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : activeTab === 'possible' ? (
            possiblePairs.length === 0 ? (
              <div className="py-12 text-center space-y-2">
                <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
                <div className="text-sm font-bold text-white">No Ambiguous Matches Flagged</div>
                <p className="text-xs text-slate-400">
                  No distinct business names currently share contact identifiers.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="p-3 rounded-xl bg-amber-950/30 border border-amber-500/30 text-xs text-amber-200 flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>
                    Safety Rule: These pairs share an identifier but have distinct names or locations. They are NEVER auto-merged or deleted.
                  </span>
                </div>
                {possiblePairs.map((pair) => {
                  const isMapsConflict =
                    pair.conflictKind === 'maps_mismatch' ||
                    (Array.isArray(pair.matchedFields) &&
                      (pair.matchedFields.includes('google_maps_url') ||
                        pair.matchedFields.includes('google_place_id')));

                  const conflictBadge =
                    pair.conflictKind === 'maps_mismatch'
                      ? { label: 'Mismatched Google Maps Link', cls: 'bg-rose-500/20 text-rose-300 border-rose-500/30' }
                      : pair.conflictKind === 'same_name_city'
                      ? { label: 'Same Name & City', cls: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' }
                      : { label: 'Shared Identifier', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/30' };

                  const renderLeadCard = (lead: any, sideLabel: 'A' | 'B', isSuggestedUnlink: boolean) => {
                    const loc = [lead.city, lead.state].filter(Boolean).join(', ');
                    return (
                      <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800 space-y-1.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="font-bold text-white">
                            <span className="text-slate-400 mr-1">[{sideLabel}]</span>
                            {lead.businessName}{' '}
                            <span className="font-mono text-slate-400">(Serial No. {lead.serialNo})</span>
                          </div>
                          {lead.niche && (
                            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] shrink-0">
                              {lead.niche}
                            </span>
                          )}
                        </div>
                        <div className="text-slate-400 space-y-0.5">
                          <div>
                            {loc || 'No city/state'} • {lead.phone || 'No phone'} • {lead.website || 'No website'}
                          </div>
                          {lead.yelpUrl && (
                            <div className="truncate text-rose-300/80">Yelp: {lead.yelpUrl}</div>
                          )}
                          {lead.googleMapsUrl && (
                            <div className={`truncate ${isSuggestedUnlink ? 'text-rose-300 font-medium' : 'text-sky-300/80'}`}>
                              Maps: {lead.googleMapsUrl}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  };

                  return (
                    <div
                      key={pair.pairKey}
                      className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 text-xs space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="font-semibold text-amber-300">{pair.reason}</div>
                        <span className={`px-2 py-0.5 rounded border text-[10px] font-semibold shrink-0 ${conflictBadge.cls}`}>
                          {conflictBadge.label}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11px]">
                        {renderLeadCard(pair.leadA, 'A', pair.suggestedMapsUnlinkSide === 'leadA')}
                        {renderLeadCard(pair.leadB, 'B', pair.suggestedMapsUnlinkSide === 'leadB')}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          disabled={isMutating}
                          onClick={() => handleMergePair(pair.leadA, pair.leadB)}
                          className="px-2.5 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-200 border border-indigo-500/30 text-[11px] font-semibold flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <GitMerge className="w-3.5 h-3.5" />
                          <span>Keep A &amp; Merge B</span>
                        </button>
                        <button
                          type="button"
                          disabled={isMutating}
                          onClick={() => handleMergePair(pair.leadB, pair.leadA)}
                          className="px-2.5 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-200 border border-indigo-500/30 text-[11px] font-semibold flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <GitMerge className="w-3.5 h-3.5" />
                          <span>Keep B &amp; Merge A</span>
                        </button>
                        {isMapsConflict && (
                          <>
                            <button
                              type="button"
                              disabled={isMutating}
                              onClick={() => handleUnlinkMaps(pair.leadA)}
                              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 border disabled:opacity-50 ${
                                pair.suggestedMapsUnlinkSide === 'leadA'
                                  ? 'bg-rose-600/30 hover:bg-rose-600/40 text-rose-200 border-rose-500/50'
                                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                              }`}
                            >
                              <Link2Off className="w-3.5 h-3.5" />
                              <span>
                                Clear Maps on A{pair.suggestedMapsUnlinkSide === 'leadA' ? ' (Suggested)' : ''}
                              </span>
                            </button>
                            <button
                              type="button"
                              disabled={isMutating}
                              onClick={() => handleUnlinkMaps(pair.leadB)}
                              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 border disabled:opacity-50 ${
                                pair.suggestedMapsUnlinkSide === 'leadB'
                                  ? 'bg-rose-600/30 hover:bg-rose-600/40 text-rose-200 border-rose-500/50'
                                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                              }`}
                            >
                              <Link2Off className="w-3.5 h-3.5" />
                              <span>
                                Clear Maps on B{pair.suggestedMapsUnlinkSide === 'leadB' ? ' (Suggested)' : ''}
                              </span>
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          disabled={isMutating}
                          onClick={() => handleDismissPair(pair)}
                          className="ml-auto px-2.5 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30 text-[11px] font-semibold flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>Mark Distinct</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : backups.length === 0 ? (
            <div className="py-12 text-center space-y-2">
              <Database className="w-10 h-10 text-slate-500 mx-auto" />
              <div className="text-sm font-bold text-white">No Cleanup Backups Yet</div>
              <p className="text-xs text-slate-400">
                Every consolidation automatically creates a reversible snapshot here so you can restore merged records anytime.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {backups.map((b) => (
                <div
                  key={b.batchId}
                  className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs"
                >
                  <div>
                    <div className="font-bold text-white font-mono">{b.batchId}</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {b.groupsCount} group(s), {b.removedCount} duplicate(s) archived • Executed by {b.executedBy || 'Admin'} on{' '}
                      {b.createdAt ? new Date(b.createdAt).toLocaleString() : '—'}
                    </div>
                  </div>
                  {b.restoredAt ? (
                    <span className="px-2.5 py-1 rounded bg-slate-800 text-slate-400 text-[11px] font-semibold">
                      Restored {new Date(b.restoredAt).toLocaleDateString()}
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => handleRestoreBatch(b.batchId)}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30 font-semibold flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Restore Batch</span>
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-800 bg-slate-900/60 flex flex-wrap items-center justify-between gap-3">
          <div className="text-[11px] text-slate-400">
            Consolidation merges missing fields &amp; reassigns all SMS, emails, calls, notes, tasks, and activities to the retained primary record.
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold"
            >
              Close
            </button>
            {activeTab === 'confirmed' && confirmedGroups.length > 0 && (
              <button
                type="button"
                disabled={selectedGroupKeys.size === 0 || isMutating}
                onClick={handleRunCleanup}
                className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>
                  {isMutating
                    ? 'Consolidating...'
                    : `Clean & Consolidate (${selectedGroupKeys.size} Group${selectedGroupKeys.size === 1 ? '' : 's'})`}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
