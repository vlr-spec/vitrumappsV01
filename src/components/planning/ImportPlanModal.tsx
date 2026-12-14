import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  X,
  Upload,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  Calendar,
  Layers,
  HelpCircle,
  Loader2,
  Check,
  ChevronDown,
  Search,
} from 'lucide-react';
import {
  planningRepository,
  PlanImportReport,
  PlanImportFlagCell,
  PlanImportResolutionPayload,
  PlanImportSheetInfo,
  BottleSuggestion,
} from '../../services/planningRepository';
import { useERP } from '../../context/ERPContext';
import { getMachineBottles } from '../../utils/planningCalculations';

interface ImportPlanModalProps {
  isOpen: boolean;
  onClose: () => void;
  file: File | null;
  onSuccess?: (report: PlanImportReport) => void;
  onImportSuccess?: (report: PlanImportReport) => void;
  currentFrom?: string;
  currentTo?: string;
}

export interface NormalizedSuggestion {
  bottle_id: number | null;
  name: string;
}

export function normalizeSuggestion(s: BottleSuggestion | string | any): NormalizedSuggestion {
  if (typeof s === 'string') {
    return { bottle_id: null, name: s };
  }
  return {
    bottle_id: s?.bottle_id != null ? Number(s.bottle_id) : null,
    name: s?.name ? String(s.name) : String(s || ''),
  };
}

