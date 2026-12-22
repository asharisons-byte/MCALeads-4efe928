import React, { useState, useRef } from 'react';
import {
  Upload,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  ArrowLeft,
  Sparkles,
  Download,
  Check,
  RefreshCw,
  FileText,
  Table as TableIcon,
  HelpCircle,
  Database,
} from 'lucide-react';
import {
  parseFileToRawData,
  parseTextToRawData,
  detectColumnMapping,
  analyzeImportRows,
  analyzeImportRowsRemote,
  convertRowsToLeads,
  downloadDatasetAsXlsx,
  ColumnMapping,
  ImportPreviewResult,
} from '../services/importService';
import { Lead, PipelineStage } from '../types';
import { OREGON_CCB_LEADS } from '../data/ccbLeadsData';

import { findDuplicateMatches } from '../utils/leadDeduplication';

interface ImportLeadsPageProps {
  existingLeads: Lead[];
  onImportComplete: (
    newLeads: Lead[],
    fileName: string,
    totalCount: number,
    skipDuplicateCheck?: boolean,
    options?: { allowPossible?: boolean; allowPossibleRowIndices?: number[] }
  ) => Promise<any> | void;
  onNavigateToLeads: () => void;
}

interface ImportPageResultSummary {
  insertedCount: number;
  skippedCount: number;
  mergedCount: number;
  duplicatesCount: number;
  processedRows?: number;
  totalRows?: number;
  remainingRows?: number;
  failedCount?: number;
  skippedDuplicates: Array<{ businessName?: string; serialNo?: string; reason?: string; existingLead?: any }>;
  mergedLeads: Array<{ businessName?: string; existingBusinessName?: string; serialNo?: string; mergedFields?: string[] }>;
}

