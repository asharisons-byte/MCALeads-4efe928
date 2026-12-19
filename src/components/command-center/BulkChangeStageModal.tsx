import React, { useState, useEffect, useRef } from 'react';
import { X, ArrowUpRight, AlertCircle } from 'lucide-react';
import { PipelineStage } from '../../types';
import type { BulkStageUpdateResult } from '../../utils/leadSelection';

interface BulkChangeStageModalProps {
  isOpen: boolean;
  onClose: () => void;
  selectedCount: number;
  onConfirm: (stage: PipelineStage) => Promise<BulkStageUpdateResult | void> | void;
}

const VALID_STAGES: PipelineStage[] = [
  'New Lead',
  'Contacted',
  'Audit Sent',
  'Proposal Sent',
  'Won',
  'Retainer',
  'Fail SMS',
  'Archived',
];

export const BulkChangeStageModal: React.FC<BulkChangeStageModalProps> = ({
  isOpen,
  onClose,
  selectedCount,
  onConfirm,
}) => {
  const [selectedStage, setSelectedStage] = useState<PipelineStage>('Archived');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitLockRef = useRef(false);
  const selectRef = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    if (!isOpen) {
      submitLockRef.current = false;
      setIsSubmitting(false);
      setError(null);
      return;
    }

    setError(null);
    const focusTimer = window.setTimeout(() => {
      selectRef.current?.focus();
    }, 0);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitLockRef.current) {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const submitStageChange = async () => {
    if (submitLockRef.current || isSubmitting || selectedCount === 0) return;
    submitLockRef.current = true;
    setIsSubmitting(true);
    setError(null);
    try {
      const result = await onConfirm(selectedStage);
      if (result && result.success === false) {
        setError(result.error || result.message || 'Failed to update stage.');
        return;
      }
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to update stage.');
    } finally {
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitStageChange();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-mca-hover/50 backdrop-blur-xs p-4">
      <form
        onSubmit={handleFormSubmit}
        className="bg-mca-card rounded-xl max-w-sm w-full p-6 shadow-xl border border-white/10 space-y-4"
      >
        <div className="flex items-center justify-between pb-3 border-b border-white/5">
          <h3 className="font-bold text-base text-white flex items-center gap-2">
            <ArrowUpRight className="w-4 h-4 text-indigo-400" />
            Change Stage
          </h3>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="p-1 rounded-lg text-slate-500 hover:text-slate-300 disabled:opacity-50"
           aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="space-y-4">
          <p className="text-xs text-slate-400">
            Change stage for <strong>{selectedCount}</strong> selected{' '}
            {selectedCount === 1 ? 'lead' : 'leads'}.
          </p>

          <div className="space-y-1.5">
            <label htmlFor="bulk-change-stage-select" className="text-xs font-semibold text-slate-200">
              New Stage
            </label>
            <select
              id="bulk-change-stage-select"
              ref={selectRef}
              value={selectedStage}
              disabled={isSubmitting}
              onChange={(e) => setSelectedStage(e.target.value as PipelineStage)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitStageChange();
                }
              }}
              className="w-full px-3 py-2 rounded-lg border border-white/10 text-xs bg-mca-card text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500"
             aria-label="Selected stage">
              {VALID_STAGES.map((stage) => (
                <option key={stage} value={stage}>
                  {stage}
                </option>
              ))}
            </select>
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
              <AlertCircle className="w-4 h-4 text-rose-400 flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <div className="pt-3 border-t border-white/5 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-white/10 text-slate-200 text-xs disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSubmitting || selectedCount === 0}
            className="px-5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
          >
            {isSubmitting ? 'Updating...' : 'Confirm Change'}
          </button>
        </div>
      </form>
    </div>
  );
};