export function ImportPlanModal({
  isOpen,
  onClose,
  file,
  onSuccess,
  onImportSuccess,
  currentFrom,
  currentTo,
}: ImportPlanModalProps) {
  const { reloadJobsForWindow, reloadFlags, fromDate, toDate } = useERP();
  const [mode, setMode] = useState<'skip' | 'overwrite'>('skip');
  const [sheets, setSheets] = useState<PlanImportSheetInfo[]>([]);
  const [selectedSheetName, setSelectedSheetName] = useState<string | null>(null);
  const [isLoadingSheets, setIsLoadingSheets] = useState(false);
  const [sheetFallbackNote, setSheetFallbackNote] = useState<string | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isRechecking, setIsRechecking] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [report, setReport] = useState<PlanImportReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Resolutions map: `${plan_date}|${machine_no}` -> bottle_id
  const [resolutions, setResolutions] = useState<Record<string, number>>({});
  // Preserve full list of flagged cells from the initial parse of the selected sheet
  const [allFlaggedCells, setAllFlaggedCells] = useState<PlanImportFlagCell[]>([]);

  // Searchable dropdown state for "Other bottle…"
  const [openDropdownKey, setOpenDropdownKey] = useState<string | null>(null);
  const [dropdownSearch, setDropdownSearch] = useState('');

  const modalRef = useRef<HTMLDivElement>(null);
  const reqSeqRef = useRef<number>(0);
  const previewAbortControllerRef = useRef<AbortController | null>(null);
  const sheetsAbortControllerRef = useRef<AbortController | null>(null);
  const lastPreviewSheetRef = useRef<string | null>(null);
  const isFirstRun = useRef<boolean>(true);
  const skipNextResEffectRef = useRef<boolean>(false);

  // Cached master bottle list
  const allMasterBottles = useMemo(() => {
    return planningRepository.getBottles().map(b => ({
      bottle_id: Number(b.bottle_id),
      name: b.bottle_name,
    }));
  }, [isOpen]);

  const getBottlesForMachineNo = useCallback(
    (machineNo: number) => {
      const machineBottles = getMachineBottles(machineNo);
      if (machineBottles && machineBottles.length > 0) {
        return machineBottles.map(b => ({
          bottle_id: Number(b.bottleId),
          name: b.name,
        }));
      }
      return allMasterBottles;
    },
    [allMasterBottles]
  );

  const getBottleName = useCallback(
    (bottleId: number): string => {
      const found = allMasterBottles.find(b => b.bottle_id === bottleId);
      return found ? found.name : `Bottle #${bottleId}`;
    },
    [allMasterBottles]
  );

  const executeDryRun = useCallback(
    async (
      targetFile: File,
      selectedMode: 'skip' | 'overwrite',
      currentResolutions: Record<string, number>,
      isInitial: boolean = false,
      targetSheetName: string | null = null,
      replaceFlaggedCells: boolean = false
    ) => {
      const seq = ++reqSeqRef.current;
      if (previewAbortControllerRef.current) {
        previewAbortControllerRef.current.abort();
      }
      const controller = new AbortController();
      previewAbortControllerRef.current = controller;

      if (isInitial) {
        setIsAnalyzing(true);
      } else {
        setIsRechecking(true);
      }
      setError(null);

      const resolutionPayload: PlanImportResolutionPayload[] = Object.entries(
        currentResolutions
      ).map(([key, bottle_id]) => {
        const [plan_date, mStr] = key.split('|');
        return { plan_date, machine_no: Number(mStr), bottle_id };
      });

      try {
        const res = await planningRepository.importPlanExcel(
          targetFile,
          true,
          selectedMode,
          resolutionPayload,
          controller.signal,
          120000,
          targetSheetName
        );

        if (seq !== reqSeqRef.current || controller.signal.aborted) return;

        lastPreviewSheetRef.current = targetSheetName ?? res.sheet_name ?? null;
        setReport(res);
        if (isInitial || replaceFlaggedCells) {
          setAllFlaggedCells(res.flagged_cells || []);
        }
      } catch (err) {
        if (seq !== reqSeqRef.current || controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : 'Failed to analyze Excel file.';
        setError(msg);
        if (isInitial) {
          setReport(null);
        }
      } finally {
        if (seq === reqSeqRef.current && !controller.signal.aborted) {
          setIsAnalyzing(false);
          setIsRechecking(false);
        }
      }
    },
    []
  );

  // When modal opens or file changes, list sheets first and trigger initial dry run
  useEffect(() => {
    if (isOpen && file) {
      if (sheetsAbortControllerRef.current) {
        sheetsAbortControllerRef.current.abort();
      }
      if (previewAbortControllerRef.current) {
        previewAbortControllerRef.current.abort();
      }

      const sheetsController = new AbortController();
      sheetsAbortControllerRef.current = sheetsController;

      setMode('skip');
      setResolutions({});
      setAllFlaggedCells([]);
      setOpenDropdownKey(null);
      setDropdownSearch('');
      setSheets([]);
      setSelectedSheetName(null);
      setSheetFallbackNote(null);
      setReport(null);
      setError(null);
      setIsLoadingSheets(true);
      setIsAnalyzing(true);
      lastPreviewSheetRef.current = null;
      isFirstRun.current = true;
      skipNextResEffectRef.current = false;

      (async () => {
        try {
          const sheetsRes = await planningRepository.listImportSheets(file, sheetsController.signal);
          if (sheetsController.signal.aborted) return;

          const list = sheetsRes.sheets || [];
          setSheets(list);
          setIsLoadingSheets(false);

          const activeItem = list.find(s => s.name === sheetsRes.active);
          let defaultSheet: string | null = null;
          if (activeItem && activeItem.looks_like_plan) {
            defaultSheet = activeItem.name;
          } else {
            const firstPlan = list.find(s => s.looks_like_plan);
            defaultSheet = firstPlan ? firstPlan.name : (sheetsRes.active || list[0]?.name || null);
          }

          setSelectedSheetName(defaultSheet);
          executeDryRun(file, 'skip', {}, true, defaultSheet, true);
        } catch {
          if (sheetsController.signal.aborted) return;
          setIsLoadingSheets(false);
          setSheets([]);
          setSelectedSheetName(null);
          setSheetFallbackNote("Could not load sheet list; importing the workbook's active sheet.");
          executeDryRun(file, 'skip', {}, true, null, true);
        }
      })();

      return () => {
        sheetsController.abort();
      };
    } else {
      if (sheetsAbortControllerRef.current) {
        sheetsAbortControllerRef.current.abort();
      }
      if (previewAbortControllerRef.current) {
        previewAbortControllerRef.current.abort();
      }
      setReport(null);
      setError(null);
      setIsLoadingSheets(false);
      setIsAnalyzing(false);
      setIsSubmitting(false);
      setIsRechecking(false);
      setSheets([]);
      setSelectedSheetName(null);
      setSheetFallbackNote(null);
      setResolutions({});
      setAllFlaggedCells([]);
      setOpenDropdownKey(null);
      setDropdownSearch('');
      lastPreviewSheetRef.current = null;
    }
  }, [isOpen, file, executeDryRun]);

  // Debounced re-check when resolutions change (skipping initial dry run and explicit sheet resets)
  useEffect(() => {
    if (!isOpen || !file) return;
    if (isFirstRun.current) {
      isFirstRun.current = false;
      return;
    }
    if (skipNextResEffectRef.current) {
      skipNextResEffectRef.current = false;
      return;
    }

    const timer = setTimeout(() => {
      executeDryRun(file, mode, resolutions, false, selectedSheetName, false);
    }, 300);

    return () => clearTimeout(timer);
  }, [resolutions, file, isOpen, mode, selectedSheetName, executeDryRun]);

  // Handle Esc key to close modal
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isOpen) return;
      if (e.key === 'Escape' && !isSubmitting) {
        if (openDropdownKey) {
          setOpenDropdownKey(null);
          setDropdownSearch('');
        } else {
          handleClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSubmitting, openDropdownKey]);

  // Focus trap / auto-focus
  useEffect(() => {
    if (isOpen && modalRef.current) {
      modalRef.current.focus();
    }
  }, [isOpen]);

  const handleModeChange = (newMode: 'skip' | 'overwrite') => {
    if (newMode === mode || isAnalyzing || isSubmitting || !file) return;
    setMode(newMode);
    executeDryRun(file, newMode, resolutions, false, selectedSheetName, false);
  };

  const handleSheetChange = (newSheetName: string) => {
    if (newSheetName === selectedSheetName || isSubmitting || !file) return;
    if (Object.keys(resolutions).length > 0) {
      skipNextResEffectRef.current = true;
    }
    setSelectedSheetName(newSheetName);
    setResolutions({});
    setAllFlaggedCells([]);
    setOpenDropdownKey(null);
    setDropdownSearch('');
    executeDryRun(file, mode, {}, false, newSheetName, true);
  };

  const handleToggleSuggestion = (plan_date: string, machine_no: number, bottleId: number | null) => {
    if (bottleId === null) return;
    const key = `${plan_date}|${machine_no}`;
    setResolutions(prev => {
      const next = { ...prev };
      if (next[key] === bottleId) {
        delete next[key];
      } else {
        next[key] = bottleId;
      }
      return next;
    });
  };

  const handleSelectBottle = (plan_date: string, machine_no: number, bottleId: number) => {
    const key = `${plan_date}|${machine_no}`;
    setResolutions(prev => ({
      ...prev,
      [key]: bottleId,
    }));
  };

  const handleClearResolution = (plan_date: string, machine_no: number) => {
    const key = `${plan_date}|${machine_no}`;
    setResolutions(prev => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleClose = () => {
    if (isSubmitting) return;
    if (sheetsAbortControllerRef.current) {
      sheetsAbortControllerRef.current.abort();
    }
    if (previewAbortControllerRef.current) {
      previewAbortControllerRef.current.abort();
    }
    setResolutions({});
    setAllFlaggedCells([]);
    setOpenDropdownKey(null);
    setDropdownSearch('');
    onClose();
  };

  const handleConfirm = async () => {
    if (!file || isSubmitting || isAnalyzing) return;
    setIsSubmitting(true);
    setError(null);
    try {
      const resolutionPayload: PlanImportResolutionPayload[] = Object.entries(
        resolutions
      ).map(([key, bottle_id]) => {
        const [plan_date, mStr] = key.split('|');
        return { plan_date, machine_no: Number(mStr), bottle_id };
      });
      const sheetToImport = lastPreviewSheetRef.current ?? selectedSheetName;
      const finalReport = await planningRepository.importPlanExcel(
        file,
        false,
        mode,
        resolutionPayload,
        undefined,
        120000,
        sheetToImport
      );
      if (onSuccess) onSuccess(finalReport);
      if (onImportSuccess) onImportSuccess(finalReport);
    } catch {
      const rangeFrom = currentFrom || fromDate;
      const rangeTo = currentTo || toDate;
      if (reloadJobsForWindow && rangeFrom && rangeTo) {
        reloadJobsForWindow(rangeFrom, rangeTo);
      }
      if (reloadFlags && rangeFrom && rangeTo) {
        void reloadFlags(rangeFrom, rangeTo);
      }
      setError("The import may have completed. The grid was refreshed; please check before trying again.");
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen || !file) return null;

  const unresolvedCount = Math.max(
    0,
    allFlaggedCells.length - Object.keys(resolutions).length
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-modal-title"
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className="bg-white rounded-xl border border-gray-200 shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col focus:outline-none overflow-hidden animate-in fade-in zoom-in-95 duration-150"
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 bg-gray-50/75">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-blue-100 flex items-center justify-center text-blue-600">
              <Upload size={17} />
            </div>
            <div>
              <h3 id="import-modal-title" className="text-base font-semibold text-gray-900 leading-tight">
                Import Production Plan Preview
              </h3>
              <p className="text-xs text-gray-500 font-mono mt-0.5 truncate max-w-md">
                {file.name} ({(file.size / 1024).toFixed(1)} KB)
                {(selectedSheetName || report?.sheet_name)
                  ? `  -  Sheet: ${selectedSheetName || report?.sheet_name}`
                  : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={isSubmitting}
            className="text-gray-400 hover:text-gray-600 rounded-lg p-1.5 hover:bg-gray-100 transition-colors disabled:opacity-50"
            aria-label="Close dialog"
          >
            <X size={18} />
          </button>
        </div>

        {/* Modal Body */}
        <div
          className="px-6 py-5 overflow-y-auto space-y-5 flex-1"
          aria-busy={isLoadingSheets || isAnalyzing || isRechecking || isSubmitting}
        >
          {/* Non-blocking Sheet List Fallback Note */}
          {sheetFallbackNote && (
            <div className="flex items-start gap-2.5 p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-800 text-xs">
              <AlertTriangle size={14} className="text-amber-600 shrink-0 mt-0.5" />
              <span>{sheetFallbackNote}</span>
            </div>
          )}

          {/* Sheet Loading Indicator */}
          {isLoadingSheets && (
            <div className="flex items-center gap-2 text-xs text-gray-600 bg-gray-50 px-3 py-2 rounded-md border border-gray-200">
              <Loader2 size={13} className="animate-spin text-blue-600" />
              <span>Reading workbook sheets...</span>
            </div>
          )}

          {/* Sheet Selector (multi-sheet) or Single Sheet Info */}
          {!isLoadingSheets && sheets.length > 1 && (
            <div className="bg-gray-50 border border-gray-200 rounded-lg p-3">
              <div className="flex items-center justify-between mb-1">
                <label
                  htmlFor="import-sheet-select"
                  className="block text-xs font-semibold text-gray-700"
                >
                  Sheet to import
                </label>
                {isRechecking && (
                  <span className="flex items-center gap-1 text-[11px] text-blue-600">
                    <Loader2 size={11} className="animate-spin" />
                    Updating preview...
                  </span>
                )}
              </div>
              <select
                id="import-sheet-select"
                value={selectedSheetName ?? ''}
                onChange={e => handleSheetChange(e.target.value)}
                disabled={isSubmitting}
                className="w-full px-2.5 py-1.5 text-xs bg-white border border-gray-300 rounded-md text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:opacity-60"
              >
                {sheets.map(s => {
                  const datePart =
                    s.first_date && s.last_date
                      ? `  (${s.first_date} to ${s.last_date})`
                      : s.first_date
                      ? `  (${s.first_date})`
                      : '';
                  const nonPlanPart = !s.looks_like_plan ? " - no 'Machine' header found" : '';
                  return (
                    <option key={s.name} value={s.name}>
                      {`${s.name}${datePart}${nonPlanPart}`}
                    </option>
                  );
                })}
              </select>
              <p className="mt-1 text-[11px] text-gray-500">
                This file has {sheets.length} sheets. Only the selected sheet is imported.
              </p>
            </div>
          )}
          {!isLoadingSheets && sheets.length === 1 && (
            <div className="text-xs text-gray-700 font-medium bg-gray-50 px-3 py-2 rounded-md border border-gray-200">
              Sheet: <strong>{sheets[0].name}</strong>
            </div>
          )}

          {/* Error Message */}
          {error && (
            <div className="flex items-start gap-3 p-3.5 bg-red-50 border border-red-200 rounded-lg text-red-800 text-xs">
              <AlertCircle size={16} className="text-red-600 shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="font-semibold">Import Error</p>
                <p className="mt-0.5">{error}</p>
                <button
                  type="button"
                  onClick={() => executeDryRun(file, mode, resolutions, false, selectedSheetName, false)}
                  disabled={isAnalyzing || isRechecking}
                  className="mt-2 text-xs font-semibold text-red-700 underline hover:text-red-900"
                >
                  Try Again
                </button>
              </div>
            </div>
          )}

          {/* Loading Indicator for Initial Analysis */}
          {isAnalyzing && (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-gray-500">
              <Loader2 size={28} className="animate-spin text-blue-600" />
              <p className="text-sm font-medium">Parsing and validating Excel schedule...</p>
            </div>
          )}

          {/* Analysis Report */}
          {!isAnalyzing && report && (
            <>
              {/* Sheet Date Range */}
              {report.imported_from && report.imported_to && (
                <div className="text-xs text-gray-600 font-medium flex items-center gap-1.5 bg-gray-50 px-3 py-2 rounded-md border border-gray-200">
                  <Calendar size={13} className="text-gray-500" />
                  <span>Dates in this sheet: <strong>{report.imported_from}</strong> to <strong>{report.imported_to}</strong></span>
                </div>
              )}

              {/* Stat Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3.5 bg-blue-50 border border-blue-200 rounded-lg">
                  <div className="flex items-center justify-between text-blue-700">
                    <span className="text-xs font-medium uppercase tracking-wide">Jobs to Import</span>
                    <CheckCircle2 size={16} />
                  </div>
                  <p className="text-2xl font-bold text-blue-900 mt-1">{report.imported}</p>
                  {Boolean(report.filled_days && report.filled_days > 0) && (
                    <p className="text-[11px] text-blue-700 font-medium mt-0.5">
                      incl. {report.filled_days} gap days filled
                    </p>
                  )}
                  {Boolean(report.overwritten_days && report.overwritten_days > 0) && (
                    <p className="text-[11px] text-blue-700 font-medium mt-0.5">
                      {report.overwritten_days} days replaced
                    </p>
                  )}
                  <p className="text-[11px] text-blue-700 mt-0.5">
                    {report.resolved && report.resolved > 0
                      ? `Matched specs (${report.resolved} resolved)`
                      : 'Matched bottle specifications'}
                  </p>
                </div>

                <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-lg">
                  <div className="flex items-center justify-between text-amber-700">
                    <span className="text-xs font-medium uppercase tracking-wide">Existing Jobs</span>
                    <Layers size={16} />
                  </div>
                  <p className="text-2xl font-bold text-amber-900 mt-1">{report.skipped_existing}</p>
                  <p className="text-[11px] text-amber-700 mt-0.5">
                    {mode === 'skip' ? 'Will be kept as-is' : 'Will be replaced'}
                  </p>
                </div>

                <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-lg">
                  <div className="flex items-center justify-between text-rose-700">
                    <span className="text-xs font-medium uppercase tracking-wide">Need Bottle</span>
                    <AlertTriangle size={16} />
                  </div>
                  <p className="text-2xl font-bold text-rose-900 mt-1">{unresolvedCount}</p>
                  <p className="text-[11px] text-rose-700 mt-0.5">
                    {unresolvedCount === 0 ? 'All bottles assigned' : 'Flagged for manual assignment'}
                  </p>
                </div>
              </div>

              {/* Mode Selection */}
              <div className="bg-gray-50 border border-gray-200 rounded-lg p-3.5">
                <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wide mb-2">
                  Conflict Policy (When a cell already has a job)
                </label>
                <div className="flex flex-col sm:flex-row gap-3">
                  <label className="flex items-center gap-2 text-xs font-medium text-gray-800 cursor-pointer">
                    <input
                      type="radio"
                      name="conflictMode"
                      value="skip"
                      checked={mode === 'skip'}
                      onChange={() => handleModeChange('skip')}
                      disabled={isSubmitting || isAnalyzing}
                      className="text-blue-600 focus:ring-blue-500"
                    />
                    <span>
                      Skip cells that already have a job{' '}
                      <span className="text-gray-500 font-normal">(Recommended)</span>
                    </span>
                  </label>
                  <label className="flex items-center gap-2 text-xs font-medium text-gray-800 cursor-pointer">
                    <input
                      type="radio"
                      name="conflictMode"
                      value="overwrite"
                      checked={mode === 'overwrite'}
                      onChange={() => handleModeChange('overwrite')}
                      disabled={isSubmitting || isAnalyzing}
                      className="text-blue-600 focus:ring-blue-500"
                    />
                    <span>Overwrite existing jobs</span>
                  </label>
                </div>
                {Boolean(report.skipped_existing > 0 && mode === 'skip') && (
                  <p className="mt-2 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">
                    Some days already have jobs. Choose &apos;Overwrite existing jobs&apos; to replace them.
                  </p>
                )}
              </div>

              {/* Flagged Cells (Unmatched Bottles) Table */}
              {allFlaggedCells.length > 0 && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-semibold flex items-center gap-1.5 text-gray-800">
                      <HelpCircle
                        size={14}
                        className={unresolvedCount > 0 ? 'text-rose-600' : 'text-emerald-600'}
                      />
                      <span>
                        Unmatched Bottle Names ({unresolvedCount} left)
                      </span>
                      {isRechecking && (
                        <span className="flex items-center gap-1 text-[11px] text-blue-600 font-normal ml-1">
                          <Loader2 size={11} className="animate-spin" />
                          Updating...
                        </span>
                      )}
                    </h4>
                    <span className="text-[11px] text-gray-500">
                      {unresolvedCount > 0
                        ? 'Pick a suggestion or choose a bottle below'
                        : 'All unmatched bottles resolved'}
                    </span>
                  </div>
                  <div className="max-h-60 overflow-y-auto border border-gray-200 rounded-lg">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-gray-50 text-gray-700 border-b border-gray-200 sticky top-0 z-10">
                        <tr>
                          <th className="px-3 py-2 font-semibold">Plan Date</th>
                          <th className="px-3 py-2 font-semibold">Machine</th>
                          <th className="px-3 py-2 font-semibold">Excel Text</th>
                          <th className="px-3 py-2 font-semibold">Suggestions & Resolution</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 bg-white">
                        {allFlaggedCells.map((fc) => {
                          const cellKey = `${fc.plan_date}|${fc.machine_no}`;
                          const currentBottleId = resolutions[cellKey];
                          const isResolved = currentBottleId !== undefined;
                          const resolvedBottleName = isResolved ? getBottleName(currentBottleId) : null;
                          const suggestions = (fc.suggestions || []).map(normalizeSuggestion);

                          const machineBottles = getBottlesForMachineNo(fc.machine_no);
                          const isDropdownOpen = openDropdownKey === cellKey;
                          const filteredDropdownBottles = machineBottles.filter(b =>
                            b.name.toLowerCase().includes(dropdownSearch.toLowerCase())
                          );

                          return (
                            <tr
                              key={cellKey}
                              className={
                                isResolved
                                  ? 'bg-emerald-50/60 hover:bg-emerald-50 text-emerald-950 transition-colors'
                                  : 'hover:bg-rose-50/50 transition-colors'
                              }
                            >
                              <td className="px-3 py-2 font-mono text-gray-700 whitespace-nowrap">
                                {fc.plan_date}
                              </td>
                              <td className="px-3 py-2 text-gray-700 whitespace-nowrap">
                                Machine {fc.machine_no}
                              </td>
                              <td className="px-3 py-2 whitespace-nowrap">
                                {isResolved ? (
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-medium text-gray-700">"{fc.original_text}"</span>
                                    <span className="text-emerald-600 font-bold">→</span>
                                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 text-emerald-800 border border-emerald-300">
                                      <Check size={11} className="text-emerald-700 stroke-[2.5]" />
                                      {resolvedBottleName}
                                    </span>
                                  </div>
                                ) : (
                                  <span className="font-medium text-rose-700">"{fc.original_text}"</span>
                                )}
                              </td>
                              <td className="px-3 py-2 text-gray-600">
                                <div className="flex items-center flex-wrap gap-1.5">
                                  {/* If not_configured, show explanation and hide suggestions */}
                                  {fc.reason === 'not_configured' ? (
                                    <span className="text-amber-800 font-medium text-[11px] bg-amber-50 px-2 py-0.5 rounded border border-amber-200">
                                      Bottle not configured on this machine
                                    </span>
                                  ) : (
                                    /* Suggestions */
                                    suggestions.length > 0 ? (
                                      suggestions.map((s, si) => {
                                        const isSelected = isResolved && currentBottleId === s.bottle_id;
                                        const isSelectable = s.bottle_id !== null;
                                        return (
                                          <button
                                            key={s.bottle_id ?? `sug-${si}`}
                                            type="button"
                                            role="button"
                                            aria-pressed={isSelected}
                                            disabled={!isSelectable}
                                            onClick={() =>
                                              handleToggleSuggestion(fc.plan_date, fc.machine_no, s.bottle_id)
                                            }
                                            title={
                                              !isSelectable
                                                ? 'Suggestion cannot be selected (no bottle ID)'
                                                : isSelected
                                                ? 'Click to deselect'
                                                : `Select "${s.name}"`
                                            }
                                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium transition-all ${
                                              isSelected
                                                ? 'bg-blue-600 text-white border border-blue-600 shadow-xs cursor-pointer'
                                                : isSelectable
                                                ? 'bg-white hover:bg-blue-50 text-blue-700 border border-blue-300 hover:border-blue-400 cursor-pointer'
                                                : 'bg-gray-100 text-gray-400 border border-gray-200 cursor-not-allowed opacity-75'
                                            }`}
                                          >
                                            {isSelected && <Check size={11} className="stroke-[2.5]" />}
                                            <span>{s.name}</span>
                                          </button>
                                        );
                                      })
                                    ) : (
                                      <span className="text-gray-400 italic text-[11px]">No suggestions</span>
                                    )
                                  )}

                                  {/* Searchable "Other bottle…" dropdown */}
                                  <div className="relative inline-block">
                                    <button
                                      type="button"
                                      aria-haspopup="listbox"
                                      aria-expanded={isDropdownOpen}
                                      onClick={() => {
                                        if (isDropdownOpen) {
                                          setOpenDropdownKey(null);
                                          setDropdownSearch('');
                                        } else {
                                          setOpenDropdownKey(cellKey);
                                          setDropdownSearch('');
                                        }
                                      }}
                                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium border transition-colors ${
                                        isResolved && !suggestions.some(s => s.bottle_id === currentBottleId)
                                          ? 'bg-blue-50 border-blue-400 text-blue-800'
                                          : 'bg-white hover:bg-gray-50 border-gray-300 text-gray-700'
                                      }`}
                                    >
                                      <span className="max-w-[120px] truncate">
                                        {isResolved && !suggestions.some(s => s.bottle_id === currentBottleId)
                                          ? resolvedBottleName
                                          : 'Other bottle…'}
                                      </span>
                                      <ChevronDown
                                        size={11}
                                        className={
                                          isDropdownOpen ? 'rotate-180 transition-transform' : 'transition-transform'
                                        }
                                      />
                                    </button>

                                    {/* Dropdown Menu */}
                                    {isDropdownOpen && (
                                      <>
                                        <div
                                          className="fixed inset-0 z-30"
                                          onClick={() => {
                                            setOpenDropdownKey(null);
                                            setDropdownSearch('');
                                          }}
                                        />
                                        <div className="absolute left-0 mt-1 z-40 w-56 max-h-60 bg-white border border-gray-300 rounded-lg shadow-xl flex flex-col overflow-hidden text-xs">
                                          <div className="p-1.5 border-b border-gray-200 bg-gray-50">
                                            <div className="relative">
                                              <Search
                                                size={12}
                                                className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400"
                                              />
                                              <input
                                                type="text"
                                                autoFocus
                                                placeholder="Search bottle name..."
                                                value={dropdownSearch}
                                                onChange={e => setDropdownSearch(e.target.value)}
                                                className="w-full pl-6 pr-2 py-1 text-xs border border-gray-300 rounded bg-white text-gray-900 focus:outline-none focus:border-blue-500"
                                              />
                                            </div>
                                          </div>
                                          <div className="overflow-y-auto max-h-48 py-1 divide-y divide-gray-100">
                                            {isResolved && (
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  handleClearResolution(fc.plan_date, fc.machine_no);
                                                  setOpenDropdownKey(null);
                                                  setDropdownSearch('');
                                                }}
                                                className="w-full px-3 py-1.5 text-left text-rose-600 hover:bg-rose-50 font-medium cursor-pointer"
                                              >
                                                ✕ Clear selection
                                              </button>
                                            )}
                                            {filteredDropdownBottles.length > 0 ? (
                                              filteredDropdownBottles.map(b => (
                                                <button
                                                  key={b.bottle_id}
                                                  type="button"
                                                  onClick={() => {
                                                    handleSelectBottle(fc.plan_date, fc.machine_no, b.bottle_id);
                                                    setOpenDropdownKey(null);
                                                    setDropdownSearch('');
                                                  }}
                                                  className={`w-full px-3 py-1.5 text-left hover:bg-blue-50 flex items-center justify-between cursor-pointer ${
                                                    currentBottleId === b.bottle_id
                                                      ? 'bg-blue-50 font-semibold text-blue-700'
                                                      : 'text-gray-800'
                                                  }`}
                                                >
                                                  <span className="truncate">{b.name}</span>
                                                  {currentBottleId === b.bottle_id && (
                                                    <Check size={12} className="text-blue-600 shrink-0" />
                                                  )}
                                                </button>
                                              ))
                                            ) : (
                                              <div className="px-3 py-2 text-gray-400 italic text-center">
                                                No bottles found
                                              </div>
                                            )}
                                          </div>
                                        </div>
                                      </>
                                    )}
                                  </div>

                                  {/* Clear Link if resolved */}
                                  {isResolved && (
                                    <button
                                      type="button"
                                      onClick={() => handleClearResolution(fc.plan_date, fc.machine_no)}
                                      title="Deselect and leave cell unassigned"
                                      className="text-[11px] text-gray-400 hover:text-rose-600 px-1 py-0.5 underline transition-colors cursor-pointer"
                                    >
                                      Clear
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-[11px] text-rose-700 italic">
                    {unresolvedCount > 0
                      ? 'Note: Unresolved cells will be imported as blank and highlighted in faint red.'
                      : 'All unmatched cells resolved! They will be imported with their chosen bottle.'}
                  </p>
                </div>
              )}

              {/* Warnings List */}
              {report.warnings && report.warnings.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-xs font-semibold text-amber-800 flex items-center gap-1.5">
                    <Calendar size={14} className="text-amber-600" />
                    Planning Notices ({report.warnings.length})
                  </h4>
                  <div className="max-h-28 overflow-y-auto bg-amber-50/70 border border-amber-200 rounded-lg p-2.5 space-y-1">
                    {report.warnings.map((w, i) => (
                      <p key={i} className="text-xs text-amber-900 flex items-start gap-1.5">
                        <span className="text-amber-600 shrink-0">•</span>
                        <span>{w}</span>
                      </p>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Modal Footer */}
        <div className="flex items-center justify-end gap-2.5 px-6 py-3.5 border-t border-gray-200 bg-gray-50/75">
          <button
            type="button"
            onClick={handleClose}
            disabled={isSubmitting}
            className="h-9 px-4 text-xs font-medium border border-gray-300 rounded-md bg-white text-gray-700 hover:bg-gray-50 transition-colors disabled:opacity-50 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={
              isSubmitting ||
              isAnalyzing ||
              !report ||
              (report.imported === 0 && report.flagged === 0)
            }
            className="h-9 px-5 text-xs font-semibold rounded-md bg-blue-600 text-white hover:bg-blue-700 transition-colors flex items-center gap-2 shadow-xs disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {isSubmitting ? (
              <>
                <Loader2 size={13} className="animate-spin" />
                <span>Importing Schedule...</span>
              </>
            ) : (
              <>
                <Upload size={13} />
                <span>Confirm Import</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