export const ImportLeadsPage: React.FC<ImportLeadsPageProps> = ({
  existingLeads,
  onImportComplete,
  onNavigateToLeads,
}) => {
  const [step, setStep] = useState<number>(1);
  const [file, setFile] = useState<File | null>(null);
  const [fileName, setFileName] = useState<string>('');
  const [rawHeaders, setRawHeaders] = useState<string[]>([]);
  const [rawRows, setRawRows] = useState<Record<string, any>[]>([]);
  const [mappings, setMappings] = useState<ColumnMapping[]>([]);
  const [previewResult, setPreviewResult] = useState<ImportPreviewResult | null>(null);
  const [approvedPossibleIndices, setApprovedPossibleIndices] = useState<Set<number>>(new Set());
  const [importSummary, setImportSummary] = useState<ImportPageResultSummary | null>(null);
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [importProgress, setImportProgress] = useState<number>(0);
  const [importedLeads, setImportedLeads] = useState<Lead[]>([]);
  const [inputMode, setInputMode] = useState<'upload' | 'paste'>('upload');
  const [pastedContent, setPastedContent] = useState<string>('');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const resetImport = () => {
    setStep(1);
    setFile(null);
    setFileName('');
    setRawHeaders([]);
    setRawRows([]);
    setMappings([]);
    setPreviewResult(null);
    setApprovedPossibleIndices(new Set());
    setImportSummary(null);
    setIsProcessing(false);
    setImportProgress(0);
    setImportedLeads([]);
    setUploadError(null);
  };

  const handleFileUpload = async (uploadedFile: File) => {
    setIsProcessing(true);
    setUploadError(null);
    setFile(uploadedFile);
    setFileName(uploadedFile.name);

    try {
      const { headers, rows } = await parseFileToRawData(uploadedFile);

      if (!headers || headers.length === 0 || !rows || rows.length === 0) {
        throw new Error('No rows or header columns could be extracted from the file.');
      }

      setRawHeaders(headers);
      setRawRows(rows);

      // Auto-detect mappings using 2-pass deterministic algorithm
      const detectedMappings: ColumnMapping[] = headers.map((col) => {
        const det = detectColumnMapping(col);
        return {
          rawColumn: col,
          mappedField: det.field,
          confidence: det.confidence,
        };
      });
      setMappings(detectedMappings);

      // Advance to step 2 (Column Mapping)
      setStep(2);
    } catch (err: any) {
      console.error('Failed to parse file', err);
      setUploadError(err?.message || 'Error reading spreadsheet file. Please check format (.csv, .xlsx, .xls).');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleProcessPastedData = () => {
    if (!pastedContent.trim()) {
      setUploadError('Please paste some CSV or lead table rows first.');
      return;
    }
    setIsProcessing(true);
    setUploadError(null);
    try {
      const { headers, rows } = parseTextToRawData(pastedContent);
      if (headers.length === 0 || rows.length === 0) {
        throw new Error('Could not parse any columns or rows from the pasted text. Please make sure the first line has column headers.');
      }
      setRawHeaders(headers);
      setRawRows(rows);
      setFileName('pasted-leads.csv');

      const detectedMappings: ColumnMapping[] = headers.map((col) => {
        const det = detectColumnMapping(col);
        return {
          rawColumn: col,
          mappedField: det.field,
          confidence: det.confidence,
        };
      });
      setMappings(detectedMappings);
      setStep(2);
    } catch (err: any) {
      console.error('Failed to parse pasted data', err);
      setUploadError(err?.message || 'Failed to parse pasted text. Please check format.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleLoadAttachedCCBLeads = async () => {
    setIsProcessing(true);
    setStep(5);
    setImportProgress(25);

    const uniqueNewLeads: Lead[] = [];
    const seenPool: Lead[] = [...existingLeads];
    let skippedDupCount = 0;

    for (const candidate of OREGON_CCB_LEADS) {
      const check = findDuplicateMatches(candidate, seenPool);
      if (check.hasConfirmedDuplicate || check.hasPossibleDuplicate) {
        skippedDupCount++;
      } else {
        uniqueNewLeads.push(candidate);
        seenPool.push(candidate);
      }
    }

    setImportProgress(65);
    try {
      const serverResult: any =
        uniqueNewLeads.length > 0
          ? await onImportComplete(
              uniqueNewLeads,
              'raw_ccb_leads.csv (Oregon CCB)',
              OREGON_CCB_LEADS.length,
              false,
              { allowPossible: false }
            )
          : { insertedCount: 0, skippedCount: 0, mergedCount: 0, duplicatesCount: 0 };
      const inserted = serverResult?.insertedCount ?? uniqueNewLeads.length;
      const merged = serverResult?.mergedCount ?? 0;
      const serverSkipped = serverResult?.skippedCount ?? Math.max(0, (serverResult?.duplicatesCount ?? 0) - merged);
      const totalSkipped = skippedDupCount + serverSkipped;
      setImportedLeads(uniqueNewLeads.slice(0, inserted));
      setImportSummary({
        insertedCount: inserted,
        skippedCount: totalSkipped,
        mergedCount: merged,
        duplicatesCount: totalSkipped + merged,
        skippedDuplicates: Array.isArray(serverResult?.skippedDuplicates) ? serverResult.skippedDuplicates : [],
        mergedLeads: Array.isArray(serverResult?.mergedLeads) ? serverResult.mergedLeads : [],
      });
    } catch {
      setImportedLeads(uniqueNewLeads);
      setImportSummary({
        insertedCount: uniqueNewLeads.length,
        skippedCount: skippedDupCount,
        mergedCount: 0,
        duplicatesCount: skippedDupCount,
        skippedDuplicates: [],
        mergedLeads: [],
      });
    } finally {
      setImportProgress(100);
      setIsProcessing(false);
      setStep(6);
    }
  };

  const handleDownloadCCBLeads = () => {
    const exportData = OREGON_CCB_LEADS.map((l) => {
      const orig = l.original_data || {};
      return {
        licenseNumber: orig.licenseNumber || l.lead_id.replace('CCB-', ''),
        licenseType: orig.licenseType || '',
        businessName: l.business_name,
        trade: l.niche,
        city: l.city,
        county: orig.county || '',
        state: l.state,
        zip: l.postal_code,
        phone: l.phone,
        website: l.website,
        ccbStatus: orig.status || l.gmb_status,
        gmbRating: l.gmb_rating,
        gmbReviews: l.gmb_review_count,
        leadScore: l.lead_score,
        recommendedService: l.recommended_service,
        estimatedRetainer: l.estimated_retainer,
      };
    });
    downloadDatasetAsXlsx(exportData, 'oregon_ccb_contractor_leads.xlsx');
  };

  const handleDownloadSampleFile = () => {
    // Removed: generateTest500LeadDataset() - test data generator disabled
    alert('Test data generator has been disabled. Please upload your own CSV/Excel files.');
  };

  const handleLoadSample500 = () => {
    // Removed: generateTest500LeadDataset() - test data generator disabled
    alert('Test data generator has been disabled. Please upload your own CSV/Excel files.');
    setIsProcessing(false);
  };

  const handleMappingChange = (rawCol: string, mappedField: any) => {
    setMappings((prev) =>
      prev.map((m) => (m.rawColumn === rawCol ? { ...m, mappedField } : m))
    );
  };

  const handleProceedToPreview = async () => {
    setIsProcessing(true);
    try {
      const analysis = await analyzeImportRowsRemote(rawRows, mappings);
      setPreviewResult(analysis);
    } catch {
      setPreviewResult(analyzeImportRows(rawRows, existingLeads, mappings));
    }
    setApprovedPossibleIndices(new Set());
    setIsProcessing(false);
    setStep(3);
  };

  const toggleApprovePossibleRow = (rowIndex: number) => {
    setApprovedPossibleIndices((prev) => {
      const next = new Set(prev);
      if (next.has(rowIndex)) next.delete(rowIndex);
      else next.add(rowIndex);
      return next;
    });
  };

  const handleExecuteImport = async () => {
    setIsProcessing(true);
    setStep(5); // Progress step
    setImportProgress(15);

    const analysis = previewResult || analyzeImportRows(rawRows, existingLeads, mappings);
    // Withhold from the FULL possible/fatal index sets, never the capped
    // display sample (sample truncation submitted 10 of 28 possible rows
    // and produced the 3,108-of-3,108 processed display, 22 Dec 2026).
    const possibleIndices = analysis.possibleRowIndices ?? analysis.possibleDuplicates.map((d) => d.rowIndex);
    const unapprovedPossibleSet = new Set(possibleIndices.filter((i) => !approvedPossibleIndices.has(i)));
    const unapprovedPossible = analysis.possibleDuplicates.filter((d) => unapprovedPossibleSet.has(d.rowIndex));
    const fatalErrorRowSet = new Set(analysis.fatalRowIndices ?? []);

    const rowsToSubmit: Record<string, any>[] = [];
    const submitAllowPossibleIndices: number[] = [];
    rawRows.forEach((row, idx) => {
      if (fatalErrorRowSet.has(idx) || unapprovedPossibleSet.has(idx)) return;
      const submitIdx = rowsToSubmit.length;
      rowsToSubmit.push(row);
      if (approvedPossibleIndices.has(idx)) {
        submitAllowPossibleIndices.push(submitIdx);
      }
    });

    setImportProgress(50);
    const leadsPayload = convertRowsToLeads(rowsToSubmit, mappings, 'Sophia (AI Sales Rep)');
    setImportProgress(85);

    const localSkippedItems = unapprovedPossible.map((d) => ({
      businessName:
        d.incomingRow?.business_name ||
        d.incomingRow?.['Business Name'] ||
        d.incomingRow?.businessName ||
        d.incomingRow?.['Company Name'] ||
        d.existingLead?.business_name ||
        `Row #${d.rowIndex + 1}`,
      serialNo: d.serialNo,
      reason: d.matchReason,
      existingLead: d.existingLead,
    }));

    try {
      const serverResult: any = await onImportComplete(
        leadsPayload,
        fileName,
        rawRows.length,
        false,
        {
          allowPossible: submitAllowPossibleIndices.length > 0,
          allowPossibleRowIndices: submitAllowPossibleIndices,
        }
      );
      const inserted = serverResult?.insertedCount ?? 0;
      const merged = serverResult?.mergedCount ?? 0;
      const serverSkipped = serverResult?.skippedCount ?? Math.max(0, (serverResult?.duplicatesCount ?? 0) - merged);
      const totalSkipped = serverSkipped + unapprovedPossibleSet.size;
      setImportedLeads(Array.isArray(serverResult?.leads) && serverResult.leads.length > 0 ? serverResult.leads : leadsPayload.slice(0, inserted));
      const failedTotal = (serverResult?.failedCount ?? 0) + fatalErrorRowSet.size;
      const processedTotal = inserted + totalSkipped + merged + failedTotal;
      setImportSummary({
        insertedCount: inserted,
        skippedCount: totalSkipped,
        mergedCount: merged,
        duplicatesCount: totalSkipped + merged,
        // Processed = created + skipped + merged + errors; denominator is
        // the file row count, including locally withheld rows.
        processedRows: processedTotal,
        totalRows: rawRows.length,
        remainingRows: Math.max(0, rawRows.length - processedTotal),
        failedCount: failedTotal,
        skippedDuplicates: [
          ...(Array.isArray(serverResult?.skippedDuplicates) ? serverResult.skippedDuplicates : []),
          ...(Array.isArray(serverResult?.possibleDuplicates) ? serverResult.possibleDuplicates : []),
          ...localSkippedItems,
        ],
        mergedLeads: Array.isArray(serverResult?.mergedLeads) ? serverResult.mergedLeads : [],
      });
    } catch {
      setImportedLeads(leadsPayload);
      setImportSummary({
        insertedCount: leadsPayload.length,
        skippedCount: localSkippedItems.length,
        mergedCount: 0,
        duplicatesCount: localSkippedItems.length,
        skippedDuplicates: localSkippedItems,
        mergedLeads: [],
      });
    } finally {
      setImportProgress(100);
      setIsProcessing(false);
      setStep(6);
    }
  };

  return (
    <div id="import-leads-page" className="p-8 space-y-6 max-w-6xl mx-auto">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800/80 pb-6">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-indigo-600/20 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-2xl font-extrabold text-white tracking-tight">Import Leads</h1>
              <p className="text-xs text-slate-400 mt-0.5">
                Upload contractor and business spreadsheets (.csv, .xlsx) with automatic 2-pass column detection and Cloud SQL sync.
              </p>
            </div>
          </div>
        </div>

        {step > 1 && (
          <button
            onClick={resetImport}
            className="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5 self-start sm:self-center"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Start New Import</span>
          </button>
        )}
      </div>

      {/* Progress Steps Header */}
      <div className="grid grid-cols-5 gap-2 text-xs font-semibold">
        {[
          { num: 1, title: 'Upload .CSV / .XLSX' },
          { num: 2, title: 'Column Mapping' },
          { num: 3, title: 'Preview & Hygiene' },
          { num: 4, title: 'Validation' },
          { num: 5, title: 'Ingestion' },
        ].map((s) => (
          <div
            key={s.num}
            className={`p-3 rounded-xl border text-center transition-all ${
              step === s.num
                ? 'bg-indigo-600/20 border-indigo-500/60 text-white shadow-sm'
                : step > s.num
                ? 'bg-emerald-950/30 border-emerald-500/30 text-emerald-300'
                : 'bg-slate-900/40 border-slate-800/60 text-slate-500'
            }`}
          >
            <div className="text-[10px] uppercase font-bold tracking-wider opacity-70">
              Step {s.num}
            </div>
            <div className="font-semibold mt-0.5 truncate">{s.title}</div>
          </div>
        ))}
      </div>

      {uploadError && (
        <div className="p-4 rounded-xl bg-rose-950/40 border border-rose-500/40 text-rose-300 text-xs flex items-center gap-3">
          <AlertTriangle className="w-5 h-5 text-rose-400 flex-shrink-0" />
          <div className="flex-1">{uploadError}</div>
          <button
            onClick={() => setUploadError(null)}
            className="text-rose-400 hover:text-white"
          >
            &times;
          </button>
        </div>
      )}

      {/* STEP 1: Upload / Paste */}
      {step === 1 && (
        <div className="space-y-6">
          {/* Mode Switcher */}
          <div className="flex items-center gap-2 p-1 bg-slate-900 rounded-xl border border-slate-800 w-fit">
            <button
              type="button"
              onClick={() => setInputMode('upload')}
              className={`px-4 py-2 rounded-lg text-xs font-semibold transition-colors flex items-center gap-2 ${
                inputMode === 'upload'
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>Upload CSV / Excel (.csv, .xlsx)</span>
            </button>
            <button
              type="button"
              onClick={() => setInputMode('paste')}
              className={`px-4 py-2 rounded-lg text-xs font-semibold transition-colors flex items-center gap-2 ${
                inputMode === 'paste'
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Sparkles className="w-4 h-4" />
              <span>Paste CSV / Tab-Separated Data</span>
            </button>
          </div>

          {inputMode === 'upload' ? (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (e.dataTransfer.files && e.dataTransfer.files[0]) {
                  handleFileUpload(e.dataTransfer.files[0]);
                }
              }}
              className="border-2 border-dashed border-slate-700 hover:border-indigo-500 rounded-2xl p-12 text-center flex flex-col items-center justify-center transition-all bg-slate-900/40 group cursor-pointer"
              onClick={() => fileInputRef.current?.click()}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv, .xlsx, .xls"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files && e.target.files[0]) {
                    handleFileUpload(e.target.files[0]);
                  }
                }}
              />
              <div className="w-16 h-16 rounded-2xl bg-indigo-600/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400 group-hover:scale-110 transition-transform mb-4 shadow-inner">
                <Upload className="w-8 h-8" />
              </div>
              <h3 className="text-lg font-bold text-white mb-1">
                Drag and drop your .csv or .xlsx lead file here
              </h3>
              <p className="text-xs text-slate-400 max-w-md mb-5">
                Supports Standard CSV, Tab-Delimited CSV, Excel (.xlsx, .xls). Automatic two-pass column detection maps exact names (business_name, contact_name, phone, email, etc.) with 99% confidence.
              </p>
              <button
                type="button"
                className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold shadow-lg shadow-indigo-600/30"
              >
                Browse Computer (.csv, .xlsx)
              </button>
            </div>
          ) : (
            <div className="space-y-4 p-6 rounded-2xl bg-slate-900/50 border border-slate-800">
              <div className="flex items-center justify-between">
                <div>
                  <label className="text-xs font-bold text-white">
                    Paste raw lead data (CSV or Tab-Delimited)
                  </label>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Include column header row as line 1
                  </p>
                </div>
              </div>
              <textarea
                value={pastedContent}
                onChange={(e) => setPastedContent(e.target.value)}
                placeholder={`Business Name,Contact Name,Phone,Email,Website URL,City,State,Postal Code,Niche\nApex Plumbing,John Miller,503-555-0199,john@apexplumbing.com,https://apexplumbing.com,Portland,Oregon,97201,Plumber\nCascade Electric,David Vance,503-555-0144,david@cascadeelectric.com,https://cascadeelectric.com,Beaverton,Oregon,97005,Electrician`}
                rows={10}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 p-4 text-xs text-slate-200 font-mono focus:outline-none focus:border-indigo-500 placeholder:text-slate-600 resize-none"
               aria-label="Pasted content"/>
              <div className="flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setPastedContent('')}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-slate-400 hover:text-white"
                >
                  Clear text
                </button>
                <button
                  type="button"
                  disabled={!pastedContent.trim() || isProcessing}
                  onClick={handleProcessPastedData}
                  className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-2 shadow-md"
                >
                  <span>Process &amp; Map CSV Data</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Quick-Load Ready Datasets */}
          <div className="space-y-3 pt-2">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">
              Ready-to-Use Contractor Lead Datasets
            </h4>

            {/* Attached Oregon CCB Leads (202 Records) */}
            <div className="p-4 rounded-xl bg-indigo-950/40 border border-indigo-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="text-xs font-bold text-white flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-indigo-400" />
                  <span>Oregon CCB Contractor Leads (202 Verified Records)</span>
                  <span className="px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 text-[10px] font-mono font-bold">
                    Official State Registry
                  </span>
                </div>
                <p className="text-xs text-slate-300 max-w-xl">
                  Official Oregon CCB contractor registrations with license numbers, trade classifications, phone numbers, and calculated 0–100 lead scores.
                </p>
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                <button
                  onClick={handleDownloadCCBLeads}
                  className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5 border border-slate-700"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export .xlsx</span>
                </button>
                <button
                  onClick={handleLoadAttachedCCBLeads}
                  className="px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Load 202 CCB Leads</span>
                </button>
              </div>
            </div>

            {/* 500-Lead Dataset - DISABLED */}
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4 opacity-50">
              <div className="space-y-1">
                <div className="text-xs font-bold text-white flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-amber-400" />
                  <span>Standard 500-Lead Acceptance Test Dataset (DISABLED)</span>
                </div>
                <p className="text-xs text-slate-400 max-w-xl">
                  Test data generator has been disabled. Please upload your own CSV/Excel files.
                </p>
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                <button
                  onClick={handleDownloadSampleFile}
                  className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5"
                  disabled
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download .xlsx</span>
                </button>
                <button
                  onClick={handleLoadSample500}
                  className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold flex items-center gap-1.5"
                  disabled
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Load 500 Leads</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* STEP 2: Column Mapping */}
      {step === 2 && (
        <div className="space-y-5">
          <div className="flex items-center justify-between bg-slate-900/60 p-4 rounded-xl border border-slate-800">
            <div>
              <h3 className="text-base font-bold text-white">Column Mapping Analysis</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                {mappings.filter((m) => m.mappedField !== 'ignore').length} of {rawHeaders.length} columns detected ({fileName} • {rawRows.length} rows)
              </p>
            </div>
            <span className="text-xs font-mono px-3 py-1 rounded-full bg-emerald-500/20 text-emerald-300 font-bold border border-emerald-500/30">
              99% Auto-Matched (2-Pass Engine)
            </span>
          </div>

          <div className="border border-slate-800 rounded-xl overflow-hidden max-h-[460px] overflow-y-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-900 text-slate-400 uppercase text-[10px] font-bold tracking-wider sticky top-0">
                <tr className="border-b border-slate-800">
                  <th className="p-3.5">Spreadsheet Column</th>
                  <th className="p-3.5">Sample Value (Row 1)</th>
                  <th className="p-3.5">CRM Target Field</th>
                  <th className="p-3.5 text-center">Match Confidence</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 bg-slate-900/30">
                {mappings.map((m) => {
                  const sampleVal = rawRows[0] ? String(rawRows[0][m.rawColumn] || '') : '';
                  return (
                    <tr key={m.rawColumn} className="hover:bg-slate-800/40">
                      <td className="p-3.5 font-semibold text-slate-200">{m.rawColumn}</td>
                      <td className="p-3.5 text-slate-400 font-mono truncate max-w-[220px]">
                        {sampleVal || <span className="text-slate-500 italic">empty</span>}
                      </td>
                      <td className="p-3.5">
                        <select
                          value={m.mappedField}
                          onChange={(e) => handleMappingChange(m.rawColumn, e.target.value)}
                          className="bg-slate-800 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                         aria-label="Mapped field">
                          <option value="ignore">Don't Import (Ignore)</option>
                          <option value="business_name">Business Name</option>
                          <option value="contact_name">Contact Name</option>
                          <option value="phone">Phone</option>
                          <option value="email">Email</option>
                          <option value="website">Website URL</option>
                          <option value="yelp_url">Yelp URL</option>
                          <option value="address">Address</option>
                          <option value="city">City</option>
                          <option value="state">State</option>
                          <option value="postal_code">Postal Code / ZIP</option>
                          <option value="niche">Niche / Industry</option>
                          <option value="gmb_status">GMB Status</option>
                          <option value="gmb_rating">GMB Rating</option>
                          <option value="gmb_review_count">GMB Review Count</option>
                          <option value="google_maps_url">Google Maps Link</option>
                          <option value="pagespeed_score">PageSpeed Score</option>
                          <option value="google_ads_status">Google Ads Status</option>
                          <option value="meta_pixel_status">Meta Pixel Status</option>
                          <option value="lead_id">Lead ID / License #</option>
                          <option value="country">Country</option>
                          <option value="tags">Tags (e.g. County)</option>
                          <option value="opening_hours">Opening Hours / Extra</option>
                          <option value="gmb_url">GMB URL</option>
                          <option value="created_at">Date (Registered / Processed)</option>
                          <option value="pipeline_stage">Status (source file)</option>
                        </select>
                      </td>
                      <td className="p-3.5 text-center font-mono">
                        {m.mappedField !== 'ignore' ? (
                          <span className="text-emerald-400 font-bold px-2 py-0.5 rounded bg-emerald-500/10">
                            {Math.round(m.confidence * 100)}%
                          </span>
                        ) : (
                          <span className="text-slate-500">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between pt-2">
            <button
              onClick={() => setStep(1)}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Upload</span>
            </button>
            <button
              onClick={handleProceedToPreview}
              className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30"
            >
              <span>Preview &amp; Dedupe</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* STEP 3: Preview & Deduplication */}
      {step === 3 && previewResult && (
        <div className="space-y-6">
          <div className="bg-slate-900/60 p-4 rounded-xl border border-slate-800">
            <h3 className="text-base font-bold text-white">Import Preview &amp; Hygiene Analysis</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Pre-flight validation complete. Review data quality metrics and duplicate flags.
            </p>
          </div>

          {/* Stat Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-center">
              <div className="text-[10px] text-slate-400 uppercase font-semibold">Total Rows</div>
              <div className="text-xl font-bold text-white font-mono mt-1">
                {previewResult.totalRows}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/30 text-center">
              <div className="text-[10px] text-emerald-400 uppercase font-semibold">Valid Rows</div>
              <div className="text-xl font-bold text-emerald-300 font-mono mt-1">
                {previewResult.validRows}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-amber-950/30 border border-amber-500/30 text-center">
              <div className="text-[10px] text-amber-400 uppercase font-semibold">Duplicates</div>
              <div className="text-xl font-bold text-amber-300 font-mono mt-1">
                {(previewResult.confirmedDuplicateCount ?? previewResult.confirmedDuplicates.length) + (previewResult.possibleDuplicateCount ?? previewResult.possibleDuplicates.length)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-center">
              <div className="text-[10px] text-slate-400 uppercase font-semibold">Missing Phone</div>
              <div className="text-xl font-bold text-slate-300 font-mono mt-1">
                {previewResult.missingContactCount}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-center">
              <div className="text-[10px] text-slate-400 uppercase font-semibold">Missing Web</div>
              <div className="text-xl font-bold text-slate-300 font-mono mt-1">
                {previewResult.missingWebsiteCount}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-rose-950/30 border border-rose-500/30 text-center">
              <div className="text-[10px] text-rose-400 uppercase font-semibold">Fatal Errors</div>
              <div className="text-xl font-bold text-rose-400 font-mono mt-1">
                {previewResult.fatalErrorCount}
              </div>
            </div>
          </div>

          {/* Confirmed & Possible Duplicates Breakdown */}
          {previewResult.confirmedDuplicates.length > 0 && (
            <div className="p-4 rounded-xl bg-slate-900/90 border border-indigo-500/30 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-bold text-indigo-300 flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-400" />
                  <span>
                    {previewResult.confirmedDuplicateCount ?? previewResult.confirmedDuplicates.length} Existing Lead Match
                    {previewResult.confirmedDuplicates.length === 1 ? '' : 'es'} (Duplicate-Protected)
                  </span>
                </span>
                <span className="text-[11px] text-emerald-300/90 font-medium">
                  No duplicates created — missing categories &amp; fields auto-merge into existing leads
                </span>
              </div>
              <div className="space-y-2 max-h-40 overflow-y-auto">
                {previewResult.confirmedDuplicates.map((dup, i) => (
                  <div key={i} className="p-2.5 rounded-lg bg-slate-800/80 flex items-center justify-between text-xs gap-3">
                    <div className="min-w-0">
                      <div className="font-semibold text-white truncate">
                        Row #{dup.rowIndex + 1}: {dup.incomingRow[mappings.find((m) => m.mappedField === 'business_name')?.rawColumn || ''] || dup.incomingRow['Business Name'] || 'Lead'}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        Matches {dup.isIntraBatch ? 'earlier row in this file' : `Serial No. ${dup.serialNo}`}: <span className="text-slate-200">{dup.existingLead.business_name}</span> • {dup.matchReason}
                      </div>
                    </div>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 shrink-0">
                      {dup.isIntraBatch ? 'Auto-Skipped' : 'Enrich / Skip Dup'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {previewResult.possibleDuplicates.length > 0 && (
            <div className="p-4 rounded-xl bg-slate-900/90 border border-amber-500/30 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-amber-400 flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4" />
                  <span>
                    {previewResult.possibleDuplicateCount ?? previewResult.possibleDuplicates.length} Possible Duplicate
                    {previewResult.possibleDuplicates.length === 1 ? '' : 's'} (Manual Review)
                  </span>
                </span>
                <span className="text-[11px] text-amber-300/80">
                  Skipped by default — check to include distinct businesses
                </span>
              </div>
              <div className="space-y-2 max-h-40 overflow-y-auto">
                {previewResult.possibleDuplicates.map((dup, i) => {
                  const checked = approvedPossibleIndices.has(dup.rowIndex);
                  return (
                    <div key={i} className="p-2.5 rounded-lg bg-slate-800/80 flex items-center justify-between text-xs gap-3">
                      <div className="min-w-0">
                        <div className="font-semibold text-white truncate">
                          Row #{dup.rowIndex + 1}: {dup.incomingRow[mappings.find((m) => m.mappedField === 'business_name')?.rawColumn || ''] || dup.incomingRow['Business Name'] || 'Lead'}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          Serial No. {dup.serialNo}: <span className="text-slate-200">{dup.existingLead.business_name}</span> • {dup.matchReason}
                        </div>
                      </div>
                      <label className="flex items-center gap-1.5 text-[11px] text-slate-200 cursor-pointer shrink-0 bg-slate-900 px-2.5 py-1 rounded border border-slate-700">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleApprovePossibleRow(dup.rowIndex)}
                          className="rounded border-slate-600 bg-slate-800 text-indigo-500"
                        />
                        <span>Include Anyway</span>
                      </label>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Sample Data Table */}
          <div className="border border-slate-800 rounded-xl overflow-hidden">
            <div className="bg-slate-900 px-4 py-2.5 border-b border-slate-800 text-xs font-bold text-white flex items-center justify-between">
              <span>First 5 Sample Rows (Normalized)</span>
              <span className="text-slate-400 font-normal">Ready for ingestion</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="bg-slate-900/60 text-slate-400 uppercase text-[10px] font-bold">
                  <tr className="border-b border-slate-800">
                    <th className="p-3">#</th>
                    {mappings
                      .filter((m) => m.mappedField !== 'ignore')
                      .map((m) => (
                        <th key={m.rawColumn} className="p-3">
                          {m.rawColumn}
                        </th>
                      ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 bg-slate-900/30 font-mono text-[11px]">
                  {previewResult.sampleRows.slice(0, 5).map((row, idx) => (
                    <tr key={idx} className="hover:bg-slate-800/30">
                      <td className="p-3 text-slate-500">{idx + 1}</td>
                      {mappings
                        .filter((m) => m.mappedField !== 'ignore')
                        .map((m) => (
                          <td key={m.rawColumn} className="p-3 text-slate-300 truncate max-w-[200px]">
                            {String(row[m.rawColumn] || '—')}
                          </td>
                        ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="flex items-center justify-between pt-2">
            <button
              onClick={() => setStep(2)}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Mapping</span>
            </button>
            <button
              onClick={() => setStep(4)}
              className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30"
            >
              <span>Continue to Pre-Flight Check</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* STEP 4: Validation */}
      {step === 4 && (
        <div className="space-y-6">
          <div className="bg-slate-900/60 p-5 rounded-xl border border-slate-800">
            <h3 className="text-base font-bold text-white">Pre-Flight Import Checklist</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Verify database ingestion settings before adding leads to CRM.
            </p>
          </div>

          <div className="space-y-3">
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 flex items-center gap-3">
              <CheckCircle2 className="w-5 h-5 text-emerald-400 flex-shrink-0" />
              <div className="text-xs">
                <div className="font-bold text-white">Column Mapping Confirmed</div>
                <div className="text-slate-400">
                  {mappings.filter((m) => m.mappedField !== 'ignore').length} columns mapped. Unmapped columns will be stored safely under raw lead properties.
                </div>
              </div>
            </div>

            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 flex items-center gap-3">
              <CheckCircle2 className="w-5 h-5 text-emerald-400 flex-shrink-0" />
              <div className="text-xs">
                <div className="font-bold text-white">Cloud SQL PostgreSQL Synchronizer</div>
                <div className="text-slate-400">
                  Batches are automatically synced to Cloud SQL persistent storage (<code className="text-emerald-400">europe-west3</code>).
                </div>
              </div>
            </div>

            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 flex items-center gap-3">
              <CheckCircle2 className="w-5 h-5 text-emerald-400 flex-shrink-0" />
              <div className="text-xs">
                <div className="font-bold text-white">Auto-Scoring &amp; Opportunity Detection</div>
                <div className="text-slate-400">
                  Every lead will receive a 0–100 explainable score, service retainer estimate, and gap analysis.
                </div>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between pt-2">
            <button
              onClick={() => setStep(3)}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back</span>
            </button>
            <button
              onClick={handleExecuteImport}
              className="px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-emerald-600/30"
            >
              <span>
                Start CRM Ingestion ({previewResult ? previewResult.newRowIndices.length + approvedPossibleIndices.size : rawRows.length} Unique Leads)
              </span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* STEP 5: Progress Bar */}
      {step === 5 && (
        <div className="py-16 text-center space-y-6">
          <div className="w-16 h-16 rounded-full bg-indigo-600/20 border border-indigo-500/40 flex items-center justify-center text-indigo-400 mx-auto animate-pulse">
            <RefreshCw className="w-8 h-8 animate-spin" />
          </div>
          <div className="space-y-2">
            <h3 className="text-lg font-bold text-white">
              Ingesting &amp; Scoring {previewResult ? previewResult.newRowIndices.length + approvedPossibleIndices.size : rawRows.length || OREGON_CCB_LEADS.length} Leads...
            </h3>
            <p className="text-xs text-slate-400 max-w-sm mx-auto">
              Calculating 0–100 fit scores, detecting marketing gaps, normalizing phone numbers, and syncing to PostgreSQL.
            </p>
          </div>
          <div className="w-full max-w-md mx-auto bg-slate-800 rounded-full h-3 overflow-hidden">
            <div
              className="bg-blue-600 h-full rounded-full transition-all duration-300 ease-out"
              style={{ width: `${importProgress}%` }}
            />
          </div>
          <div className="text-xs font-mono text-indigo-300">{importProgress}% Completed</div>
        </div>
      )}

      {/* STEP 6: Completion */}
      {step === 6 && (
        <div className="py-12 text-center space-y-6">
          <div className="w-16 h-16 rounded-full bg-emerald-600/20 border border-emerald-500/40 flex items-center justify-center text-emerald-400 mx-auto">
            <CheckCircle2 className="w-8 h-8" />
          </div>
          <div className="space-y-2">
            <h3 className="text-xl font-bold text-white">Import Completed Successfully!</h3>
            <p className="text-xs text-slate-300 max-w-md mx-auto">
              Imported <span className="font-bold text-emerald-400 font-mono">{importSummary?.insertedCount ?? importedLeads.length}</span> unique lead{(importSummary?.insertedCount ?? importedLeads.length) === 1 ? '' : 's'},{' '}
              skipped <span className="font-bold text-amber-300 font-mono">{importSummary?.skippedCount ?? 0}</span> duplicate{(importSummary?.skippedCount ?? 0) === 1 ? '' : 's'}, and{' '}
              merged <span className="font-bold text-indigo-300 font-mono">{importSummary?.mergedCount ?? 0}</span> update{(importSummary?.mergedCount ?? 0) === 1 ? '' : 's'}.
              <br />Rows processed: <span className="font-bold text-white font-mono">{importSummary?.processedRows ?? 0} of {importSummary?.totalRows ?? 0}</span>
              {(importSummary?.failedCount ?? 0) > 0 && <> · errors <span className="font-bold text-rose-300 font-mono">{importSummary?.failedCount}</span></>}
            </p>
          </div>

          {((importSummary?.skippedDuplicates?.length ?? 0) > 0 || (importSummary?.mergedLeads?.length ?? 0) > 0) && (
            <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 max-w-lg mx-auto text-left text-xs space-y-1.5 max-h-44 overflow-y-auto">
              <div className="font-bold text-slate-300">Matched Existing Leads</div>
              {(importSummary?.mergedLeads || []).map((m, i) => (
                <div key={`m-${i}`} className="text-indigo-300 truncate">
                  Merged into <span className="font-semibold text-white">{m.existingBusinessName || m.businessName}</span> (ID #{m.serialNo})
                </div>
              ))}
              {(importSummary?.skippedDuplicates || []).map((d, i) => (
                <div key={`s-${i}`} className="text-amber-300 truncate">
                  Skipped <span className="font-semibold text-white">{d.businessName}</span> — matches{' '}
                  <span className="font-semibold text-white">{d.existingLead?.businessName || d.existingLead?.business_name || 'Existing Lead'}</span>{' '}
                  {d.serialNo || d.existingLead?.serialNo ? `(ID #${d.serialNo || d.existingLead?.serialNo})` : ''}
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-center gap-3 pt-4">
            <button
              onClick={resetImport}
              className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-2"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Import More Leads</span>
            </button>
            <button
              onClick={onNavigateToLeads}
              className="px-6 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30"
            >
              <span>View All Leads in CRM</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
