import React, { useState } from 'react';
import { Download, FileSpreadsheet, FileText, CheckCircle2, AlertCircle, Loader2, X } from 'lucide-react';
import { getAuthToken } from '../services/messagingService';

interface SMSExportModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const SMSExportModal: React.FC<SMSExportModalProps> = ({ isOpen, onClose }) => {
  const [filterType, setFilterType] = useState<'ALL' | 'SENT' | 'RECEIVED'>('ALL');
  const [fileFormat, setFileFormat] = useState<'csv' | 'xlsx'>('xlsx');
  const [isExporting, setIsExporting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  if (!isOpen) return null;

  async function handleExport() {
    setIsExporting(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const token = await getAuthToken();
      const headers: Record<string, string> = {};
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }

      const res = await fetch(`/api/sms/export?filter=${filterType}&format=${fileFormat}`, {
        method: 'GET',
        headers,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let errMsg = `Export failed (HTTP ${res.status})`;
        try {
          const parsed = JSON.parse(text);
          if (parsed?.error) errMsg = parsed.error;
        } catch {}
        throw new Error(errMsg);
      }

      const blob = await res.blob();
      const disposition = res.headers.get('content-disposition');
      let filename = `mca_sms_export_${filterType.toLowerCase()}_${new Date().toISOString().slice(0, 10)}.${fileFormat}`;
      if (disposition && disposition.includes('filename=')) {
        const match = disposition.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/);
        if (match && match[1]) {
          filename = match[1].replace(/['"]/g, '');
        }
      }

      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);

      setSuccessMessage(
        `Successfully exported ${filterType === 'ALL' ? 'All Messages' : filterType === 'SENT' ? 'Sent Messages' : 'Received Messages'} as ${fileFormat.toUpperCase()}.`
      );
      setTimeout(() => {
        onClose();
      }, 1500);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to export SMS data. Please try again.');
    } finally {
      setIsExporting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fadeIn">
      <div className="relative w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6 space-y-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-sky-500/15 border border-sky-500/30 text-sky-300">
              <Download className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-white tracking-tight">Export SMS Records</h2>
              <p className="text-xs text-slate-400">Download complete SMS database records</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
           aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        {errorMessage && (
          <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        {successMessage && (
          <div className="p-3 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{successMessage}</span>
          </div>
        )}

        <div className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-2">Message Filter</label>
            <div className="grid grid-cols-3 gap-2">
              {[
                { id: 'ALL', label: 'All Messages' },
                { id: 'SENT', label: 'Sent Only' },
                { id: 'RECEIVED', label: 'Received Only' },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilterType(tab.id as any)}
                  className={`py-2 px-3 rounded-xl text-xs font-semibold border transition-all ${
                    filterType === tab.id
                      ? 'bg-sky-600 border-sky-500 text-white shadow-md shadow-sky-600/30'
                      : 'bg-slate-950 border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-2">Export Format</label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setFileFormat('xlsx')}
                className={`flex items-center gap-3 p-3 rounded-xl border text-left transition-all ${
                  fileFormat === 'xlsx'
                    ? 'bg-emerald-950/40 border-emerald-500/60 ring-1 ring-emerald-500/40 text-white'
                    : 'bg-slate-950 border-slate-700 text-slate-300 hover:bg-slate-800'
                }`}
              >
                <FileSpreadsheet className={`w-5 h-5 ${fileFormat === 'xlsx' ? 'text-emerald-400' : 'text-slate-400'}`} />
                <div>
                  <div className="text-xs font-bold">Excel (.xlsx)</div>
                  <div className="text-[10px] text-slate-400">Formatted with headers & filters</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setFileFormat('csv')}
                className={`flex items-center gap-3 p-3 rounded-xl border text-left transition-all ${
                  fileFormat === 'csv'
                    ? 'bg-sky-950/40 border-sky-500/60 ring-1 ring-sky-500/40 text-white'
                    : 'bg-slate-950 border-slate-700 text-slate-300 hover:bg-slate-800'
                }`}
              >
                <FileText className={`w-5 h-5 ${fileFormat === 'csv' ? 'text-sky-400' : 'text-slate-400'}`} />
                <div>
                  <div className="text-xs font-bold">CSV (.csv)</div>
                  <div className="text-[10px] text-slate-400">UTF-8 comma-separated</div>
                </div>
              </button>
            </div>
          </div>

          <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-3 text-[11px] text-slate-400 space-y-1">
            <div className="font-semibold text-slate-300">Included Export Fields (19 columns):</div>
            <p>
              Company Name, Recipient, Phone Number, From Number, To Number, Direction, Message Content, Date, Time, Delivery Status, Status, Provider, Message ID, Lead ID, Assigned Rep, Campaign Name, Sender Number, Receiver Number, and Error Details.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={isExporting}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleExport}
            disabled={isExporting}
            className="px-5 py-2 rounded-xl bg-gradient-to-r from-sky-600 to-blue-600 hover:from-sky-500 hover:to-blue-500 text-white text-xs font-bold shadow-lg shadow-sky-600/30 flex items-center gap-2 transition-all disabled:opacity-50"
          >
            {isExporting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Exporting Records...</span>
              </>
            ) : (
              <>
                <Download className="w-4 h-4" />
                <span>Download Export</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
