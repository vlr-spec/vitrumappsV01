import React, { useCallback, useMemo, useState, useEffect, useRef } from 'react';

import { toast } from 'sonner';
import { useERP } from '../../context/ERPContext';
import { useAuth, MODULES } from '../../context/AuthContext';
import { planningRepository } from '../../services/planningRepository';
import { ProductionJobRow } from '../../data/planningSchema';
import { ProductionJob } from '../../types';
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ClipboardPlus,
  Clock,
  Download,
  Filter,
  Minus,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  Save,
  Upload,
  X,
} from 'lucide-react';
import {
  BottleEntry,
  CompletedJobMap,
  MachineEntry,
  MachineLists,
  PackCatKey,
} from '../../types/planning';
import {
  INITIAL_MACHINE_LISTS,
  MAX_SECTIONS,
  VALID_SECTIONS,
  VALID_SECTIONS_FOR_BOTTLE,
  _month,
  _year,
  addMinutesToTime,
  calcGoodBottles,
  calcProductionMetrics,
  calcDraw,
  calcQty,
  calculateDailyDrawForEntries,
  calculateDrawForProductionDay,
  calculateEndJobDrawBreakdown,
  calculateQuantityForProductionDay,
  lookupConfig,
  lookupSpeed,
  lookupSpeedForBottle,
  makeNoneEntry,
  resolveBottleIdForMachine,
} from '../../utils/planningCalculations';
import { addCalendarDays } from '../../utils/calculations';
import { buildExportData, calculateAverageTotalDraw } from '../../utils/exportData';
import { getReportHeaderLines } from '../../utils/reportHeader';
import { EditSavePayload, DateRow } from '../../types/planning';
import { EditMachineModal } from './EditMachineModal';
import { EndJobModal } from './EndJobModal';
import { ConfirmationModal } from '../common/ConfirmationModal';
import { ImportPlanModal } from './ImportPlanModal';
import { PlanImportReport } from '../../services/planningRepository';
import ExcelJS, { Row, Cell, Column } from 'exceljs';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const normalizeMonthToken = (value: string): string => {
  const token = value.trim();
  if (!token) return token;
  return token.slice(0, 3);
};

const dateRowToIso = (dateText: string): string | null => {
  const [dayRaw, monthRaw, yearRaw] = dateText.split(' ');
  const day = Number(dayRaw);
  const year = Number(yearRaw);
  const monthIndex = MONTH_NAMES.indexOf(normalizeMonthToken(monthRaw));

  if (!Number.isInteger(day) || !Number.isInteger(year) || monthIndex < 0) return null;
  return `${String(year).padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

const asNumber = (value: string): number | null => {
  const normalized = value.replace(/,/g, '').trim();
  if (!normalized) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

const calculateTimeDeltaMinutes = (
  date1: string, time1: string,
  date2: string, time2: string
): number => {
  const [y1, m1, d1] = date1.split('-').map(Number);
  const [h1, min1] = time1.split(':').map(Number);
  const dt1 = new Date(y1, m1 - 1, d1, h1, min1);

  const [y2, m2, d2] = date2.split('-').map(Number);
  const [h2, min2] = time2.split(':').map(Number);
  const dt2 = new Date(y2, m2 - 1, d2, h2, min2);

  return Math.round((dt2.getTime() - dt1.getTime()) / (1000 * 60));
};

const subtractMinutesFromTime = (time: string, minutes: number): string => {
  const [h, m] = time.split(':').map(Number);
  const totalMinutes = ((h * 60 + m - minutes) % (24 * 60) + 24 * 60) % (24 * 60);
  const newH = Math.floor(totalMinutes / 60);
  const newM = totalMinutes % 60;
  return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`;
};

const parseDisplayDate = (value: string): Date | null => {
  const [dayRaw, monthRaw, yearRaw] = value.trim().split(' ');
  const day = Number(dayRaw);
  const year = Number(yearRaw);
  const monthIndex = MONTH_NAMES.indexOf(normalizeMonthToken(monthRaw));
  if (!Number.isInteger(day) || !Number.isInteger(year) || monthIndex < 0) return null;
  const date = new Date(year, monthIndex, day);
  if (Number.isNaN(date.getTime())) return null;
  return date;
};

const parseTimeToMinutes = (time?: string): number | null => {
  if (!time) return null;

  const [hoursRaw, minutesRaw] = time.split(':');
  const hours = Number(hoursRaw);
  const minutes = Number(minutesRaw);

  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    return null;
  }

  return hours * 60 + minutes;
};

const formatCompletionDateTime = (date: Date): string => {
  return date.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
};

const calculateEstimatedCompletion = (
  planDate: string,
  startTime: string | undefined,
  requiredBottles: number,
  cut: number,
  wt: number,
  machineNo: number
): string => {
  if (!planDate || !startTime || requiredBottles <= 0 || cut <= 0) {
    return '—';
  }

  const startMinutes = parseTimeToMinutes(startTime);

  if (startMinutes === null) {
    return '—';
  }

  // Reuse the application's existing production-rate calculation.
  const metrics = calcProductionMetrics(cut, wt, machineNo);

  const hourlyQty = metrics.totalQuantity / 24;

  if (!Number.isFinite(hourlyQty) || hourlyQty <= 0) {
    return '—';
  }

  const productionMinutes = (requiredBottles / hourlyQty) * 60;

  if (!Number.isFinite(productionMinutes) || productionMinutes < 0) {
    return '—';
  }

  const [year, month, day] = planDate.split('-').map(Number);

  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    return '—';
  }

  const completion = new Date(
    year,
    month - 1,
    day,
    Math.floor(startMinutes / 60),
    startMinutes % 60,
    0,
    0
  );

  completion.setMinutes(
    completion.getMinutes() + Math.round(productionMinutes)
  );

  return formatCompletionDateTime(completion);
};


const normalizeMonthKey = (value: string): string => {
  const [yearStr, monthStr] = value.split('-');
  const year = Number(yearStr) || new Date().getFullYear();
  const month = Number(monthStr) || 1;
  return `${year}-${String(month).padStart(2, '0')}`;
};

const getMonthRange = (value: string) => {
  const normalized = normalizeMonthKey(value);
  const [yearStr, monthStr] = normalized.split('-');
  const year = Number(yearStr) || new Date().getFullYear();
  const month = Number(monthStr) || 1;
  const monthStart = `${year}-${String(month).padStart(2, '0')}-01`;
  const monthEnd = `${year}-${String(month).padStart(2, '0')}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`;
  return { normalized, year, month, monthStart, monthEnd };
};

const DEFAULT_ROLLING_DAYS_BEFORE = 10;
const DEFAULT_ROLLING_DAYS_AFTER = 20;

const toIsoDateString = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const getDefaultPlanningRange = (today = new Date()) => {
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - DEFAULT_ROLLING_DAYS_BEFORE);
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + DEFAULT_ROLLING_DAYS_AFTER);
  return {
    startIso: toIsoDateString(start),
    endIso: toIsoDateString(end),
  };
};

const buildExportFilename = (
  month: number,
  year: number,
  fromDate: string,
  toDate: string,
  isFiltered: boolean
): string => {
  if (fromDate || toDate) {
    const start = fromDate || 'start';
    const end = toDate || 'end';
    return `Production_Planning_${start}_to_${end}.xlsx`;
  }

  if (isFiltered) {
    return 'Production_Planning_Filtered.xlsx';
  }

  const monthName = new Date(year, month, 1).toLocaleDateString('en-GB', { month: 'long' });
  return `Production_Planning_${monthName}_${year}.xlsx`;
};

// Job identity used for bottle propagation: persisted rows group by their DB
// job_id, unsaved rows group by machine + bottle name (mirrors getCumulativeQty).
const jobKeyOf = (e: MachineEntry | null | undefined, mIdx: number): string | null => {
  if (!e || e.isBlank || !e.product || e.product === 'None') return null;
  const id = e.jobId && String(e.jobId).trim() !== '' ? String(e.jobId) : '';
  if (id) return `db:${id}`;
  return `local:${mIdx}:${e.product.trim().toLowerCase()}`;
};

// Reapply a bottle's configuration to an extended/continuation row after its
// job's bottle was swapped. Recomputes the cut speed (per that row's section),
// daily quantity and draw using the new bottle. The row's own times, required
// bottles, packing and job_id are preserved.
const reapplyBottleConfig = (
  entry: MachineEntry,
  bottle: BottleEntry,
  machineNo: number,
  fallbackSection: number
): MachineEntry => {
  // Resolve the EXACT (machine, bottle id, section) configuration. The bottle
  // id comes from the picker, never from the (non-unique) name.
  const configFor = (section: number) =>
    bottle.bottleId ? lookupConfig(machineNo, bottle.bottleId, section) : undefined;
  const hasSpeedFor = (section: number) =>
    bottle.bottleId
      ? lookupSpeedForBottle(machineNo, bottle.bottleId, section) > 0
      : lookupSpeed(machineNo, bottle.name, section) > 0;

  const section =
    entry.section && hasSpeedFor(entry.section) ? entry.section : fallbackSection;
  const exact = configFor(section);
  const cut = exact ? exact.speeds : lookupSpeed(machineNo, bottle.name, section) || 0;
  const wt = exact ? exact.weight : bottle.wt;
  const qty = cut > 0 ? calcQty(cut, machineNo) : 0;
  const requiredQty = entry.requiredBottles && entry.requiredBottles > 0 ? entry.requiredBottles : qty;
  return {
    ...entry,
    product: bottle.name,
    bottleId: bottle.bottleId,
    wt,
    speeds: cut,
    cut,
    qty,
    draw: calcDraw(wt, requiredQty),
    section,
  };
};

// ─── Auto-save ────────────────────────────────────────────────────────────────

const AUTO_SAVE_DEBOUNCE_MS = 1000;
const AUTO_SAVE_MAX_WAIT_MS = 3000;
const AUTO_SAVE_STATUS_RESET_MS = 4000;
const AUTO_SAVE_RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 30000];

type AutoSaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error';
type SaveRunReason = 'manual' | 'auto' | 'retry' | 'unload';

interface SaveRunOptions {
  silent?: boolean;
  reason: SaveRunReason;
}

const AUTO_SAVE_STATUS_VIEW: Record<AutoSaveStatus, { label: string; color: string }> = {
  idle: { label: '', color: '#94a3b8' },
  pending: { label: 'Unsaved changes', color: '#b45309' },
  saving: { label: 'Saving...', color: '#2563eb' },
  saved: { label: 'Saved', color: '#15803d' },
  error: { label: 'Save failed', color: '#b91c1c' },
};

// ─── Production Planning Page ─────────────────────────────────────────────────

const STORAGE_KEY = 'vitrum_production_data_v4';

function loadFromStorage(): { machineLists: MachineLists; completedJobMap: CompletedJobMap } | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // backward-compat: old flat array format
    if (Array.isArray(parsed) && parsed.length === 4) {
      return { machineLists: parsed as MachineLists, completedJobMap: {} };
    }
    if (parsed && Array.isArray(parsed.machineLists) && parsed.machineLists.length === 4) {
      return {
        machineLists: parsed.machineLists as MachineLists,
        completedJobMap: (parsed.completedJobMap ?? {}) as CompletedJobMap,
      };
    }
    return null;
  } catch { return null; }
}

export const ProductionPlanningPage: React.FC = () => {
  const { jobs, bottles, holidays, productionHistory, refreshPlanner, reloadJobsForWindow, selectedMonth, setSelectedMonth, setFromDate, setToDate, flags, reloadFlags } = useERP();
  const { hasPermission } = useAuth();
  const canEdit = hasPermission(MODULES.PRODUCTION_PLANNING, 'edit');

  // Excel Import & Flagged Cells
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [selectedImportFile, setSelectedImportFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [currentFlagJumpIdx, setCurrentFlagJumpIdx] = useState(0);

  // Filters
  const [dayTick, setDayTick] = useState(0);
  useEffect(() => {
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timer = setTimeout(
      () => setDayTick(t => t + 1),
      nextMidnight.getTime() - now.getTime()
    );
    return () => clearTimeout(timer);
  }, [dayTick]);

  const defaultPlanningRange = useMemo(() => getDefaultPlanningRange(), [dayTick]);

  const [draftFromDate, setDraftFromDate] = useState(() => defaultPlanningRange.startIso);
  const [draftToDate, setDraftToDate] = useState(() => defaultPlanningRange.endIso);
  const [appliedFromDate, setAppliedFromDate] = useState('');
  const [appliedToDate, setAppliedToDate] = useState('');

  const dateRows = useMemo<DateRow[]>(() => {
    const startIso = appliedFromDate || defaultPlanningRange.startIso;
    const endIso = appliedToDate || defaultPlanningRange.endIso;

    const [startYear, startMonth, startDay] = startIso.split('-').map(Number);
    const [endYear, endMonth, endDay] = endIso.split('-').map(Number);

    const startDate = new Date(startYear, startMonth - 1, startDay);
    const endDate = new Date(endYear, endMonth - 1, endDay);

    const diffTime = endDate.getTime() - startDate.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;
    const totalDays = Math.min(diffDays > 0 ? diffDays : 1, 65);

    return Array.from({ length: totalDays }, (_, i) => {
      const d = new Date(startYear, startMonth - 1, startDay + i);
      return {
        id: i + 1,
        date: d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
        isoDate: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
        weekday: d.toLocaleDateString('en-GB', { weekday: 'long' }),
      };
    });
  }, [appliedFromDate, appliedToDate, defaultPlanningRange]);

  // Set of row indices whose date falls on a Sunday (day 0)
  const sundayRowIndices = useMemo(() => {
    const s = new Set<number>();
    dateRows.forEach((dr, idx) => {
      const [y, m, d] = dr.isoDate.split('-').map(Number);
      if (new Date(y, m - 1, d).getDay() === 0) s.add(idx);
    });
    return s;
  }, [dateRows]);

  // Holiday lookup: isoDate → holiday_name, and set of row indices that are holidays
  // (holidays come from the shared cache via ERPContext — no extra API call)

  const holidayMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const h of holidays) {
      m.set(h.holiday_date, h.holiday_name);
    }
    return m;
  }, [holidays]);

  const holidayRowIndices = useMemo(() => {
    const s = new Set<number>();
    dateRows.forEach((dr, idx) => {
      if (holidayMap.has(dr.isoDate)) s.add(idx);
    });
    return s;
  }, [dateRows, holidayMap]);

  // Synchronize import flags whenever date range changes
  useEffect(() => {
    const from = appliedFromDate || defaultPlanningRange.startIso;
    const to = appliedToDate || defaultPlanningRange.endIso;
    if (from && to) {
      void reloadFlags(from, to);
    }
  }, [appliedFromDate, appliedToDate, defaultPlanningRange.startIso, defaultPlanningRange.endIso, reloadFlags]);

  const [machineLists, setMachineLists] = useState<MachineLists>(INITIAL_MACHINE_LISTS);
  const [completedJobMap, setCompletedJobMap] = useState<CompletedJobMap>({});

  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Incremental-save tracking (only the records the user actually changed).
  //   dirtyJobIds   — logical job_ids (job_master) whose rows were modified and
  //                   must be re-sent to the backend. Rows without a job_id are
  //                   brand-new jobs and are always included in the save payload.
  //   deletedJobKeys— DB rows the user removed, keyed by
  //                   `${plan_date}|${machine_no}|${start_time}|${job_id}|${section}`
  //                   (DELETEd on save). The full row identity is stored because
  //                   production_job.job_id is NOT unique: an extended job shares
  //                   the same job_id across many dates, so job_id alone can not
  //                   identify which day was removed.
  const [dirtyJobIds, setDirtyJobIds] = useState<Set<string>>(new Set());
  const [deletedJobKeys, setDeletedJobKeys] = useState<Set<string>>(new Set());

  const [autoSaveStatus, setAutoSaveStatus] = useState<AutoSaveStatus>('idle');
  const autoSaveTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const statusResetTimerRef = useRef<number | null>(null);
  const firstQueuedAtRef = useRef<number | null>(null);
  const retryAttemptRef = useRef(0);
  const savingRef = useRef(false);
  const changeSeqRef = useRef(0);
  const isDirtyRef = useRef(false);
  const runSaveRef = useRef<(opts: SaveRunOptions) => Promise<void>>(async () => {});

  const clearAutoSaveTimer = useCallback(() => {
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const clearStatusResetTimer = useCallback(() => {
    if (statusResetTimerRef.current !== null) {
      window.clearTimeout(statusResetTimerRef.current);
      statusResetTimerRef.current = null;
    }
  }, []);

  const armStatusReset = useCallback(() => {
    clearStatusResetTimer();
    statusResetTimerRef.current = window.setTimeout(() => {
      statusResetTimerRef.current = null;
      setAutoSaveStatus('idle');
    }, AUTO_SAVE_STATUS_RESET_MS);
  }, [clearStatusResetTimer]);

  const cancelPendingAutoSave = useCallback(() => {
    clearAutoSaveTimer();
    clearRetryTimer();
    clearStatusResetTimer();
    firstQueuedAtRef.current = null;
    retryAttemptRef.current = 0;
    setAutoSaveStatus('idle');
  }, [clearAutoSaveTimer, clearRetryTimer, clearStatusResetTimer]);

  // The backend bulk endpoint upserts by (plan_date, machine_no, start_time,
  // section) and the DELETE endpoints are idempotent, so replaying the same
  // payload after a failure can never create duplicates.
  const scheduleRetry = useCallback(() => {
    const attempt = retryAttemptRef.current;
    if (attempt >= AUTO_SAVE_RETRY_DELAYS_MS.length) {
      setAutoSaveStatus('error');
      return;
    }
    const delay = AUTO_SAVE_RETRY_DELAYS_MS[attempt];
    retryAttemptRef.current = attempt + 1;
    setAutoSaveStatus('error');
    clearRetryTimer();
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      if (!isDirtyRef.current) {
        retryAttemptRef.current = 0;
        return;
      }
      void runSaveRef.current({ silent: true, reason: 'retry' });
    }, delay);
  }, [clearRetryTimer]);

  // Every mutation funnels through here: a fresh edit restarts the quiet
  // period so a burst of changes collapses into one request, while the max
  // wait keeps continuous editing from postponing the save indefinitely.
  const queueAutoSave = useCallback(() => {
    if (!canEdit) return;
    changeSeqRef.current++;
    setAutoSaveStatus('pending');
    clearStatusResetTimer();
    retryAttemptRef.current = 0;
    clearRetryTimer();
    clearAutoSaveTimer();
    const now = Date.now();
    if (firstQueuedAtRef.current === null) firstQueuedAtRef.current = now;
    const deadline = firstQueuedAtRef.current + AUTO_SAVE_MAX_WAIT_MS;
    const delay = Math.max(0, Math.min(AUTO_SAVE_DEBOUNCE_MS, deadline - now));
    autoSaveTimerRef.current = window.setTimeout(() => {
      autoSaveTimerRef.current = null;
      firstQueuedAtRef.current = null;
      void runSaveRef.current({ silent: true, reason: 'auto' });
    }, delay);
  }, [canEdit, clearAutoSaveTimer, clearRetryTimer, clearStatusResetTimer]);

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  // Pending extend: queued when the target date is outside the current dateRows
  // and the range needs expanding + data reloading before the extend can proceed.
  const pendingExtendRef = React.useRef<{
    mIdx: number;
    sourceRowIdx: number;
    daysToAdd: number;
    completedIndex?: number;
  } | null>(null);

  // Track previous dateRows to detect incremental growth (extend) vs full rebuild (month nav).
  const prevDateRowsRef = React.useRef<DateRow[]>(dateRows);

  // Hydrate machineLists + completedJobMap from DB jobs.
  // When dateRows only grew (extend across month boundary), preserve existing
  // entries and append new ones from DB instead of rebuilding from scratch.
  // This prevents the extend expansion from wiping local/unsaved state.
  React.useEffect(() => {
    const prevRows = prevDateRowsRef.current;
    const currRows = dateRows;
    const dateRowsChanged = currRows !== prevRows;
    prevDateRowsRef.current = currRows;

    const isGrowth =
      currRows.length > prevRows.length &&
      prevRows.length > 0 &&
      currRows[0].isoDate === prevRows[0].isoDate &&
      currRows.length - prevRows.length <= 10;

    const buildEntryFromJob = (job: any): MachineEntry => {
      const packagingRows = (job as any).packaging || [];
      const packAllocations: Record<string, number> = {};
      let packCat = '';
      let palletPacking = false;
      let palletQty = null;

      if (packagingRows.length >= 1) {
        for (const p of packagingRows) {
          packAllocations[p.packaging_type] = p.quantity;
          if (p.pallet_packing) {
            palletPacking = true;
            palletQty = p.pallet_quantity;
          }
        }
        packCat = packagingRows[0].packaging_type;
      }

      const isCompleted = job.lifecycleStatus === 'COMPLETED' || (job as any).status === 'Completed';
      const completionClock = job.completionTime
        ? (job.completionTime.includes('T')
          ? job.completionTime.split('T')[1].substring(0, 5)
          : job.completionTime.substring(0, 5))
        : '';

      const backendQuantity = Number(
        (job as any).quantity ??
        (job as any).productionQuantity ??
        (job as any).grossQuantity ??
        0
      );
      const backendRequiredBottles = Number(
        (job as any).requiredBottles ??
        (job as any).required_bottles ??
        0
      );
      const backendSpeed = Number(
        (job as any).speeds ??
        (job as any).speed ??
        job.cutPerMin ??
        0
      );
      const backendStartTime =
        (job as any).start_time ??
        job.startTime ??
        '07:00';

      const bottle = bottles.find(b => b.id === job.bottleId || b.id === (job as any).bottle_id);
      const product = bottle ? bottle.name : (job.bottleId ? `Bottle ${job.bottleId}` : '');

      return {
        eid: Math.random(),
        jobId: job.jobId || '',
        product,
        // Keep the exact bottle_master id from the DB row. The name alone is
        // not an identity — several bottle ids can share one name.
        bottleId: bottle?.id ?? ((job as any).bottle_id ? String((job as any).bottle_id) : undefined),
        wt: Number((job as any).weight ?? job.weightGrams ?? 0),
        speeds: backendSpeed,
        cut: backendSpeed,
        draw: Number((job as any).draw ?? job.drawTonsPerDay ?? 0),
        qty: backendQuantity,
        section: Number((job as any).section ?? job.sectionCount ?? 0),
        startTime: backendStartTime,
        endTime: isCompleted ? completionClock : '',
        requiredBottles: backendRequiredBottles > 0 ? backendRequiredBottles : backendQuantity,
        estimatedCompletion:
          (job as any).estimated_completion ??
          (job as any).estimatedCompletion ??
          '',
        status: isCompleted ? 'completed' : 'running',
        packingAllocations: packAllocations,
        packingCategory: packCat as any,
        palletPacking,
        palletPackingQty: palletQty
      };
    };

    if (isGrowth) {
      // Incremental: preserve existing machineLists, append new rows from DB.
      const prevLen = prevRows.length;

      setMachineLists(prev => {
        if (prev[0].length !== prevLen) return prev;

        const next = prev.map((list, mIdx) => {
          const extended = [...list];
          for (let i = prevLen; i < currRows.length; i++) {
            const isoDate = currRows[i].isoDate;
            const job = jobs.find(j => {
              if (!j.machineId || !(j.date || j.startDate)) return false;
              return (j.date || j.startDate) === isoDate &&
                parseInt(j.machineId.replace('MAC-', '')) - 1 === mIdx;
            });
            extended.push(job ? buildEntryFromJob(job) : makeNoneEntry(mIdx));
          }
          return extended;
        }) as MachineLists;

        return next;
      });

      setCompletedJobMap(prev => {
        const next = { ...prev };
        for (let i = prevLen; i < currRows.length; i++) {
          for (let m = 0; m < 4; m++) {
            const isoDate = currRows[i].isoDate;
            const matchingJobs = jobs.filter(j => {
              if (!j.machineId || !(j.date || j.startDate)) return false;
              const isCompleted = j.lifecycleStatus === 'COMPLETED' || (j as any).status === 'Completed';
              return (j.date || j.startDate) === isoDate &&
                parseInt(j.machineId.replace('MAC-', '')) - 1 === m &&
                isCompleted;
            });
            if (matchingJobs.length > 0) {
              next[`${m}-${i}`] = matchingJobs.map(j => buildEntryFromJob(j));
            }
          }
        }
        return next;
      });

      return;
    }

    // A jobs/master-data refresh must not wipe edits that only live in this
    // grid (auto-save has not committed them yet). Date-range changes still
    // rebuild: the grid shape has to follow dateRows. Growth was handled above.
    if (!dateRowsChanged && isDirty) {
      return;
    }

    // Full rebuild: dateRows changed completely (month nav, filter, initial load).
    const newLists: typeof INITIAL_MACHINE_LISTS = [
      Array.from({ length: dateRows.length }, () => makeNoneEntry(0)),
      Array.from({ length: dateRows.length }, () => makeNoneEntry(1)),
      Array.from({ length: dateRows.length }, () => makeNoneEntry(2)),
      Array.from({ length: dateRows.length }, () => makeNoneEntry(3)),
    ];
    const newCompleted: Record<string, any[]> = {};

    for (const job of jobs) {
      if (!job.machineId || !(job.date || job.startDate)) continue;
      const planDateStr = job.date || job.startDate;

      const mIdx = parseInt(job.machineId.replace('MAC-', '')) - 1;
      if (mIdx < 0 || mIdx > 3) continue;

      const rowIdx = dateRows.findIndex(r => r.isoDate === planDateStr);
      if (rowIdx === -1) continue;

      const entry = buildEntryFromJob(job);

      if (entry.status === 'completed') {
        const key = mIdx + "-" + rowIdx;
        if (!newCompleted[key]) newCompleted[key] = [];
        newCompleted[key].push(entry);
      } else {
        newLists[mIdx][rowIdx] = entry;
      }
    }

    setMachineLists(newLists);
    setCompletedJobMap(newCompleted);
  }, [jobs, bottles, dateRows, selectedMonth]);

  // Process a queued extend after the date range expanded and machineLists rebuilt.
  React.useEffect(() => {
    const pending = pendingExtendRef.current;
    if (!pending) return;
    pendingExtendRef.current = null;

    const { mIdx, sourceRowIdx, daysToAdd, completedIndex } = pending;
    const list = machineLists[mIdx];
    if (!list || sourceRowIdx < 0 || sourceRowIdx >= list.length) return;

    const sourceEntry = completedIndex !== undefined
      ? completedJobMap[`${mIdx}-${sourceRowIdx}`]?.[completedIndex]
      : list[sourceRowIdx];
    if (!sourceEntry || sourceEntry.product === 'None') return;

    const continuationJobId = sourceEntry.jobId;
    markJobIdsDirty([continuationJobId]);

    // Find the last consecutive row belonging to the same job
    let effectiveRowIdx = sourceRowIdx;
    while (effectiveRowIdx + 1 < list.length) {
      const nextEntry = list[effectiveRowIdx + 1];
      if (!nextEntry || nextEntry.isBlank || nextEntry.product === 'None') break;
      if (nextEntry.jobId !== continuationJobId) break;
      effectiveRowIdx++;
    }

    let filledCount = 0;
    let blockedDate = '';

    for (let d = 1; d <= daysToAdd; d++) {
      const targetRowIdx = effectiveRowIdx + d;
      if (targetRowIdx >= dateRows.length) break;

      const targetEntry = list[targetRowIdx];
      const targetCompleted = completedJobMap[`${mIdx}-${targetRowIdx}`];
      const isTargetBlank =
        (!targetEntry || targetEntry.product === 'None') &&
        (!targetCompleted || targetCompleted.length === 0);

      if (isTargetBlank) {
        filledCount++;
        continue;
      }

      const targetJobId = targetEntry?.jobId;
      if (targetJobId != null && targetJobId === continuationJobId) {
        filledCount++;
        continue;
      }

      blockedDate = dateRows[targetRowIdx].date;
      break;
    }

    if (filledCount === 0 && blockedDate) {
      toast.error(`Cannot extend job. A different job already exists on ${blockedDate}.`);
      return;
    }

    updateMachineLists(prev => {
      const next = [...prev] as MachineLists;
      const currentList = [...next[mIdx]];

      for (let d = 1; d <= filledCount; d++) {
        const targetRowIdx = effectiveRowIdx + d;
        const isOccupied =
          (list[targetRowIdx] && list[targetRowIdx].product !== 'None') ||
          (completedJobMap[`${mIdx}-${targetRowIdx}`]?.length ?? 0) > 0;
        if (isOccupied) continue;
        currentList[targetRowIdx] = {
          ...sourceEntry,
          eid: Math.random(),
          jobId: continuationJobId,
          startTime: '09:00',
          endTime: '',
          status: 'running' as const,
        };
      }

      next[mIdx] = currentList;
      return next;
    });

    setIsDirty(true);

    if (filledCount < daysToAdd && blockedDate) {
      toast.error(`Cannot extend job. A different job already exists on ${blockedDate}.`);
    } else {
      toast.success(`Job extended by ${filledCount} day${filledCount === 1 ? '' : 's'}.`);
    }
  }, [machineLists, completedJobMap, dateRows]);

  // Date rows are fixed; each machine owns an independent flat array.

  const [editModal, setEditModal] = useState<{ mIdx: number; rowIdx: number; newJobStartTime?: string; completedIndex?: number; isContinuation?: boolean; isEndJobReplacement?: boolean } | null>(null);
  const [endJobModal, setEndJobModal] = useState<{ mIdx: number; rowIdx: number } | null>(null);
  const [deleteModal, setDeleteModal] = useState<{ planDate: string; machineNo: string; startTime: string; jobId?: string; section?: number; isCompleted?: boolean } | null>(null);
  const [tooltip, setTooltip] = useState<{ entry: MachineEntry; mIdx: number; rowIdx: number; x: number; y: number } | null>(null);
  const [showSection, setShowSection] = useState(false);
  const [showWt, setShowWt] = useState(false);
  const [showCut, setShowCut] = useState(false);
  const [showFilters, setShowFilters] = useState(true);
  const [isExporting, setIsExporting] = useState(false);

  // Wrap setMachineLists to mark dirty on every change
  const updateMachineLists = useCallback((updater: (prev: MachineLists) => MachineLists) => {
    setMachineLists(prev => {
      const next = updater(prev);
      setIsDirty(true);
      return next;
    });
  }, []);

  // Mark logical jobs (by job_id) as changed. Undefined/null ids (brand-new
  // rows) are ignored — new rows are always included in the save payload.
  const markJobIdsDirty = useCallback((jobIds: (string | undefined)[]) => {
    const affected = jobIds.filter((id): id is string => Boolean(id));
    if (affected.length === 0) return;
    setDirtyJobIds(prev => {
      const next = new Set(prev);
      affected.forEach(id => next.add(id));
      return next;
    });
  }, []);

  // Record a DB row (plan_date|machine_no|start_time|job_id|section) that the
  // user deleted so it is DELETEd on save instead of being re-created by a
  // full-dataset diff. job_id + section disambiguate the exact DB row(s): the
  // same job_id can belong to many dates (extended jobs) and the same
  // (plan_date, machine_no, start_time) slot can hold several section rows.
  const markJobDeleted = useCallback((planDate: string, machineNo: string, startTime: string, jobId?: string, section?: number) => {
    setDeletedJobKeys(prev => {
      const next = new Set(prev);
      next.add(`${planDate}|${machineNo}|${startTime}|${jobId ?? '-'}|${section ?? '-'}`);
      return next;
    });
  }, []);

  const getEndJobBreakdown = (rowIdx: number, mIdx: number) => {
    const completed = completedJobMap[`${mIdx}-${rowIdx}`] ?? [];
    if (completed.length === 0) return null;

    const previous = completed[completed.length - 1];
    if (!previous.endTime) return null;

    const running = machineLists[mIdx]?.[rowIdx];
    const nextEntry = running?.status === 'running' ? running : undefined;
    if (
      nextEntry?.jobId &&
      previous.jobId &&
      String(nextEntry.jobId) === String(previous.jobId)
    ) {
      return null;
    }

    const rowDate = dateRows[rowIdx]?.date;
    const dayValue = rowDate ? (parseDisplayDate(rowDate) || new Date()) : new Date();
    return calculateEndJobDrawBreakdown(
      dayValue,
      completed,
      nextEntry,
      `MAC-${String(mIdx + 1).padStart(2, '0')}`
    );
  };

  const runSave = async (opts: SaveRunOptions): Promise<void> => {
    const { reason } = opts;
    const silent = opts.silent === true;
    const isAuto = reason === 'auto' || reason === 'retry';
    const keepalive = reason === 'unload';

    if (!canEdit) {
      if (!silent) toast.error('You do not have permission to edit production planning.');
      return;
    }

    if (savingRef.current) {
      if (isAuto) {
        clearAutoSaveTimer();
        autoSaveTimerRef.current = window.setTimeout(() => {
          autoSaveTimerRef.current = null;
          void runSaveRef.current({ silent: true, reason: 'auto' });
        }, AUTO_SAVE_DEBOUNCE_MS);
      }
      return;
    }

    clearAutoSaveTimer();
    clearRetryTimer();
    firstQueuedAtRef.current = null;
    if (reason === 'manual') retryAttemptRef.current = 0;

    savingRef.current = true;
    setIsSaving(true);
    clearStatusResetTimer();
    setAutoSaveStatus('saving');

    // Snapshots of everything this request will persist: only these are
    // cleared on success, so edits made while the request is in flight stay
    // marked dirty and are picked up by the next auto-save.
    const sentJobIds = new Set(dirtyJobIds);
    const sentDeletedKeys = new Set(deletedJobKeys);
    const sentSeq = changeSeqRef.current;

    try {
      const calculateChangeover = (mIdx: number, rowIdx: number, startTime: string) => {
        const key = `${mIdx}-${rowIdx}`;
        const completed = completedJobMap[key];
        if (!completed || completed.length === 0) return 0;
        const lastEnd = completed[completed.length - 1].endTime;
        if (!lastEnd) return 0;
        const startParts = startTime.split(':').map(Number);
        const endParts = lastEnd.split(':').map(Number);
        let diff = (startParts[0] * 60 + startParts[1]) - (endParts[0] * 60 + endParts[1]);
        if (diff < 0) diff += 24 * 60;
        return diff;
      };

      // Collect ONLY the records that actually changed:
      //   1) every grid row belonging to a dirty (user-modified) logical job,
      //   2) every brand-new row (no job_id assigned yet).
      // Deleted rows are DELETEd explicitly (deletedJobKeys), never derived
      // from a full-dataset diff.
      const rowsToSave: { entry: MachineEntry; mIdx: number; rowIdx: number }[] = [];
      const seenRowKeys = new Set<string>();

      const collectRow = (entry: MachineEntry, mIdx: number, rowIdx: number) => {
        if (!entry || entry.product === 'None') return;
        const plan_date = dateRows[rowIdx]?.isoDate;
        if (!plan_date) return;
        const machine_no = `MAC-${String(mIdx + 1).padStart(2, '0')}`;
        const rowKey = `${plan_date}|${machine_no}|${entry.startTime || '07:00'}|${entry.section ?? '-'}`;
        if (seenRowKeys.has(rowKey)) return;
        seenRowKeys.add(rowKey);
        rowsToSave.push({ entry, mIdx, rowIdx });
      };

      for (let mIdx = 0; mIdx < 4; mIdx++) {
        for (let rowIdx = 0; rowIdx < dateRows.length; rowIdx++) {
          const completed = completedJobMap[`${mIdx}-${rowIdx}`] ?? [];
          for (const c of completed) {
            if (c.jobId && dirtyJobIds.has(c.jobId)) collectRow(c, mIdx, rowIdx);
          }
          const running = machineLists[mIdx][rowIdx];
          if (running && running.jobId && dirtyJobIds.has(running.jobId)) collectRow(running, mIdx, rowIdx);
        }
      }

      for (let mIdx = 0; mIdx < 4; mIdx++) {
        for (let rowIdx = 0; rowIdx < dateRows.length; rowIdx++) {
          const completed = completedJobMap[`${mIdx}-${rowIdx}`] ?? [];
          for (const c of completed) {
            if (!c.jobId) collectRow(c, mIdx, rowIdx);
          }
          const running = machineLists[mIdx][rowIdx];
          if (running && !running.jobId) collectRow(running, mIdx, rowIdx);
        }
      }

      const deletedNow = Array.from(deletedJobKeys);

      if (rowsToSave.length === 0 && deletedNow.length === 0) {
        // Nothing changed — make zero save API requests.
        setDirtyJobIds(new Set());
        setDeletedJobKeys(new Set());
        setIsDirty(false);
        setAutoSaveStatus('saved');
        armStatusReset();
        if (!silent) toast.info('No changes to save.');
        return;
      }

      // Collects rows whose bottle/section configuration could not be resolved
      // exactly — the save is aborted (instead of reaching the DB and failing
      // on the bottle_configuration foreign key).
      const rowErrors: string[] = [];

      const buildRow = (entry: MachineEntry, mIdx: number, rowIdx: number): ProductionJobRow | null => {
        if (!entry || entry.product === 'None') return null;
        const plan_date = dateRows[rowIdx]?.isoDate;
        if (!plan_date) return null;
        const machine_no = `MAC-${String(mIdx + 1).padStart(2, '0')}`;

        // ── Bottle identity ─────────────────────────────────────────────────
        // The row carries bottle_master.bottle_id. A name is never an identity:
        // several ids can share one name (ids 58 and 80 are both
        // "230 ml Protone"), so a name is only used to recover an id among the
        // bottles actually configured on THIS machine + section.
        const bottleId =
          entry.bottleId || resolveBottleIdForMachine(mIdx + 1, entry.product, entry.section);
        if (!bottleId) {
          const msg =
            `Save failed: no bottle_configuration row matches bottle "${entry.product}" ` +
            `on ${machine_no}${entry.section ? ` section ${entry.section}` : ''} ` +
            `(job ${entry.jobId || 'new'}, ${plan_date}).`;
          console.error(msg);
          rowErrors.push(msg);
          return null;
        }

        // ── Exact (machine, bottle, section) configuration ──────────────────
        // Validate the composite key BEFORE sending it so a bad row produces a
        // clear message instead of a database foreign-key violation.
        let section = entry.section;
        if (!section) {
          const configured = planningRepository.getBottleConfigurations(machine_no, bottleId);
          section = configured.length > 0 ? configured[configured.length - 1].section : MAX_SECTIONS(mIdx);
        }
        const config = planningRepository.getBottleConfiguration(machine_no, bottleId, section);
        if (!config) {
          const msg =
            `Save failed: no bottle_configuration for bottle ${bottleId} ("${entry.product}") ` +
            `on ${machine_no} section ${section} (job ${entry.jobId || 'new'}, ${plan_date}).`;
          console.error(msg);
          rowErrors.push(msg);
          return null;
        }

        const packagingRows: any[] = [];
        if (entry.packingAllocations && Object.keys(entry.packingAllocations).length > 0) {
          for (const [type, qty] of Object.entries(entry.packingAllocations)) {
            packagingRows.push({
              packaging_type: type,
              quantity: qty,
              pallet_packing: entry.palletPacking || false,
              pallet_quantity: entry.palletPackingQty || null
            });
          }
        } else if (entry.packingCategory) {
          packagingRows.push({
            packaging_type: entry.packingCategory,
            quantity: entry.qty,
            pallet_packing: entry.palletPacking || false,
            pallet_quantity: entry.palletPackingQty || null
          });
        }

        const changeover = entry.status === 'running' ? calculateChangeover(mIdx, rowIdx, entry.startTime || '07:00') : 0;

        const metrics = calcProductionMetrics(entry.cut, entry.wt, mIdx + 1);
        const hourlyQty = metrics.totalQuantity / 24;
        const segmentHours = hourlyQty > 0 ? entry.qty / hourlyQty : 0;

        const startParts = (entry.startTime || '07:00').split(':').map(Number);
        const startMins = startParts[0] * 60 + startParts[1];
        const totalMins = startMins + (segmentHours * 60);

        let estCompletion = '';
        if (entry.endTime) {
          estCompletion = entry.endTime;
        } else {
          const roundedTotalMins = Math.round(totalMins);
          const ch = Math.floor(roundedTotalMins / 60) % 24;
          const cm = roundedTotalMins % 60;
          estCompletion = `${String(ch).padStart(2, '0')}:${String(cm).padStart(2, '0')}`;
        }

        return {
          job_id: entry.jobId,
          plan_date,
          machine_no,
          // Exact ids validated against bottle_configuration above.
          bottle_id: bottleId,
          section: config.section,
          weight: config.weight,
          speeds: config.speeds,
          draw: entry.draw,
          quantity: entry.qty,
          requiredBottles: entry.requiredBottles ?? undefined,
          production_hours: Number(segmentHours.toFixed(2)),
          start_time: entry.startTime || '07:00',
          estimated_completion: estCompletion,
          completion_time: entry.status === 'completed' ? (entry.endTime || estCompletion) : undefined,
          changeover_minutes: changeover,
          status: entry.status === 'completed' ? 'Completed' : 'Planned',
          packaging: packagingRows
        } as any;
      };

      const payloadRows = rowsToSave
        .map(({ entry, mIdx, rowIdx }) => buildRow(entry, mIdx, rowIdx))
        .filter((row): row is ProductionJobRow => row !== null);

      if (!silent) {
        console.log("[SAVE] Sending only changed rows:", JSON.stringify(payloadRows.map(r => ({ plan_date: (r as any).plan_date, machine_no: (r as any).machine_no, start_time: (r as any).start_time, job_id: (r as any).job_id })), null, 2));
      }

      if (rowErrors.length > 0) {
        // Abort instead of sending rows that would violate the
        // bottle_configuration (bottle_id, machine_no, section) foreign key.
        if (!silent || reason === 'auto') {
          rowErrors.forEach(msg => toast.error(msg, { duration: 7000 }));
          toast.error(
            `Save aborted: ${rowErrors.length} row(s) have no matching bottle configuration. Fix them and retry.`,
            { duration: 7000 }
          );
        }
        setAutoSaveStatus('error');
        return;
      }

      if (payloadRows.length > 0) {
        // ONE bulk request containing only the changed jobs.
        const batchResult = await planningRepository.createProductionJobsBatch(payloadRows as any, { keepalive });
        if (!silent) console.log("[SAVE] createProductionJobsBatch result:", batchResult);

        if (!batchResult.ok) {
          // Save failed — keep the dirty trackers so the user can retry.
          setAutoSaveStatus('error');
          if (!silent || reason === 'auto') {
            toast.error(batchResult.error || 'Save failed. Please try again.', { duration: 5000 });
          }
          if (isAuto) scheduleRetry();
          return;
        }
      }

      // Persist only the rows the user explicitly deleted — ONE bulk request,
      // falling back to per-row DELETEs if the backend lacks the bulk endpoint.
      const failedDeletes = new Set<string>();
      let deleteErrorMessage = '';
      if (deletedNow.length > 0) {
        const parsedKeys = deletedNow.map((key) => {
          const [planDate, machineNo, startTime, jobIdRaw, sectionRaw] = key.split('|');
          return {
            key,
            plan_date: planDate,
            machine_no: machineNo,
            start_time: startTime,
            job_id: jobIdRaw && jobIdRaw !== '-' ? jobIdRaw : undefined,
            section: sectionRaw && sectionRaw !== '-' ? Number(sectionRaw) : undefined,
          };
        });

        const bulkDelete = await planningRepository.deleteProductionJobsBatch(parsedKeys, { keepalive });
        if (bulkDelete.ok) {
          // All requested rows removed in one request.
        } else if (bulkDelete.fallbackNeeded) {
          await Promise.all(
            parsedKeys.map(async (k) => {
              const del = await planningRepository.deleteProductionJob(
                k.plan_date, k.machine_no, k.start_time, k.job_id, k.section, { keepalive }
              );
              if (!del.ok) failedDeletes.add(k.key);
            })
          );
        } else {
          parsedKeys.forEach((k) => failedDeletes.add(k.key));
          deleteErrorMessage = bulkDelete.error || '';
        }
      }

      // Clear ONLY what this request persisted; anything dirtied while the
      // request was in flight survives and re-arms the debounce.
      setDirtyJobIds(prev => {
        const next = new Set(prev);
        sentJobIds.forEach(id => next.delete(id));
        return next;
      });
      setDeletedJobKeys(prev => {
        const next = new Set(prev);
        sentDeletedKeys.forEach(k => next.delete(k));
        failedDeletes.forEach(k => next.add(k));
        return next;
      });

      const hasNewChanges = changeSeqRef.current > sentSeq;
      const stillDirty = hasNewChanges || failedDeletes.size > 0;
      setIsDirty(stillDirty);

      if (failedDeletes.size > 0) {
        setAutoSaveStatus('error');
        if (!silent || reason === 'auto') {
          toast.error(
            deleteErrorMessage ||
            `Saved changes, but ${failedDeletes.size} deleted job(s) could not be removed from the database. Please retry.`,
            { duration: 5000 }
          );
        }
        if (isAuto) scheduleRetry();
      } else if (hasNewChanges) {
        setAutoSaveStatus('pending');
      } else {
        setAutoSaveStatus('saved');
        armStatusReset();
      }

      if (reason === 'manual' && failedDeletes.size === 0) {
        toast.success('Production data saved successfully to AWS Database.', { duration: 3000 });
      }

      // The bulk save + deletes already updated the in-memory cache, so the
      // grid is refreshed from the cache instead of re-fetching the entire
      // planning dataset.
      refreshPlanner();
      const curFrom = appliedFromDate || defaultPlanningRange.startIso;
      const curTo = appliedToDate || defaultPlanningRange.endIso;
      if (curFrom && curTo) {
        void reloadFlags(curFrom, curTo);
      }
    } catch (e) {
      console.error("[SAVE] ERROR:", e);
      setAutoSaveStatus('error');
      if (!silent || reason === 'auto') toast.error('Save failed. Please try again.');
      if (isAuto) scheduleRetry();
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  const handleSaveToDb = () => {
    void runSave({ reason: 'manual' });
  };

  useEffect(() => {
    runSaveRef.current = runSave;
  });

  // Any change to the grid while there are unsaved edits queues a debounced
  // auto-save. Save bookkeeping itself never touches machineLists or
  // completedJobMap, so a finished save does not re-trigger this effect.
  useEffect(() => {
    if (!isDirty) return;
    queueAutoSave();
  }, [isDirty, machineLists, completedJobMap, queueAutoSave]);

  // Best-effort flush for a closing/backgrounded tab or a module change: send
  // whatever is still dirty immediately, with `keepalive` so the browser lets
  // the request finish while the page goes away. A tab close with pending
  // changes also asks for confirmation so nothing is silently lost.
  useEffect(() => {
    const flushNow = () => {
      if (!isDirtyRef.current || savingRef.current) return;
      clearAutoSaveTimer();
      void runSaveRef.current({ silent: true, reason: 'unload' });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushNow();
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirtyRef.current) return;
      flushNow();
      event.preventDefault();
      event.returnValue = '';
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flushNow);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [clearAutoSaveTimer]);

  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current !== null && isDirtyRef.current && !savingRef.current) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
        void runSaveRef.current({ silent: true, reason: 'unload' });
      }
    };
  }, []);

  // Keyboard shortcut: Ctrl+S (Windows/Linux) or Cmd+S (Mac) to trigger Save
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S')) {
        event.preventDefault();
        if (canEdit && isDirty && !isSaving) {
          handleSaveToDb();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [canEdit, isDirty, isSaving, handleSaveToDb]);


  const allRowIndices = useMemo(() =>
    Array.from({ length: dateRows.length }, (_, i) => i),
    [dateRows.length]);

  const filteredRowIndices = useMemo(() => {
    const hasCustomFilter = Boolean(appliedFromDate || appliedToDate);

    if (hasCustomFilter) {
      return allRowIndices.filter((rowIdx) => {
        const rowIso = dateRowToIso(dateRows[rowIdx]?.date || '');
        if (!rowIso) return false;
        if (appliedFromDate && rowIso < appliedFromDate) return false;
        if (appliedToDate && rowIso > appliedToDate) return false;
        return true;
      });
    }

    return allRowIndices;
  }, [allRowIndices, appliedFromDate, appliedToDate, dateRows]);

  const handleApply = () => {
    console.log('CLICKED APPLY');
    if (draftFromDate && draftToDate && draftFromDate > draftToDate) {
      toast.error('From Date cannot be greater than To Date.');
      return;
    }
    if (draftFromDate && draftToDate) {
      const [fY, fM, fD] = draftFromDate.split('-').map(Number);
      const [tY, tM, tD] = draftToDate.split('-').map(Number);
      const rangeMs = new Date(tY, tM - 1, tD).getTime() - new Date(fY, fM - 1, fD).getTime();
      const rangeDays = Math.round(rangeMs / (1000 * 60 * 60 * 24)) + 1;
      if (rangeDays > 65) {
        toast.error('Date range cannot be more than 65 days.');
        return;
      }
    }
    if (isDirty) {
      const ok = window.confirm(
        'You have unsaved changes that will be lost when changing the date range. Discard them?'
      );
      if (!ok) return;
    }
    setFromDate(draftFromDate);
    setToDate(draftToDate);
    setAppliedFromDate(draftFromDate);
    setAppliedToDate(draftToDate);
    setIsDirty(false);
    setDirtyJobIds(new Set());
    setDeletedJobKeys(new Set());
    cancelPendingAutoSave();
    // Trigger a fresh scoped fetch for the custom range
    if (draftFromDate && draftToDate) {
      reloadJobsForWindow(draftFromDate, draftToDate);
    }
  };

  const handleReset = () => {
    setDraftFromDate('');
    setDraftToDate('');
    setFromDate('');
    setToDate('');
    setAppliedFromDate('');
    setAppliedToDate('');
  };

  const isDateFilterActive = Boolean(appliedFromDate || appliedToDate);

  React.useEffect(() => {
    const { normalized } = getMonthRange(selectedMonth);
    if (selectedMonth !== normalized) {
      setSelectedMonth(normalized);
    }
    if (!draftFromDate) {
      setDraftFromDate(defaultPlanningRange.startIso);
    }
    if (!draftToDate) {
      setDraftToDate(defaultPlanningRange.endIso);
    }
  }, [selectedMonth, draftFromDate, draftToDate, defaultPlanningRange, setSelectedMonth]);

  const switchToMonth = (targetMonth: string) => {
    if (isDirty) {
      const ok = window.confirm(
        'You have unsaved changes that will be lost when switching months. Discard them?'
      );
      if (!ok) return;
    }
    const normalized = normalizeMonthKey(targetMonth);
    const { monthStart, monthEnd } = getMonthRange(normalized);
    setSelectedMonth(normalized);
    setDraftFromDate(monthStart);
    setDraftToDate(monthEnd);
    setFromDate(monthStart);
    setToDate(monthEnd);
    setAppliedFromDate(monthStart);
    setAppliedToDate(monthEnd);
    setIsDirty(false);
    setDirtyJobIds(new Set());
    setDeletedJobKeys(new Set());
    cancelPendingAutoSave();
    // Trigger a fresh scoped fetch for the new month
    reloadJobsForWindow(monthStart, monthEnd);
  };

  const handleExport = async () => {
    if (isExporting) return;

    setIsExporting(true);

    try {
      // exceljs is only needed for export — load it lazily so the initial
      // bundle stays small. CJS interop fallback via .default for safety.
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;

      const startIso = appliedFromDate || defaultPlanningRange.startIso;
      const endIso = appliedToDate || defaultPlanningRange.endIso;

      const visibleDateIsos = filteredRowIndices
        .map(rowIdx => dateRows[rowIdx]?.isoDate ?? '')
        .filter(Boolean);

      const exportRows = await buildExportData(startIso, endIso, bottles, visibleDateIsos);

      if (exportRows.length === 0) {
        toast.info('No data available to export for this date range.');
        setIsExporting(false);
        return;
      }

      const averageTotalDraw = calculateAverageTotalDraw(exportRows);
      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Production Planning');
      worksheet.views = [{ state: 'frozen', ySplit: 4 }];

      // ── Report header: 2 rows above the table ───────────────────────────
      // Row 1: company name. Row 2: report title with the reporting month.
      // Both are merged across the full table width so they stay centred
      // above the columns and never push the table layout around.
      const reportHeader = getReportHeaderLines(startIso);

      worksheet.addRow([reportHeader.company]);
      worksheet.addRow([reportHeader.title]);
      worksheet.mergeCells('A1:Z1');
      worksheet.mergeCells('A2:Z2');

      const reportHeaderRow1 = worksheet.getRow(1);
      const reportHeaderRow2 = worksheet.getRow(2);
      reportHeaderRow1.height = 22;
      reportHeaderRow2.height = 18;
      reportHeaderRow1.font = { bold: true, size: 10 };
      reportHeaderRow2.font = { bold: true, size: 8 };
      reportHeaderRow1.alignment = { horizontal: 'center', vertical: 'middle' };
      reportHeaderRow2.alignment = { horizontal: 'center', vertical: 'middle' };

      // Row 3: Grouped Headers
      const topRow = ['Date'];
      for (let i = 1; i <= 4; i++) {
        topRow.push(`Machine No ${i}`, '', '', '', '', '');
      }
      topRow.push('Total Draw');
      worksheet.addRow(topRow);

      // Row 4: Sub-headers
      const subRow = [''];
      for (let i = 1; i <= 4; i++) {
        subRow.push('Bottle Name', 'Sec', 'Wt', 'Cut', 'Qty', 'Draw');
      }
      subRow.push('');
      worksheet.addRow(subRow);

      // Merge grouped headers
      worksheet.mergeCells('A3:A4'); // Date
      worksheet.mergeCells('B3:G3'); // Machine 1
      worksheet.mergeCells('H3:M3'); // Machine 2
      worksheet.mergeCells('N3:S3'); // Machine 3
      worksheet.mergeCells('T3:Y3'); // Machine 4
      worksheet.mergeCells('Z3:Z4'); // Total Draw

      const dateColIndex = 1;

      // Add Data Rows
      for (const row of exportRows) {
        const rowValues: any[] = [];

        if (row.date) {
          const parsedDate = parseDisplayDate(row.date);
          if (parsedDate) {
            // exceljs converts JS Date objects to Excel serial numbers using their UTC values.
            // In positive timezones like IST (+05:30), a local midnight Date becomes the previous day in UTC.
            // We must construct an explicit UTC Date so exceljs writes the exact intended date to the file.
            const utcDateForExcel = new Date(Date.UTC(parsedDate.getFullYear(), parsedDate.getMonth(), parsedDate.getDate()));
            rowValues.push(utcDateForExcel);
          } else {
            rowValues.push(row.date);
          }
        } else {
          rowValues.push('');
        }

        for (const m of row.machines) {
          rowValues.push(m.product, m.sec, m.wt, m.cut, m.qty, m.draw);
        }

        rowValues.push(row.totalDraw);
        worksheet.addRow(rowValues);
      }

      const averageValues: any[] = Array(26).fill('');
      averageValues[0] = 'Average Total Draw';
      averageValues[25] = averageTotalDraw;
      const averageRow = worksheet.addRow(averageValues);

      // Format Header Rows
      const headerRow1 = worksheet.getRow(3);
      const headerRow2 = worksheet.getRow(4);
      headerRow1.font = { bold: true };
      headerRow2.font = { bold: true };
      headerRow1.alignment = { horizontal: 'center', vertical: 'middle' };
      headerRow2.alignment = { horizontal: 'center', vertical: 'middle' };

      // Rows 1-2 are the report header, so they get no cell borders and are
      // skipped by the data formatting below.
      const firstTableRow = 5;

      worksheet.eachRow((row: ExcelJS.Row, rowNumber: number) => {
        row.eachCell((cell: ExcelJS.Cell, colNumber: number) => {
          if (rowNumber >= 3) {
            cell.border = {
              top: { style: 'thin' },
              left: { style: 'thin' },
              bottom: { style: 'thin' },
              right: { style: 'thin' },
            };

            if (rowNumber >= firstTableRow) {
              if (colNumber === dateColIndex && cell.value instanceof Date) {
                cell.numFmt = 'dd-mmm-yyyy';
                cell.alignment = { horizontal: 'left', vertical: 'middle' };
              } else if (typeof cell.value === 'number') {
                const isInteger = Number.isInteger(cell.value);
                cell.numFmt = isInteger ? '#,##0' : '#,##0.00';
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
              } else {
                cell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
              }
            }
          }
        });
      });

      averageRow.font = { bold: true };
      averageRow.getCell(1).alignment = { horizontal: 'right', vertical: 'middle' };
      averageRow.getCell(26).alignment = { horizontal: 'center', vertical: 'middle' };

      // Auto-fit widths from the table only. The two merged report-header rows
      // are skipped so the long company/title strings never inflate column A.
      const lastRowNumber = worksheet.rowCount;

      worksheet.columns = worksheet.columns.map((column: ExcelJS.Column, colIndex: number) => {
        let max = 10;

        for (let rowNumber = 3; rowNumber <= lastRowNumber; rowNumber++) {
          const value = worksheet.getRow(rowNumber).getCell(colIndex + 1).value;

          const text =
            value instanceof Date
              ? value.toLocaleDateString('en-GB')
              : value === null || value === undefined
                ? ''
                : String(value);

          max = Math.max(max, text.length + 2);
        }

        return {
          ...column,
          width: Math.min(48, max),
        };
      });

      const filename = buildExportFilename(
        _month,
        _year,
        appliedFromDate,
        appliedToDate,
        filteredRowIndices.length !== allRowIndices.length
      );

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      toast.success('Exported production planning to Excel.');
    } catch (error) {
      console.error(error);
      toast.error('Failed to export Excel. Please try again.');
    } finally {
      setIsExporting(false);
    }
  };

  const [isPrinting, setIsPrinting] = useState(false);

  const handlePrint = async () => {
    if (isPrinting) return;
    setIsPrinting(true);

    try {
      // jspdf + autoTable are only needed for printing — load them lazily so
      // the initial bundle stays small. CJS interop fallback via .default.
      const jspdfModule: any = await import('jspdf');
      const jsPDF = jspdfModule.jsPDF ?? jspdfModule.default?.jsPDF;
      const autoTableModule: any = await import('jspdf-autotable');
      const autoTable = autoTableModule.autoTable ?? autoTableModule.default;

      const startIso = appliedFromDate || defaultPlanningRange.startIso;
      const endIso = appliedToDate || defaultPlanningRange.endIso;

      const visibleDateIsos = filteredRowIndices
        .map(rowIdx => dateRows[rowIdx]?.isoDate ?? '')
        .filter(Boolean);

      const exportRows = await buildExportData(startIso, endIso, bottles, visibleDateIsos);

      if (exportRows.length === 0) {
        toast.info('No data available to print for this date range.');
        setIsPrinting(false);
        return;
      }

      const averageTotalDraw = calculateAverageTotalDraw(exportRows);
      const doc = new jsPDF('landscape');

      // ── Report header: company name + dynamic report title, centred ─────
const reportHeader = getReportHeaderLines(startIso);
const centerX = doc.internal.pageSize.getWidth() / 2;

doc.setFont('helvetica', 'bold');
doc.setFontSize(8); // Reduced company name size
doc.text(reportHeader.company, centerX, 11, { align: 'center' });

doc.setFontSize(6); // Reduced subtitle size
doc.text(reportHeader.title, centerX, 16.5, { align: 'center' });

const title = `Production Planning (${startIso} to ${endIso})`;
doc.setFont('helvetica', 'normal');
doc.setFontSize(8); // Reduced main title size
doc.text(title, 14, 25);

      const head: any[] = [
        [
          { content: 'Date', rowSpan: 2, styles: { halign: 'center', valign: 'middle' } },
          { content: 'Machine No 1', colSpan: 6, styles: { halign: 'center' } },
          { content: 'Machine No 2', colSpan: 6, styles: { halign: 'center' } },
          { content: 'Machine No 3', colSpan: 6, styles: { halign: 'center' } },
          { content: 'Machine No 4', colSpan: 6, styles: { halign: 'center' } },
          { content: 'Total Draw', rowSpan: 2, styles: { halign: 'center', valign: 'middle' } }
        ],
        [
          'Bottle Name', 'Sec', 'Wt', 'Cut', 'Qty', 'Draw',
          'Bottle Name', 'Sec', 'Wt', 'Cut', 'Qty', 'Draw',
          'Bottle Name', 'Sec', 'Wt', 'Cut', 'Qty', 'Draw',
          'Bottle Name', 'Sec', 'Wt', 'Cut', 'Qty', 'Draw',
        ]
      ];

      const body: any[] = exportRows.map(row => {
        const rowValues: any[] = [];
        if (row.date) {
          const parsedDate = parseDisplayDate(row.date);
          rowValues.push(parsedDate instanceof Date ? parsedDate.toLocaleDateString('en-GB') : row.date);
        } else {
          rowValues.push('');
        }

        for (const m of row.machines) {
          rowValues.push(m.product, m.sec, m.wt, m.cut, m.qty, m.draw);
        }

        rowValues.push(row.totalDraw);
        return rowValues;
      });

      body.push([
        {
          content: 'Average Total Draw',
          colSpan: 25,
          styles: { halign: 'right', fontStyle: 'bold' },
        },
        { content: averageTotalDraw, styles: { halign: 'center', fontStyle: 'bold' } },
      ]);

      autoTable(doc, {
        head,
        body,
        startY: 30,
        theme: 'grid',
        styles: { fontSize: 7, cellPadding: 1 },
        headStyles: { fillColor: [243, 244, 246], textColor: [17, 24, 39], fontStyle: 'bold' }
      });

      const filename = buildExportFilename(
        _month,
        _year,
        appliedFromDate,
        appliedToDate,
        filteredRowIndices.length !== allRowIndices.length
      ).replace('.xlsx', '.pdf');

      doc.save(filename);
      toast.success('Generated PDF successfully.');
    } catch (error) {
      console.error(error);
      toast.error('Failed to generate PDF. Please try again.');
    } finally {
      setIsPrinting(false);
    }
  };

  // Extend the selected job by N days entirely in local state.
  // Fills existing blank rows on subsequent dates with a continuation of the
  // same job. If the next date already holds the SAME Job ID, allow
  // continuation through it (same job, no error). If it holds a DIFFERENT
  // job, stop and show an error. Never shifts, inserts, or removes any rows.
  // `completedIndex` targets an ended job in the completed list.
  const handleExtendJob = (mIdx: number, rowIdx: number, days: number, completedIndex?: number) => {
    if (!canEdit) {
      toast.error('You do not have permission to edit production planning.');
      return;
    }
    const daysToAdd = Math.max(1, Math.min(10, Math.floor(days) || 1));
    const list = machineLists[mIdx];
    if (!list || rowIdx < 0 || rowIdx >= list.length) return;

    const sourceEntry = completedIndex !== undefined
      ? completedJobMap[`${mIdx}-${rowIdx}`]?.[completedIndex]
      : list[rowIdx];
    if (!sourceEntry || sourceEntry.product === 'None') {
      toast.error('Cannot extend: no job found.');
      return;
    }

    const continuationJobId = sourceEntry.jobId;
    markJobIdsDirty([continuationJobId]);

    // Find the last consecutive row belonging to the same job
    let effectiveRowIdx = rowIdx;
    while (effectiveRowIdx + 1 < list.length) {
      const nextEntry = list[effectiveRowIdx + 1];
      if (!nextEntry || nextEntry.isBlank || nextEntry.product === 'None') break;
      if (nextEntry.jobId !== continuationJobId) break;
      effectiveRowIdx++;
    }

    // Classify each target row: blank, same-job, or different-job.
    // If a target falls outside the current dateRows, attempt to expand
    // the date range automatically (month-boundary support).
    let filledCount = 0;
    let blockedDate = '';

    for (let d = 1; d <= daysToAdd; d++) {
      const targetRowIdx = effectiveRowIdx + d;

      // Target is beyond the current date range — try to expand.
      if (targetRowIdx >= dateRows.length) {
        const sourceIso = dateRows[effectiveRowIdx]?.isoDate;
        if (!sourceIso) break;

        // Compute the target ISO date by offsetting `d` days from the source date.
        const [sy, sm, sd] = sourceIso.split('-').map(Number);
        const targetDate = new Date(sy, sm - 1, sd + d);
        const targetIso = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-${String(targetDate.getDate()).padStart(2, '0')}`;

        // Respect the 65-day planning limit.
        if (dateRows.length >= 65) {
          toast.error('Cannot extend: maximum 65-day planning range reached.');
          return;
        }

        // Compute expanded end date (just enough to include the target day).
        const currentEndIso = appliedToDate || defaultPlanningRange.endIso;
        const [ey, em, ed] = currentEndIso.split('-').map(Number);
        const currentEndDate = new Date(ey, em - 1, ed);
        const newEndIso = targetIso > currentEndIso ? targetIso : currentEndIso;

        // Expand date range. The hydration effect will preserve existing
        // machineLists and append new rows incrementally (no full DB reload).
        setAppliedToDate(newEndIso);
        setDraftToDate(newEndIso);
        setToDate(newEndIso);

        // Queue the extend to run after dateRows grows and new row is appended.
        pendingExtendRef.current = { mIdx, sourceRowIdx: effectiveRowIdx, daysToAdd, completedIndex };

        toast.success('Extending planning range to include the next date…');
        return;
      }

      const targetEntry = list[targetRowIdx];
      const targetCompleted = completedJobMap[`${mIdx}-${targetRowIdx}`];
      const isTargetBlank =
        (!targetEntry || targetEntry.product === 'None') &&
        (!targetCompleted || targetCompleted.length === 0);

      if (isTargetBlank) {
        filledCount++;
        continue;
      }

      // Target row is occupied – check if it belongs to the same job.
      const targetJobId = targetEntry?.jobId;
      if (targetJobId != null && targetJobId === continuationJobId) {
        filledCount++;
        continue;
      }

      // Different job or no matching ID – block extension here.
      blockedDate = dateRows[targetRowIdx].date;
      break;
    }

    if (filledCount === 0 && blockedDate) {
      toast.error(`Cannot extend job. A different job already exists on ${blockedDate}.`);
      return;
    }

    updateMachineLists(prev => {
      const next = [...prev] as MachineLists;
      const currentList = [...next[mIdx]];

      for (let d = 1; d <= filledCount; d++) {
        const targetRowIdx = effectiveRowIdx + d;
        const isOccupied =
          (list[targetRowIdx] && list[targetRowIdx].product !== 'None') ||
          (completedJobMap[`${mIdx}-${targetRowIdx}`]?.length ?? 0) > 0;
        if (isOccupied) continue;
        currentList[targetRowIdx] = {
          ...sourceEntry,
          eid: Math.random(),
          jobId: continuationJobId,
          startTime: '07:00',
          endTime: '',
          status: 'running' as const,
        };
      }

      next[mIdx] = currentList;
      return next;
    });

    setIsDirty(true);

    if (filledCount < daysToAdd && blockedDate) {
      toast.error(`Cannot extend job. A different job already exists on ${blockedDate}.`);
    } else {
      toast.success(`Job extended by ${filledCount} day${filledCount === 1 ? '' : 's'}.`);
    }
  };

  // Remove blank entry at rowIdx from machine mIdx only
  const deleteBlankEntry = (mIdx: number, rowIdx: number) => {
    if (!canEdit) return;
    updateMachineLists(prev => {
      if (!prev[mIdx][rowIdx]?.isBlank) return prev;
      const next = [...prev] as MachineLists;
      const list = [...next[mIdx]];
      list.splice(rowIdx, 1);
      next[mIdx] = list;
      return next;
    });
  };

  const openEdit = (mIdx: number, rowIdx: number) => {
    if (!canEdit) {
      toast.error('You do not have permission to edit production planning.');
      return;
    }
    setEditModal({
      mIdx,
      rowIdx,
      isContinuation: isContinuationEntry(mIdx, rowIdx, machineLists[mIdx]?.[rowIdx]),
    });
  };

  // Open the edit modal for a COMPLETED job entry (editable now)
  const openEditCompleted = (mIdx: number, rowIdx: number, completedIndex: number) => {
    if (!canEdit) {
      toast.error('You do not have permission to edit production planning.');
      return;
    }
    setEditModal({
      mIdx,
      rowIdx,
      completedIndex,
      isContinuation: isContinuationEntry(mIdx, rowIdx, completedJobMap[`${mIdx}-${rowIdx}`]?.[completedIndex]),
    });
  };

  const isEditingCompleted = !!editModal && editModal.completedIndex !== undefined;

  const updateSection = (mIdx: number, rowIdx: number, val: number) => {
    if (!canEdit) return;
    const currentEntry = machineLists[mIdx]?.[rowIdx];
    if (!currentEntry) return;

    // Speed and weight always come from the exact (machine, bottle, section)
    // bottle_configuration row. The bottle is resolved by its id first; the
    // name is only a legacy fallback and is matched against THIS machine's
    // configured bottles only — never another machine's.
    const machineNo = `MAC-${String(mIdx + 1).padStart(2, '0')}`;
    const bottleId = currentEntry.bottleId || resolveBottleIdForMachine(mIdx + 1, currentEntry.product, val);
    const config = bottleId ? lookupConfig(mIdx + 1, bottleId, val) : undefined;

    if (!config) {
      toast.error(
        `Section ${val} was not applied: no bottle_configuration row for bottle "${currentEntry.product}" on ${machineNo} section ${val}.`
      );
      return;
    }

    markJobIdsDirty([currentEntry.jobId]);
    updateMachineLists(prev => {
      const next = [...prev] as MachineLists;
      const list = [...next[mIdx]];
      const entry = list[rowIdx];
      const speeds = config.speeds;
      const qty = calcQty(speeds, mIdx + 1);
      const requiredQty = entry.requiredBottles && entry.requiredBottles > 0 ? entry.requiredBottles : qty;
      const draw = calcDraw(config.weight, requiredQty);
      list[rowIdx] = { ...entry, bottleId, section: val, wt: config.weight, speeds, cut: speeds, qty, draw };
      next[mIdx] = list;
      return next;
    });
  };

  // ── Add Job workflow ──
  const handleAddJob = (mIdx: number, rowIdx: number) => {
    if (!canEdit) {
      toast.error('You do not have permission to edit production planning.');
      return;
    }
    const entry = machineLists[mIdx][rowIdx];
    if (!entry) return;
    setEndJobModal({ mIdx, rowIdx });
  };

  const handleEndJobConfirm = (endTime: string, delayMinutes: number) => {
    if (!endJobModal) return;
    if (!canEdit) {
      toast.error('You do not have permission to edit production planning.');
      return;
    }
    const { mIdx, rowIdx } = endJobModal;
    const currentEntry = machineLists[mIdx][rowIdx];
    const key = `${mIdx}-${rowIdx}`;
    const product = currentEntry.product;

    // Sum actual daily produced quantity across all consecutive rows
    // belonging to the SAME logical job.
    // Bottle/product identity must NOT determine job continuity.
    let cumulativeQty = 0;
    const currentJobId = currentEntry.jobId;

    if (currentJobId) {
      const machineNo = `MAC-${String(mIdx + 1).padStart(2, '0')}`;
      let r = rowIdx;

      while (r >= 0) {
        const e = machineLists[mIdx][r];

        if (!e || e.isBlank || e.jobId !== currentJobId) break;

        const rowDate = dateRows[r]?.isoDate;

        if (rowDate) {
          const entryForCalc =
            r === rowIdx
              ? { ...e, endTime }
              : e;

          cumulativeQty += calculateQuantityForProductionDay(
            rowDate,
            entryForCalc,
            machineNo
          );
        }

        r--;
      }
    }

    // Archive the current running job as completed, storing the job-wide total
    const completedJob: MachineEntry = { ...currentEntry, endTime, status: 'completed', cumulativeQty };

    // New job starts after machine changeover (minutes, shift-day aware: wraps at 24 h)
    const newStartTime = delayMinutes > 0 ? addMinutesToTime(endTime, delayMinutes) : endTime;

    // Create a new blank running entry pre-seeded with the calculated start time
    const newEntry: MachineEntry = {
      ...makeNoneEntry(mIdx),
      startTime: newStartTime,
      status: 'running',
    };

    const completedEntries = [...(completedJobMap[key] ?? []), completedJob];
    const breakdown = calculateEndJobDrawBreakdown(
      dateRows[rowIdx]?.isoDate || new Date(),
      completedEntries,
      newEntry,
      `MAC-${String(mIdx + 1).padStart(2, '0')}`
    );
    const completedJobWithDraw: MachineEntry = {
      ...completedJob,
      draw: breakdown.completedDraws[breakdown.completedDraws.length - 1] ?? 0,
    };

    markJobIdsDirty([currentEntry?.jobId]);
    setCompletedJobMap(prev => ({ ...prev, [key]: [...(prev[key] ?? []), completedJobWithDraw] }));

    updateMachineLists(prev => {
      const next = [...prev] as MachineLists;
      const list = [...next[mIdx]];
      list[rowIdx] = newEntry;
      next[mIdx] = list;
      return next;
    });

    setEndJobModal(null);
    // Open the edit modal pre-seeded with the calculated start time
    setEditModal({ mIdx, rowIdx, newJobStartTime: newStartTime, isEndJobReplacement: true });
  };

  const handleSave = async (payload: EditSavePayload) => {
    if (!editModal) return;
    if (!canEdit) {
      toast.error('You do not have permission to edit production planning.');
      return;
    }
    const { mIdx, rowIdx, completedIndex } = editModal;
    const prevEntry = completedIndex !== undefined
      ? completedJobMap[`${mIdx}-${rowIdx}`]?.[completedIndex]
      : machineLists[mIdx]?.[rowIdx];
    const { bottle, packingCategory, packingAllocations, palletPacking, palletPackingQty, requiredBottles, section, startTime } = payload;
    const cut = bottle.speeds > 0 ? bottle.speeds : 0;
    const qty = calcQty(cut, editModal.mIdx + 1);
    const requiredQtyValue = requiredBottles && requiredBottles > 0 ? requiredBottles : qty;
    const draw = calcDraw(bottle.wt, requiredQtyValue);

    // Refuse a bottle/section combination that does not exist in
    // bottle_configuration. Saving it would either store a wrong weight/speed
    // or, worse, trip the bottle_configuration (bottle_id, machine_no, section)
    // foreign key on the server. Validate BEFORE a job id is reserved.
    const machineNoStr = `MAC-${String(editModal.mIdx + 1).padStart(2, '0')}`;
    const hasBottle = !!bottle.name && bottle.name !== 'None';
    if (hasBottle && !bottle.bottleId) {
      toast.error(
        `Cannot save: bottle "${bottle.name}" has no id configured on ${machineNoStr}. Please re-select the bottle.`,
        { duration: 6000 }
      );
      return;
    }
    if (hasBottle && bottle.bottleId && !lookupConfig(editModal.mIdx + 1, bottle.bottleId, section)) {
      toast.error(
        `Cannot save: no bottle_configuration row for "${bottle.name}" (id ${bottle.bottleId}) ` +
        `on ${machineNoStr} section ${section}.`,
        { duration: 6000 }
      );
      return;
    }
    const updatedFields: Partial<MachineEntry> = {
      isBlank: false,
      product: bottle.name,
      // Exact bottle_master id for the picked configuration — this is what the
      // save path persists, never a name lookup.
      bottleId: bottle.bottleId,
      wt: bottle.wt,
      speeds: bottle.speeds,
      cut,
      draw,
      qty,
      packingCategory,
      packingAllocations,
      palletPacking,
      palletPackingQty: palletPackingQty ?? null,
      requiredBottles: requiredBottles ?? null,
      section,
      startTime: startTime || undefined,
    };

    const completedEntriesForDraw = completedJobMap[`${mIdx}-${rowIdx}`] ?? [];
    const dayValue = parseDisplayDate(dateRows[rowIdx]?.date || '') || new Date();
    if (completedIndex !== undefined && completedEntriesForDraw.length > 0) {
      const updatedCompletedEntries = completedEntriesForDraw.map((entry, index) =>
        index === completedIndex
          ? { ...entry, ...updatedFields, status: 'completed' as const }
          : entry
      );
      const lastCompleted = updatedCompletedEntries[updatedCompletedEntries.length - 1];
      const running = machineLists[mIdx]?.[rowIdx];
      const sameRunningJob = !!(
        running?.status === 'running' &&
        running.jobId &&
        lastCompleted?.jobId &&
        String(running.jobId) === String(lastCompleted.jobId)
      );
      const runningEntry = !sameRunningJob && running?.status === 'running' ? running : undefined;
      const breakdown = calculateEndJobDrawBreakdown(
        dayValue,
        updatedCompletedEntries,
        runningEntry,
        machineNoStr
      );
      updatedFields.draw = breakdown.completedDraws[completedIndex] ?? draw;
    }

    if (editModal.isEndJobReplacement && completedEntriesForDraw.length > 0) {
      const replacementEntry: MachineEntry = {
        ...(machineLists[mIdx]?.[rowIdx] ?? makeNoneEntry(mIdx)),
        ...updatedFields,
        startTime: startTime || editModal.newJobStartTime || machineLists[mIdx]?.[rowIdx]?.startTime || '07:00',
      };
      const breakdown = calculateEndJobDrawBreakdown(
        dayValue,
        completedEntriesForDraw,
        replacementEntry,
        machineNoStr
      );
      updatedFields.draw = breakdown.newDraw;
    }

    // A brand-new job has no job_id yet (blank entry from the End Job flow).
    // Assign its business Job ID immediately — BEFORE anything is saved — so
    // the id lives in local state and any rows later created with "+" inherit
    // the exact same id instead of receiving a separate id on save.
    const isNewJob = completedIndex === undefined && !prevEntry?.jobId;

    let allocatedJobId: string | undefined;
    if (isNewJob) {
      const reserve = await planningRepository.reserveNextJobId(editModal.mIdx + 1);
      if (!reserve.ok || !reserve.jobId) {
        toast.error(reserve.error || 'Failed to allocate a Job ID for the new job.');
        return;
      }
      allocatedJobId = reserve.jobId;
    }

    // jobId is NEVER cleared based on bottle identity.
    // A new job_id is generated only when the user explicitly starts a NEW job
    // (via "End Job" → blank entry → save), where the entry's jobId is undefined
    // from makeNoneEntry. Editing an existing job (even with a different bottle)
    // preserves its jobId. The "+" button also preserves the source jobId.
    const updatedFieldsFinal = allocatedJobId
      ? { ...updatedFields, jobId: allocatedJobId }
      : { ...updatedFields };

    // When the bottle is swapped for a job, the SAME bottle must be applied to
    // every production row sharing the same job_id (all extended/continuation
    // days), not just the row being edited. The job's draw and daily quantity
    // are then recomputed per row from the new bottle. The job_id is preserved
    // across every row.
    const prevJobKey = prevEntry ? jobKeyOf(prevEntry, mIdx) : null;
    // Compare by bottle id first — a name can not tell two bottles apart
    // (ids 58 and 80 are both "230 ml Protone").
    const sameBottle = !!prevEntry && (
      prevEntry.bottleId && bottle.bottleId
        ? prevEntry.bottleId === bottle.bottleId
        : bottle.name === prevEntry.product
    );
    const bottleChanged =
      !!prevEntry &&
      !!prevJobKey &&
      bottle.name !== 'None' &&
      !sameBottle;

    const propagateRunningRows = (lists: MachineLists): MachineLists => {
      if (!bottleChanged || !prevJobKey) return lists;
      const next = [...lists] as MachineLists;
      const list = [...next[mIdx]];
      for (let r = 0; r < list.length; r++) {
        const row = list[r];
        if (!row || row.isBlank || row.product === 'None') continue;
        if (r === rowIdx) continue;
        if (jobKeyOf(row, mIdx) === prevJobKey) {
          list[r] = reapplyBottleConfig(row, bottle, mIdx + 1, section);
        }
      }
      next[mIdx] = list;
      return next;
    };

    const propagateCompletedRows = (completed: CompletedJobMap): CompletedJobMap => {
      if (!bottleChanged || !prevJobKey) return completed;
      const next: CompletedJobMap = { ...completed };
      const editedKey = `${mIdx}-${rowIdx}`;
      for (const [key, entries] of Object.entries(completed)) {
        const keyM = Number(key.split('-')[0]);
        if (keyM !== mIdx) continue;
        const updated = entries.map((entry, idx) => {
          if (entry.isBlank || entry.product === 'None') return entry;
          if (key === editedKey && idx === completedIndex) return entry;
          if (jobKeyOf(entry, mIdx) !== prevJobKey) return entry;
          return reapplyBottleConfig(entry, bottle, mIdx + 1, section);
        });
        next[key] = updated;
      }
      return next;
    };

    if (editModal.completedIndex !== undefined) {
      // Editing a COMPLETED job entry — write back to the completed map
      const key = `${editModal.mIdx}-${editModal.rowIdx}`;
      setCompletedJobMap(prev => {
        const list = prev[key] ?? [];
        const nextList = list.map((entry, idx) =>
          idx === editModal.completedIndex
            ? { ...entry, ...updatedFieldsFinal, status: 'completed' as const }
            : entry
        );
        return propagateCompletedRows({ ...prev, [key]: nextList });
      });
      // Any running continuation row of the same job must adopt the new bottle too.
      updateMachineLists(prev => propagateRunningRows(prev));
    } else {
      updateMachineLists(prev => {
        const next = propagateRunningRows(prev) as MachineLists;
        const list = [...next[editModal.mIdx]];
        list[editModal.rowIdx] = {
          ...list[editModal.rowIdx],
          ...updatedFieldsFinal,
        };
        next[editModal.mIdx] = list;
        return next;
      });
      // Completed rows of the same job adopt the new bottle too.
      setCompletedJobMap(prev => propagateCompletedRows(prev));
    }
    setIsDirty(true);

    // Track the edited record for the incremental save.  Editing an existing
    // job marks its logical job_id dirty; if its start time changed the old
    // (plan_date, machine_no, start_time) DB row must be deleted on save.
    if (prevEntry) {
      markJobIdsDirty(allocatedJobId ? [allocatedJobId] : [prevEntry.jobId]);
      if (prevEntry.startTime && startTime && prevEntry.startTime !== startTime) {
        const planDate = dateRows[rowIdx]?.isoDate;
        const machineNo = `MAC-${String(mIdx + 1).padStart(2, '0')}`;
        if (planDate) markJobDeleted(planDate, machineNo, prevEntry.startTime, prevEntry.jobId, prevEntry.section);
      }
    }

    setEditModal(null);
  };

  const getDrawForDateRow = (rowIdx: number, entry: MachineEntry | null | undefined, mIdx: number) => {
    if (!entry || entry.isBlank || !entry.product || entry.product === 'None') return 0;

    const rowDate = dateRows[rowIdx]?.date;
    if (!rowDate) return 0;

    const rowDateValue = parseDisplayDate(rowDate);
    const dayValue = rowDateValue || new Date();
                           const endJobBreakdown = getEndJobBreakdown(rowIdx, mIdx);
    if (endJobBreakdown) {
      const completed = completedJobMap[`${mIdx}-${rowIdx}`] ?? [];
      const completedIndex = completed.indexOf(entry);
      if (completedIndex >= 0) {
        return endJobBreakdown.completedDraws[completedIndex] ?? 0;
      }
      if (machineLists[mIdx]?.[rowIdx] === entry) {
        return endJobBreakdown.newDraw;
      }
    }

    const requiredQty = entry.requiredBottles && entry.requiredBottles > 0 ? entry.requiredBottles : entry.qty;

    const rawDraw = calculateDrawForProductionDay(dayValue, {
      ...entry,
      qty: requiredQty,
      requiredBottles: entry.requiredBottles,
    }, `MAC-${String(mIdx + 1).padStart(2, '0')}`);

    if (entry.status === 'completed') {
      console.log('[DRAW-DEBUG] Completed job draw trace:', {
        rowIdx,
        rowDate,
        parsedDate: rowDateValue ? rowDateValue.toISOString() : 'NULL (parseDisplayDate failed!)',
        startTime: entry.startTime,
        endTime: entry.endTime,
        cut: entry.cut,
        wt: entry.wt,
        qty: entry.qty,
        requiredBottles: entry.requiredBottles,
        rawDraw,
      });
    }

    return rawDraw;
  };

  // Produced quantity for a job on a given day — derived from the same
  // production-hours model as the Draw column (draw = wt × qty / 1e6).
  const getDailyProducedQty = (rowIdx: number, entry: MachineEntry | null | undefined, mIdx: number) => {
    if (!entry || entry.isBlank || !entry.product || entry.product === 'None') return 0;
    const rowDate = dateRows[rowIdx]?.date;
    if (!rowDate) return 0;
    const rowDateValue = parseDisplayDate(rowDate);
    const dayValue = rowDateValue || new Date();
    const requiredQty = entry.requiredBottles && entry.requiredBottles > 0 ? entry.requiredBottles : entry.qty;
    const rawQty = calculateQuantityForProductionDay(
      dayValue,
      { ...entry, qty: requiredQty, requiredBottles: entry.requiredBottles },
      `MAC-${String(mIdx + 1).padStart(2, '0')}`
    );
    return calcGoodBottles(rawQty);
  };

  // Format a bottle count in lakhs, e.g. 341000 → "3.41L".
  const formatLakh = (qty: number | null | undefined) => {
    if (qty == null || isNaN(qty) || qty <= 0) return '—';
    return `${(qty / 100000).toFixed(2)}L`;
  };

  // Produced quantity for a persisted history job on its plan_date, mirroring
  // getDailyProducedQty exactly (same production-hours model, same round-good
  // step). Used to seed the cumulative running total for Job IDs whose first
  // displayed day begins AFTER the selected date range.
  const getHistoryDailyProducedQty = (jobForHistory: ProductionJob, mIdx: number): number => {
    if (!jobForHistory || !jobForHistory.machineId) return 0;
    const isoDate = jobForHistory.date || jobForHistory.startDate;
    if (!isoDate) return 0;
    const [y, m, d] = isoDate.split('-').map(Number);
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return 0;
    const dayValue = new Date(y, m - 1, d);
    const completionClock = jobForHistory.completionTime
      ? (jobForHistory.completionTime.includes('T')
        ? jobForHistory.completionTime.split('T')[1].substring(0, 5)
        : jobForHistory.completionTime.substring(0, 5))
      : '';
    const requiredQty = jobForHistory.requiredBottles && jobForHistory.requiredBottles > 0
      ? jobForHistory.requiredBottles
      : (jobForHistory.productionQuantity || jobForHistory.grossQuantity || 0);
    const rawQty = calculateQuantityForProductionDay(
      dayValue,
      {
        cut: jobForHistory.cutPerMin || 0,
        wt: jobForHistory.weightGrams || 0,
        qty: requiredQty,
        requiredBottles: jobForHistory.requiredBottles || null,
        startTime: jobForHistory.startTime || '07:00',
        endTime: completionClock,
      },
      `MAC-${String(mIdx + 1).padStart(2, '0')}`
    );
    return calcGoodBottles(rawQty);
  };

  // Accumulated produced quantity BEFORE the currently displayed range, grouped
  // by Machine No + Job ID (mIdx|jobId). Computed from the complete production
  // history in chronological order so a Job ID that crosses the range boundary
  // continues its cumulative from the previous range — the date filter only
  // decides which rows are shown, never where the cumulative Qty starts.
  const preWindowJobCarry = useMemo(() => {
    const carry = new Map<string, number>();
    if (!productionHistory || productionHistory.length === 0) return carry;
    const windowStartIso = appliedFromDate || defaultPlanningRange.startIso;
    if (!windowStartIso) return carry;

    for (const jobForHistory of productionHistory) {
      if (!jobForHistory.machineId) continue;
      const mIdx = parseInt(jobForHistory.machineId.replace('MAC-', ''), 10) - 1;
      if (mIdx < 0 || mIdx > 3) continue;
      const isoDate = jobForHistory.date || jobForHistory.startDate;
      if (!isoDate || isoDate >= windowStartIso) continue;
      const jobId = jobForHistory.jobId ? String(jobForHistory.jobId).trim() : '';
      if (!jobId) continue;
      const key = `${mIdx}|${jobId}`;
      carry.set(key, (carry.get(key) || 0) + getHistoryDailyProducedQty(jobForHistory, mIdx));
    }
    return carry;
  }, [productionHistory, appliedFromDate, defaultPlanningRange]);

  // Cumulative produced quantity for a job spanning multiple dates on the same machine.
  // Walks backward from `rowIdx` through consecutive entries belonging to the same
  // logical job, summing each day's produced quantity. Resets when the job changes.
  // Checks BOTH completedJobMap and machineLists so that ended jobs' production
  // from previous days is included in the cumulative total.
  // Persisted rows (DB jobId) are additionally seeded with their full-history
  // cumulative BEFORE the displayed range (preWindowJobCarry), so a Job ID that
  // continues from a previous month keeps its running total across the range
  // boundary. Grouping: persisted rows group by their DB jobId. Unsaved (not yet saved) rows
  // have no jobId until the backend assigns one on Save, so they group by machine +
  // bottle name instead — the same identity "+"/extend propagates when it copies the
  // source job into the continuation rows. This keeps the live cumulative identical
  // to the value computed after the rows are saved and reloaded.
  const getCumulativeQty = (rowIdx: number, entry: MachineEntry | null | undefined, mIdx: number): number => {
    if (!entry || entry.isBlank || !entry.product || entry.product === 'None') return 0;

    const jobKey = (e: MachineEntry | null | undefined): string | null => {
      if (!e || e.isBlank || !e.product || e.product === 'None') return null;
      const id = e.jobId && String(e.jobId).trim() !== '' ? String(e.jobId) : '';
      if (id) return `db:${id}`;
      const name = e.product.toLowerCase();
      return name ? `local:${mIdx}:${name}` : null;
    };

    const targetKey = jobKey(entry);
    if (!targetKey) return 0;

    // Persisted rows (DB jobId) seed their running total from the complete
    // production history: all produced qty of this Machine + Job ID strictly
    // BEFORE the displayed range. The backward walk below then adds the rows
    // inside the range, so a Job ID continuing from the previous month still
    // starts from its previous accumulated value — the date filter only
    // controls which rows are displayed, not where the cumulative starts.
    let cumulative = 0;
    if (targetKey.startsWith('db:')) {
      cumulative = preWindowJobCarry.get(`${mIdx}|${targetKey.slice(3)}`) || 0;
    }

    for (let r = rowIdx; r >= 0; r--) {
      // Check completedJobMap first — completed jobs have endTime for accurate partial-day calc
      const completed = completedJobMap[`${mIdx}-${r}`] ?? [];
      const completedMatch = completed.find(j => jobKey(j) === targetKey);
      if (completedMatch) {
        cumulative += getDailyProducedQty(r, completedMatch, mIdx);
        continue;
      }
      // Check running entry in machineLists
      const e = machineLists[mIdx][r];
      if (!e || e.isBlank || e.product === 'None' || jobKey(e) !== targetKey) break;
      cumulative += getDailyProducedQty(r, e, mIdx);
    }
    return cumulative;
  };

  // Determines whether `entry` at (mIdx, rowIdx) is a continuation row of the
  // logical job that started on the immediately preceding row of the same machine.
  // Uses the same grouping rules as getCumulativeQty: persisted rows group by DB
  // jobId, unsaved rows group by machine + bottle name. Only the FIRST row of a
  // job group displays the Bottle Name; continuation rows leave it empty.
  const isContinuationEntry = (mIdx: number, rowIdx: number, entry: MachineEntry | null | undefined): boolean => {
    if (!entry || entry.isBlank || !entry.product || entry.product === 'None' || rowIdx <= 0) return false;

    const groupKey = (e: MachineEntry | null | undefined): string | null => {
      if (!e || e.isBlank || !e.product || e.product === 'None') return null;
      const id = e.jobId && String(e.jobId).trim() !== '' ? String(e.jobId) : '';
      if (id) return `db:${id}`;
      const name = e.product.toLowerCase();
      return name ? `local:${mIdx}:${name}` : null;
    };

    const targetKey = groupKey(entry);
    if (!targetKey) return false;

    const prevCompleted = completedJobMap[`${mIdx}-${rowIdx - 1}`] ?? [];
    if (prevCompleted.some(c => groupKey(c) === targetKey)) return true;

    const prevRunning = machineLists[mIdx]?.[rowIdx - 1];
    if (prevRunning && groupKey(prevRunning) === targetKey) return true;

    return false;
  };


  // Total draw for a visual row: sum tons/day across all machines.
  // During changeover (running entry has no bottle set) we continue
  // counting the previous completed job's draw rate — the furnace keeps
  // pulling glass at the same rate while the machine is being changed over.
  const calcTotal = (rowIdx: number) => {
    const rowDate = dateRows[rowIdx]?.date;
    if (!rowDate) return 0;

    const rowDateValue = parseDisplayDate(rowDate);
    const dayValue = rowDateValue || new Date();
    let totalDraw = 0;

    for (let mIdx = 0; mIdx < machineLists.length; mIdx++) {
      const endJobBreakdown = getEndJobBreakdown(rowIdx, mIdx);
      if (endJobBreakdown) {
        totalDraw += (Number(endJobBreakdown.totalDraw) || 0);
        continue;
      }

      const e = machineLists[mIdx][rowIdx];
      const completed = completedJobMap[`${mIdx}-${rowIdx}`] ?? [];
      const hasProduct = e && !e.isBlank && !!e.product && e.product !== 'None';
      const machineEntries = completed.map((job) => ({
        cut: job.cut,
        wt: job.wt,
        qty: job.requiredBottles && job.requiredBottles > 0 ? job.requiredBottles : job.qty,
        requiredBottles: job.requiredBottles,
        startTime: job.startTime || '07:00',
        endTime: job.endTime || undefined,
        machineNo: `MAC-${String(mIdx + 1).padStart(2, '0')}`,
      }));

      if (hasProduct) {
        machineEntries.push({
          cut: e.cut,
          wt: e.wt,
          qty: e.requiredBottles && e.requiredBottles > 0 ? e.requiredBottles : e.qty,
          requiredBottles: e.requiredBottles,
          startTime: e.startTime || '07:00',
          endTime: e.endTime || undefined,
          machineNo: `MAC-${String(mIdx + 1).padStart(2, '0')}`,
        });
      }

      totalDraw += (Number(calculateDailyDrawForEntries(dayValue, machineEntries)) || 0);
    }

    return isNaN(totalDraw) ? 0 : Number(totalDraw.toFixed(2));
  };

  const editingEntry = (() => {
    if (!editModal) return null;
    const { mIdx, rowIdx, completedIndex } = editModal;
    if (completedIndex !== undefined) {
      return completedJobMap[`${mIdx}-${rowIdx}`]?.[completedIndex] ?? null;
    }
    return machineLists[mIdx]?.[rowIdx] ?? null;
  })();

  const showTooltip = (e: React.MouseEvent, entry: MachineEntry, mIdx: number, rowIdx: number) => {
    setTooltip({ entry, mIdx, rowIdx, x: e.clientX, y: e.clientY });
  };
  const moveTooltip = (e: React.MouseEvent) => {
    if (tooltip) setTooltip(t => t ? { ...t, x: e.clientX, y: e.clientY } : null);
  };
  const hideTooltip = () => setTooltip(null);

  const monthLabel = useMemo(() => {
    const { year, month } = getMonthRange(selectedMonth);
    return new Date(year, month - 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  }, [selectedMonth]);

  const isSelectedMonthCurrentMonth = useMemo(() => {
    const today = new Date();
    const currentMonthKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
    return normalizeMonthKey(selectedMonth) === currentMonthKey;
  }, [selectedMonth]);

  // List of all currently visible flagged cells needing bottle selection
  const flaggedCells = useMemo(() => {
    const list: { isoDate: string; mIdx: number; rowIdx: number; text: string }[] = [];
    if (!flags || Object.keys(flags).length === 0) return list;

    dateRows.forEach((dr, rowIdx) => {
      const dateFlags = flags[dr.isoDate];
      if (!dateFlags) return;
      for (let mIdx = 0; mIdx < 4; mIdx++) {
        const flag = dateFlags[String(mIdx + 1)];
        if (!flag) continue;
        const running = machineLists[mIdx]?.[rowIdx];
        const completed = completedJobMap[`${mIdx}-${rowIdx}`] ?? [];
        const hasJob = (running && !running.isBlank && !!running.product && running.product !== 'None') || completed.length > 0;
        if (!hasJob) {
          list.push({ isoDate: dr.isoDate, mIdx, rowIdx, text: flag.original_text });
        }
      }
    });
    return list;
  }, [flags, dateRows, machineLists, completedJobMap]);

  const handleJumpToNextFlag = () => {
    if (flaggedCells.length === 0) return;
    const nextIdx = (currentFlagJumpIdx + 1) % flaggedCells.length;
    setCurrentFlagJumpIdx(nextIdx);
    const target = flaggedCells[nextIdx];
    const cellEl = document.getElementById(`cell-${target.rowIdx}-${target.mIdx}`);
    if (cellEl) {
      cellEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
      cellEl.classList.add('ring-2', 'ring-red-500');
      setTimeout(() => cellEl.classList.remove('ring-2', 'ring-red-500'), 1500);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    // Reset file input so picking the same file again still fires onChange
    e.target.value = '';
    if (isDirty || isSaving || autoSaveTimerRef.current !== null) {
      toast.info('Please wait for your unsaved changes to be saved before importing.');
      return;
    }
    setSelectedImportFile(file);
    setIsImportModalOpen(true);
  };

  const handleImportSuccess = (report: PlanImportReport) => {
    setIsImportModalOpen(false);
    setSelectedImportFile(null);
    const replacedPart = (report.overwritten_days && report.overwritten_days > 0)
      ? `, ${report.overwritten_days} days replaced`
      : '';
    const sheetPrefix = report.sheet_name ? `Sheet "${report.sheet_name}": ` : '';
    toast.success(
      `${sheetPrefix}${report.imported} days imported (${report.filled_days ?? 0} filled from gaps${replacedPart}), ${report.flagged} need a bottle (highlighted in red)`
    );

    const currentFrom = appliedFromDate || defaultPlanningRange.startIso;
    const currentTo = appliedToDate || defaultPlanningRange.endIso;

    let targetDate = report.imported_from || null;
    if (!targetDate) {
      const allDates: string[] = [];
      if (report.flagged_cells && report.flagged_cells.length > 0) {
        report.flagged_cells.forEach(fc => {
          if (fc.plan_date) allDates.push(fc.plan_date);
        });
      }
      if (report.warnings && report.warnings.length > 0) {
        report.warnings.forEach(w => {
          const matches = w.match(/\b\d{4}-\d{2}-\d{2}\b/g);
          if (matches) allDates.push(...matches);
        });
      }
      if (allDates.length > 0) {
        allDates.sort();
        targetDate = allDates[0];
      }
    }

    if (targetDate && (targetDate < currentFrom || targetDate > currentTo)) {
      const targetMonth = targetDate.substring(0, 7);
      switchToMonth(targetMonth);
      return;
    }

    reloadJobsForWindow(currentFrom, currentTo);
    reloadFlags(currentFrom, currentTo);
    refreshPlanner();
  };

  const visibleFlagsCount = useMemo(() => {
    if (!flags) return 0;
    let count = 0;
    dateRows.forEach(row => {
      if (row.isoDate && flags[row.isoDate]) {
        count += Object.keys(flags[row.isoDate]).length;
      }
    });
    return count;
  }, [flags, dateRows]);

  const handleDismissFlag = async (planDate: string, machineNo: number) => {
    if (!canEdit) return;
    try {
      await planningRepository.deletePlanImportFlag(planDate, machineNo);
      const currentFrom = appliedFromDate || defaultPlanningRange.startIso;
      const currentTo = appliedToDate || defaultPlanningRange.endIso;
      void reloadFlags(currentFrom, currentTo);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to remove highlight');
    }
  };

  const handleClearFlagsInRange = async () => {
    if (!canEdit || visibleFlagsCount === 0) return;
    const confirmed = window.confirm(
      `Remove ${visibleFlagsCount} highlighted cells in this view? Bottles are not affected.`
    );
    if (!confirmed) return;
    const currentFrom = appliedFromDate || defaultPlanningRange.startIso;
    const currentTo = appliedToDate || defaultPlanningRange.endIso;
    try {
      const res = await planningRepository.deletePlanImportFlagsRange(currentFrom, currentTo);
      toast.success(`Removed ${res.deleted} highlighted cell${res.deleted === 1 ? '' : 's'}`);
      void reloadFlags(currentFrom, currentTo);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to clear highlights');
    }
  };

  return (
    <div className="pp-root w-full max-w-full min-w-0 overflow-x-clip md:overflow-visible space-y-4">
      <style>{`
        @media (max-width: 767px) {
          .pp-root {
            overflow-x: visible !important;
            overflow-y: visible !important;
            min-height: 0 !important;
          }
          .pp-card {
            overflow: visible !important;
            min-height: 0 !important;
          }
          .pp-table-scroll {
            max-height: none !important;
            height: auto !important;
            min-height: 0 !important;
            overflow-x: auto !important;
            overflow-y: visible !important;
            -webkit-overflow-scrolling: touch;
            overscroll-behavior-x: contain;
            touch-action: pan-x pan-y;
          }
          /* Disable vertical sticky header on mobile to avoid scroll traps,
             but keep the Date column locked (sticky-left) so it stays visible. */
          .pp-table-scroll thead {
            position: static !important;
            top: auto !important;
          }
          .pp-table-scroll th.sticky,
          .pp-table-scroll td.sticky {
            z-index: 2 !important;
          }
        }
      `}</style>
      {/* Filters Card */}
      <div className="pp-card w-full max-w-full min-w-0 overflow-hidden bg-white border border-[#D1D5DB] rounded-lg">
        {/* Card Header */}
        <div className="flex items-center justify-between px-4 py-3">
          <div className="flex items-center gap-2">
            <Filter size={14} className="text-[#6B7280]" />
            <span className="text-sm font-semibold text-[#374151]">Filters</span>
          </div>
          <button
            type="button"
            onClick={() => setShowFilters(v => !v)}
            className="flex items-center gap-1.5 h-7 px-2.5 text-xs font-medium text-[#6B7280] border border-[#E5E7EB] rounded bg-white hover:bg-[#F8FAFC] transition-colors">
            {showFilters ? 'Hide Filters' : 'Show Filters'}
            {showFilters ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
        </div>

        {showFilters && (
          <>
            <div className="border-t border-[#E5E7EB]" />
            <div className="px-4 py-3 flex flex-wrap items-center gap-3 min-w-0">

              {/* Filter controls row */}
              <div className="flex flex-col gap-3 w-full min-w-0 md:flex-row md:items-end md:gap-0">
                {/* Date filters */}
                <div className="grid grid-cols-2 gap-2 w-full min-w-0 md:flex md:items-end md:gap-2 md:w-auto">
                  <div className="min-w-0 md:min-w-auto">
                    <label className="block text-[11px] font-medium text-[#6B7280] mb-0.5">
                      From Date
                    </label>
                    <input
                      type="date"
                      value={draftFromDate}
                      onChange={e => setDraftFromDate(e.target.value)}
                      className="h-8 w-full min-w-0 px-2 text-[11px] border border-[#E5E7EB] rounded bg-white text-[#111827] focus:outline-none focus:border-[#2563EB] md:w-auto md:text-xs"
                    />
                  </div>

                  <div className="min-w-0 md:min-w-auto">
                    <label className="block text-[11px] font-medium text-[#6B7280] mb-0.5">
                      To Date
                    </label>
                    <input
                      type="date"
                      value={draftToDate}
                      onChange={e => setDraftToDate(e.target.value)}
                      className="h-8 w-full min-w-0 px-2 text-[11px] border border-[#E5E7EB] rounded bg-white text-[#111827] md:w-auto md:text-xs"
                    />
                  </div>

                  {/* Action buttons */}
                  <div className="col-span-2 grid grid-cols-2 gap-2 w-full min-w-0 md:flex md:items-center md:gap-1.5 md:w-auto">
                    <button
                      type="button"
                      onClick={handleApply}
                      className="h-8 w-full min-w-0 px-3 text-xs font-semibold bg-[#2563EB] text-white rounded hover:bg-[#1D4ED8] transition-colors md:w-auto"
                    >
                      Apply
                    </button>

                    <button
                      type="button"
                      onClick={handleReset}
                      className="h-8 w-full min-w-0 px-3 text-xs font-medium border border-[#E5E7EB] rounded bg-white text-[#374151] hover:bg-[#F8FAFC] transition-colors md:w-auto"
                    >
                      Clear Filter
                    </button>
                  </div>
                </div>

                {/* Month navigation - far right */}
                <div className="grid grid-cols-3 gap-1.5 w-full min-w-0 md:ml-auto md:flex md:items-center md:gap-1.5 md:w-auto">
                  {/* Previous Month */}
                  <button
                    onClick={() => {
                      const [currentYear, currentMonth] =
                        normalizeMonthKey(selectedMonth).split('-').map(Number);

                      const previousDate = new Date(currentYear, currentMonth - 2, 1);
                      const previousMonth = `${previousDate.getFullYear()}-${String(
                        previousDate.getMonth() + 1
                      ).padStart(2, '0')}`;

                      switchToMonth(previousMonth);
                    }}
                    className="h-8 min-w-0 flex items-center justify-center gap-1 px-1 text-[10px] font-medium border border-[#E5E7EB] rounded bg-white text-[#374151] hover:bg-[#F8FAFC] transition-colors md:justify-start md:px-2.5 md:text-xs"
                  >
                    <ChevronLeft size={12} className="shrink-0" />
                    <span className="truncate">Previous Month</span>
                  </button>

                  {/* Current Month */}
                  <button
                    onClick={() => {
                      const today = new Date();
                      const currentMonth = `${today.getFullYear()}-${String(
                        today.getMonth() + 1
                      ).padStart(2, '0')}`;

                      switchToMonth(currentMonth);
                    }}
                    className={`h-8 min-w-0 px-1 text-[10px] font-medium border rounded transition-colors md:px-2.5 md:text-xs ${isSelectedMonthCurrentMonth
                      ? 'bg-[#2563EB] text-white border-[#2563EB] hover:bg-[#1D4ED8]'
                      : 'border-[#E5E7EB] bg-white text-[#374151] hover:bg-[#F8FAFC]'
                      }`}
                  >
                    <span className="block truncate">Current Month</span>
                  </button>

                  {/* Next Month */}
                  <button
                    onClick={() => {
                      const [currentYear, currentMonth] =
                        normalizeMonthKey(selectedMonth).split('-').map(Number);

                      const nextDate = new Date(currentYear, currentMonth, 1);
                      const nextMonth = `${nextDate.getFullYear()}-${String(
                        nextDate.getMonth() + 1
                      ).padStart(2, '0')}`;

                      switchToMonth(nextMonth);
                    }}
                    className="h-8 min-w-0 flex items-center justify-center gap-1 px-1 text-[10px] font-medium border border-[#E5E7EB] rounded bg-white text-[#374151] hover:bg-[#F8FAFC] transition-colors md:justify-start md:px-2.5 md:text-xs"
                  >
                    <span className="truncate">Next Month</span>
                    <ChevronRight size={12} className="shrink-0" />
                  </button>
                </div>
              </div>
            </div>

            <div className="border-t border-[#E5E7EB]" />
            <div className="px-4 py-2 flex flex-col gap-2 min-w-0 md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-2">
              {/* Left: Column toggles & Flagged Badge */}
              <div className="flex flex-col gap-2 min-w-0 md:flex-row md:flex-wrap md:items-center md:gap-2">
                <div className="grid grid-cols-3 gap-1.5 w-full min-w-0 md:flex md:items-center md:gap-2 md:w-auto">
                <button
                  onClick={() => setShowSection(s => !s)}
                  className={`flex items-center justify-center gap-1 sm:gap-1.5 h-7 min-w-0 px-1.5 text-[10px] font-semibold rounded-full border transition-all whitespace-nowrap md:justify-start md:px-2.5 md:text-xs
                    ${showSection
                      ? 'bg-[#7C3AED] text-white border-[#7C3AED] shadow-sm'
                      : 'bg-white text-[#6B7280] border-[#E5E7EB] hover:border-[#7C3AED] hover:text-[#7C3AED]'
                    }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 transition-colors ${showSection ? 'bg-white' : 'bg-[#D1D5DB]'}`} />
                  <span className="truncate">Section {showSection ? 'ON' : 'OFF'}</span>
                </button>
                <button
                  onClick={() => setShowWt(s => !s)}
                  className={`flex items-center justify-center gap-1 sm:gap-1.5 h-7 min-w-0 px-1.5 text-[10px] font-semibold rounded-full border transition-all whitespace-nowrap md:justify-start md:px-2.5 md:text-xs
                    ${showWt
                      ? 'bg-[#7C3AED] text-white border-[#7C3AED] shadow-sm'
                      : 'bg-white text-[#6B7280] border-[#E5E7EB] hover:border-[#7C3AED] hover:text-[#7C3AED]'
                    }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 transition-colors ${showWt ? 'bg-white' : 'bg-[#D1D5DB]'}`} />
                  <span className="truncate">Weight {showWt ? 'ON' : 'OFF'}</span>
                </button>
                <button
                  onClick={() => setShowCut(s => !s)}
                  className={`flex items-center justify-center gap-1 sm:gap-1.5 h-7 min-w-0 px-1.5 text-[10px] font-semibold rounded-full border transition-all whitespace-nowrap md:justify-start md:px-2.5 md:text-xs
                    ${showCut
                      ? 'bg-[#7C3AED] text-white border-[#7C3AED] shadow-sm'
                      : 'bg-white text-[#6B7280] border-[#E5E7EB] hover:border-[#7C3AED] hover:text-[#7C3AED]'
                    }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 transition-colors ${showCut ? 'bg-white' : 'bg-[#D1D5DB]'}`} />
                  <span className="truncate">Cut Speed {showCut ? 'ON' : 'OFF'}</span>
                </button>
                </div>

                {flaggedCells.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 px-2.5 py-1 rounded-full bg-red-50 border border-red-200 text-red-700 text-xs md:ml-2">
                    <AlertCircle size={13} className="text-red-500 shrink-0" />
                    <span className="font-semibold">{flaggedCells.length}</span>
                    <span>{flaggedCells.length === 1 ? 'cell needs a bottle' : 'cells need a bottle'}</span>
                    <button
                      type="button"
                      onClick={handleJumpToNextFlag}
                      className="ml-1 px-1.5 py-0.5 rounded bg-white hover:bg-red-100 border border-red-300 text-[11px] font-medium text-red-700 transition-colors"
                    >
                      Jump to next
                    </button>
                  </div>
                )}
              </div>

              {/* Right: Action buttons */}
              <div className="grid grid-cols-4 gap-1.5 w-full min-w-0 md:flex md:items-center md:gap-2 md:w-auto">
                <button
                  onClick={handlePrint}
                  disabled={isPrinting}
                  aria-label={isPrinting ? 'Printing...' : 'Print'}
                  title={isPrinting ? 'Printing...' : 'Print'}
                  className="h-11 min-w-0 flex flex-col items-center justify-center gap-0.5 px-1 text-[10px] leading-tight font-medium border border-[#E5E7EB] rounded bg-white text-[#374151] hover:bg-[#F8FAFC] transition-colors disabled:opacity-60 disabled:cursor-not-allowed md:h-9 md:flex-row md:justify-start md:gap-2 md:px-7 md:text-sm md:leading-normal">
                  <Printer size={14} className="shrink-0" />
                  <span className="max-w-full truncate">{isPrinting ? 'Printing...' : 'Print'}</span>
                </button>

                <button
                  onClick={handleExport}
                  disabled={isExporting}
                  aria-label={isExporting ? 'Exporting...' : 'Export'}
                  title={isExporting ? 'Exporting...' : 'Export'}
                  className="h-11 min-w-0 flex flex-col items-center justify-center gap-0.5 px-1 text-[10px] leading-tight font-medium border border-[#E5E7EB] rounded bg-white text-[#374151] hover:bg-[#F8FAFC] transition-colors disabled:opacity-60 disabled:cursor-not-allowed md:h-9 md:flex-row md:justify-start md:gap-2 md:px-6 md:text-sm md:leading-normal">
                  <Download size={14} className="shrink-0" />
                  <span className="max-w-full truncate">{isExporting ? 'Exporting...' : 'Export'}</span>
                </button>

                {canEdit && (
                  <>
                    <input
                      type="file"
                      ref={fileInputRef}
                      accept=".xlsx"
                      className="hidden"
                      onChange={handleFileSelect}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      aria-label="Import Excel"
                      title="Import Excel"
                      className="h-11 min-w-0 flex flex-col items-center justify-center gap-0.5 px-1 text-[10px] leading-tight font-medium border border-[#E5E7EB] rounded bg-white text-[#374151] hover:bg-[#F8FAFC] transition-colors md:h-9 md:flex-row md:justify-start md:gap-2 md:px-4 md:text-sm md:leading-normal">
                      <Upload size={14} className="shrink-0" />
                      <span className="max-w-full truncate">Import Excel</span>
                    </button>
                  </>
                )}

                {canEdit && visibleFlagsCount > 0 && (
                  <button
                    type="button"
                    onClick={handleClearFlagsInRange}
                    aria-label={`Clear all unmatched bottle highlights in the current view (${visibleFlagsCount})`}
                    title="Clear all unmatched bottle highlights in the current view"
                    className="col-span-4 order-2 w-full min-w-0 h-9 flex items-center justify-center gap-1.5 px-3 text-sm font-medium border border-rose-200 rounded bg-rose-50 text-rose-700 hover:bg-rose-100 transition-colors cursor-pointer md:order-0 md:col-auto md:w-auto md:justify-start">
                    <X size={14} className="shrink-0" /> Clear highlights ({visibleFlagsCount})
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    reloadJobsForWindow(appliedFromDate, appliedToDate);
                    void reloadFlags(appliedFromDate, appliedToDate);
                  }}
                  aria-label="Refresh"
                  title="Refresh"
                  className="order-1 h-11 min-w-0 flex flex-col items-center justify-center gap-0.5 px-1 text-[10px] leading-tight font-medium border border-[#E5E7EB] rounded bg-white text-[#374151] hover:bg-[#F8FAFC] transition-colors md:order-0 md:h-9 md:flex-row md:justify-start md:gap-2 md:px-4 md:text-sm md:leading-normal">
                  <RefreshCw size={14} className="shrink-0" />
                  <span className="max-w-full truncate">Refresh</span>
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Table Container */}
      <div className="pp-card w-full max-w-full min-w-0 overflow-hidden bg-white border border-[#E5E7EB] rounded-lg">
        {/* Toolbar */}
        <div className="flex items-center justify-between px-4 py-2 border-b border-[#E5E7EB] bg-[#F8FAFC]">
          <div className="flex items-center">
            <span className="text-s font-medium text-[#6B7280]">
              Production Planning
            </span>
            <span className="text-s font-semibold text-[#1e5be1] whitespace-nowrap ml-2">
              {monthLabel}
            </span>
          </div>

          {/* <button
            onClick={handleSaveToDb}
            disabled={!isDirty || isSaving}
            className={`h-10 flex items-center gap-2 px-5 text-sm font-semibold rounded-md transition-colors
      ${isDirty && !isSaving
                ? 'bg-[#2563EB] text-white hover:bg-[#1D4ED8]'
                : 'bg-[#E5E7EB] text-[#9CA3AF] cursor-not-allowed'
              }`}
          >
            <Save size={15} />
            {isSaving ? 'Saving…' : 'Save'}
          </button> */}
        </div>
        <div className="pp-table-scroll w-full max-w-full min-w-0 max-h-[calc(100vh-240px)] overflow-x-auto overflow-y-auto overscroll-x-contain touch-pan-x">
            <table id="production-planning-table" className="w-full min-w-230 md:min-w-375 border-collapse text-sm">
              <thead className="sticky top-0 z-10">
                {/* Machine group header */}
                <tr className="bg-[#DBEAFE] border-b border-[#BFDBFE]">
                  <th className="px-1.5 py-1 md:px-3 md:py-2.5 text-left text-xs font-semibold text-[#1E40AF] border-r border-[#BFDBFE] w-24 md:w-15 sticky left-0 bg-[#DBEAFE]">
                    Date
                  </th>
                  {[1, 2, 3, 4].map(n => (
                    <th key={n} colSpan={3 + (showSection ? 1 : 0) + (showWt ? 1 : 0) + (showCut ? 1 : 0)} className="px-1.5 py-1 md:px-3 md:py-2.5 text-center text-xs font-semibold text-[#1E40AF] border-r border-[#BFDBFE]">
                      Machine No {n}
                    </th>
                  ))}
                  <th className="px-1.5 py-1 md:px-3 md:py-2.5 text-center text-xs font-semibold text-[#1E40AF] w-20">
                    Total Draw
                  </th>
                </tr>
                {/* Sub-header */}
                <tr className="bg-[#EFF6FF] border-b border-[#E5E7EB]">
                  <th className="px-1.5 py-1 md:px-3 md:py-2 text-left text-xs font-semibold text-[#374151] border-r border-[#E5E7EB] sticky left-0 bg-[#EFF6FF]"></th>
                  {[0, 1, 2, 3].map(mIdx => (
                    <React.Fragment key={mIdx}>
                      <th className="px-1.5 py-1 md:px-2 md:py-2 text-center text-xs font-semibold text-black border-r border-[#E5E7EB] w-40 bg-[#EFF6FF]">
                        Bottle Name
                      </th>
                      {showSection && (
                        <th className="px-1.5 py-1 md:px-2 md:py-2 text-center text-xs font-semibold text-[#7C3AED] border-r border-[#E5E7EB] w-10 bg-[#F5F3FF]">Section</th>
                      )}
                      {showWt && (
                        <th className="px-1.5 py-1 md:px-2 md:py-2 text-center text-xs font-semibold text-[#050505] border-r border-[#E5E7EB] w-13.75">Weight</th>
                      )}
                      {showCut && (
                        <th className="px-1.5 py-1 md:px-2 md:py-2 text-center text-xs font-semibold text-[#000000] border-r border-[#E5E7EB] w-15">Cut</th>
                      )}
                      <th className="px-1.5 py-1 md:px-2 md:py-2 text-center text-xs font-semibold text-[#000000] border-r border-[#E5E7EB] w-15">Quantity</th>
                      <th className="px-1.5 py-1 md:px-2 md:py-2 text-center text-xs font-semibold text-[#000000] border-r border-[#E5E7EB] w-13.75">Draw</th>
                    </React.Fragment>
                  ))}
                  <th className="px-1.5 py-1 md:px-2 md:py-2 text-center text-xs font-semibold text-[#374151]"></th>
                </tr>
              </thead>
              <tbody>
                {filteredRowIndices.flatMap((rowIdx, displayIdx) => {
                  const dateRow = dateRows[rowIdx];
                  const isSunday = sundayRowIndices.has(rowIdx);
                  const isHoliday = holidayRowIndices.has(rowIdx);
                  const holidayName = isHoliday ? holidayMap.get(dateRow?.isoDate) ?? '' : '';
                  const baseBg = isHoliday
                    ? 'bg-red-100'
                    : isSunday
                      ? 'bg-[#ffe4b7]/40'
                      : displayIdx % 2 === 0
                        ? 'bg-white'
                        : 'bg-[#F8FAFC]';
                  const dateBg = isHoliday ? 'bg-red-200' : isSunday ? 'bg-[#fcd99f]' : baseBg;

                  const fmtTime = (t?: string) => {
                    if (!t) return '—';
                    const [h, m] = t.split(':');
                    const hr = parseInt(h, 10);
                    return `${hr % 12 || 12}:${m} ${hr < 12 ? 'AM' : 'PM'}`;
                  };

                  // Per-machine: build ordered job list [completed..., running]
                  const machineJobs = machineLists.map((list, mIdx) => {
                    const completed = completedJobMap[`${mIdx}-${rowIdx}`] ?? [];
                    const running = list[rowIdx] ?? null;
                    return { completed, running };
                  });

                  const maxSlots = Math.max(
                    ...machineJobs.map(({ completed, running }) =>
                      completed.length + (running ? 1 : 0)
                    ), 1
                  );

                  return Array.from({ length: maxSlots }, (_, slotIdx) => {
                    const isFirstSlot = slotIdx === 0;
                    const isLastSlot = slotIdx === maxSlots - 1;

                    return (
                      <tr key={`${rowIdx}-${slotIdx}`}
                        className={`${baseBg} ${isLastSlot ? 'border-b border-[#E5E7EB]' : 'border-b border-[#F0F4F8]'}`}>

                        {/* Date — rowSpan across all sub-rows for this date */}
                        {isFirstSlot && (
                          <td
                            rowSpan={maxSlots}
                            className={`px-1.5 pb-1 text-xs md:px-2 md:pb-0 md:text-[13px] text-[#111827] border-r border-[#E5E7EB] font-semibold whitespace-nowrap sticky left-0 align-top pt-1 ${dateBg}`}
                          >
                            <div
                              className="relative group cursor-default"
                              title={isHoliday && holidayName ? holidayName : undefined}
                            >
                              <div>{dateRow?.date ?? ''}</div>
                              <div className="text-[12px] font-normal text-[#6B7280]">
                                {dateRow?.weekday ?? ''}
                              </div>

                              {isHoliday && holidayName && (
                                <div className="absolute left-full top-0 ml-2 z-50 hidden group-hover:block">
                                  <div className="bg-[#e71212] text-white text-[10px] font-medium px-2 py-1 rounded shadow-lg whitespace-nowrap">
                                    {holidayName}
                                  </div>
                                </div>
                              )}
                            </div>
                          </td>
                        )}

                        {/* Machine columns — one <td> per column, per slot */}
                        {machineJobs.map(({ completed, running }, mIdx) => {
                          const numCompleted = completed.length;
                          const hasRunning = running !== null;

                          const validMachine = VALID_SECTIONS(mIdx);

                          // Running job is always pinned to the LAST slot so all machines' active
                          // jobs land on the same horizontal row regardless of completed count.
                          const isRunningSlot = hasRunning && slotIdx === maxSlots - 1;

                          // Completed jobs are packed to the top; empty slots fill the gap above them.
                          const completedOffset = maxSlots - 1 - numCompleted; // slots before first completed
                          const completedIdx = slotIdx - completedOffset;
                          const completedJob = !isRunningSlot && completedIdx >= 0 && completedIdx < numCompleted
                            ? completed[completedIdx]
                            : null;
                          const isEmpty = !isRunningSlot && completedJob === null;

                          // ── Empty slot ──────────────────────────────────────────
                          if (isEmpty) {
                            return (
                              <React.Fragment key={mIdx}>
                                <td className={`border-r border-[#E5E7EB] ${baseBg}`} />
                                {showSection && <td className={`border-r border-[#E5E7EB] ${baseBg}`} />}
                                {showWt && <td className={`border-r border-[#E5E7EB] ${baseBg}`} />}
                                {showCut && <td className={`border-r border-[#E5E7EB] ${baseBg}`} />}
                                <td className={`border-r border-[#E5E7EB] ${baseBg}`} />
                                <td className={`border-r border-[#E5E7EB] ${baseBg}`} />
                              </React.Fragment>
                            );
                          }

                          // ── Completed/ended job row — rendered exactly like a
                          // running job (no special greyed-out layout) ─────────────
                          if (completedJob) {
                            const completedDraw = getDrawForDateRow(rowIdx, completedJob, mIdx);
                            const isLowSec = completedJob.section !== undefined &&
                              validMachine.includes(completedJob.section) &&
                              completedJob.section < validMachine[validMachine.length - 1];
                           const accentColor = isLowSec ? '#EF4444' : '#16A34A';
                            const cellBg = 'bg-[#DBEAFE]';
                            const txt = 'text-sm text-[#6B7280]';
                            const isComplContinuation = isContinuationEntry(mIdx, rowIdx, completedJob);
                            return (
                              <React.Fragment key={mIdx}>
                                {/* BN */}
                                <td className={`px-1.5 py-1 border-l-2 border-r border-[#E5E7EB] md:px-2 md:py-1.5 ${cellBg}`}
                                  style={{ borderLeftColor: accentColor }}>
                                  <div className="flex items-center justify-between gap-1 mb-0.5">
                                    <div className="flex items-center gap-0.5">
                                      <Clock size={7} className="text-[#6B7280] shrink-0" />
                                      <span className="text-[8px] text-[#6B7280]">
                                        {fmtTime(completedJob.startTime)} → {fmtTime(completedJob.endTime)}
                                      </span>
                                    </div>
                                  </div>
                                  <p
                                    onMouseEnter={e => !isComplContinuation && completedJob.product && completedJob.product !== 'None' ? showTooltip(e, completedJob, mIdx, rowIdx) : undefined}
                                    onMouseMove={moveTooltip}
                                    onMouseLeave={hideTooltip}
                                    className={`text-[11px] font-semibold truncate leading-tight cursor-default ${completedJob.product && completedJob.product !== 'None' ? 'text-[#111827]' : 'text-[#9CA3AF] italic'}`}>
                                    {isComplContinuation ? '' : (completedJob.product && completedJob.product !== 'None' ? completedJob.product : '—')}
                                  </p>
                                  <div className="flex items-center gap-1">
                                    {canEdit && (
                                      <>
                                        <button
                                          onClick={() => openEditCompleted(mIdx, rowIdx, completedIdx)}
                                          title="Edit completed job"
                                          className="w-5 h-5 shrink-0 flex items-center justify-center rounded text-[#2563EB] bg-[#EFF6FF] hover:bg-[#DBEAFE] border border-[#BFDBFE] transition-colors"
                                        >
                                          <Pencil size={8} />
                                        </button>
                                        <button
                                          onClick={() => handleExtendJob(mIdx, rowIdx, 1, completedIdx)}
                                          title="Extend this ended job by one day to the next blank date"
                                          className="w-5 h-5 shrink-0 flex items-center justify-center rounded text-[#16A34A] bg-[#F0FDF4] hover:bg-[#DCFCE7] border border-[#BBF7D0] transition-colors"
                                        >
                                          <Plus size={8} />
                                        </button>
                                        <button
                                          onClick={() => {
                                            if (!completedJob.startTime) {
                                              toast.error("Cannot delete: job start time is missing");
                                              return;
                                            }
                                            const planDate = dateRowToIso(dateRows[rowIdx]?.date || '');
                                            if (!planDate) return;
                                            const machineNo = `MAC-${String(mIdx + 1).padStart(2, '0')}`;
                                            setDeleteModal({ planDate, machineNo, startTime: completedJob.startTime, jobId: completedJob.jobId, section: completedJob.section, isCompleted: true });
                                          }}
                                          title="Delete historical job"
                                          className="w-5 h-5 shrink-0 flex items-center justify-center rounded text-[#DC2626] bg-[#FEF2F2] hover:bg-[#FEE2E2] border border-[#FECACA] transition-colors"
                                        >
                                          <Minus size={8} />
                                        </button>
                                      </>
                                    )}
                                  </div>
                                  {/* Job-wide cumulative total */}
                                  {/* {(completedJob.cumulativeQty ?? 0) > 0 && (
                                    <div className="mt-1 px-1.5 py-0.5 bg-[#EFF6FF] border border-[#BFDBFE] rounded text-center">
                                      <span className="text-[8px] text-[#1D4ED8] font-semibold">
                                        Good: {calcGoodBottles(completedJob.cumulativeQty ?? 0).toLocaleString()} bottles
                                      </span>
                                    </div>
                                  )} */}
                                </td>
                                {/* Sec */}
                                {showSection && (
                                  <td className={`px-0.5 text-center border-r border-[#E5E7EB] ${isLowSec ? 'bg-[#FEF2F2]' : cellBg}`}>
                                    <span className="text-sm text-[#7C3AED]">{completedJob.section ?? '—'}</span>
                                  </td>
                                )}
                                {/* Wt */}
                                {showWt && (
                                  <td className={`px-1.5 text-center border-r border-[#E5E7EB] md:px-2 ${cellBg}`}>
                                    <span className={txt}>{completedJob.wt || '—'}</span>
                                  </td>
                                )}
                                {/* Cut */}
                                {showCut && (
                                  <td className={`px-1.5 text-center border-r border-[#E5E7EB] md:px-2 ${cellBg}`}>
                                    <span className={txt}>{completedJob.speeds || '—'}</span>
                                  </td>
                                )}
                                {/* Qty */}
                                <td className={`px-1.5 text-center border-r border-[#E5E7EB] md:px-2 ${cellBg}`}>
                                  <span className="text-sm font-medium text-[#111827]">
                                    {(() => {
                                      const cQty = getCumulativeQty(rowIdx, completedJob, mIdx);
                                      return formatLakh(cQty);
                                    })()}
                                  </span>
                                </td>
                                {/* Draw */}
                                <td className={`px-1.5 text-center border-r border-[#E5E7EB] md:px-2 ${cellBg}`}>
                                  <span className={txt}>
                                    {completedDraw > 0
                                      ? completedDraw.toFixed(1)
                                      : '—'}
                                  </span>
                                </td>
                              </React.Fragment>
                            );
                          }

                          // ── Running job row ──────────────────────────────────────
                          const entry = running!;
                          const isBlank = !!entry.isBlank;
                          const hasProduct = !isBlank && !!entry.product && entry.product !== 'None';
                          // Dynamic sections from bottle_configuration for this bottle+machine.
                          // Resolve the bottle by its id; a bare name can not
                          // identify the row (two ids can share one name).
                          const bidForSec = hasProduct
                            ? (entry.bottleId || resolveBottleIdForMachine(mIdx + 1, entry.product))
                            : undefined;
                          const validForEntry = bidForSec
                            ? VALID_SECTIONS_FOR_BOTTLE(mIdx, bidForSec)
                            : validMachine;
                          const valid = [...validForEntry].sort((a, b) => a - b);
                          const defaultSec = valid[valid.length - 1];
                          const secVal = entry.section && valid.includes(entry.section) ? entry.section : defaultSec;
                          const isLowSec = secVal < defaultSec;

                          const nextEntry = machineLists[mIdx][rowIdx + 1];
                          const isContinuing = hasProduct &&
                            !!nextEntry && !nextEntry.isBlank &&
                            nextEntry.product === entry.product && nextEntry.product !== 'None';
                          const isLastDay = !isContinuing;
                          const canExtend = hasProduct;
                           const isRunContinuation = isContinuationEntry(mIdx, rowIdx, entry);
                           const runningDraw = getDrawForDateRow(rowIdx, entry, mIdx);
                           const endJobBreakdown = getEndJobBreakdown(rowIdx, mIdx);
                           const accentColor = isLowSec ? '#EF4444' : '#16A34A';
                           const cellBg = isHoliday ? 'bg-red-100' : isSunday ? 'bg-[#ffe4b7]/40' : 'bg-white';
                           const dateKey = dateRows[rowIdx]?.isoDate;
                           const machineKey = String(mIdx + 1);
                           const flagEntry = dateKey ? flags?.[dateKey]?.[machineKey] : undefined;
                           const flagText = flagEntry?.original_text;
                           const needsBottle = (!hasProduct && completed.length === 0) && !!flagText;

                          return (
                            <React.Fragment key={mIdx}>
                              {/* BN */}
                              <td
                                id={`cell-${rowIdx}-${mIdx}`}
                                className={`px-1.5 py-1 border-l-2 border-r border-[#E5E7EB] md:px-2 md:py-1.5 ${cellBg} ${needsBottle ? 'cell-import-flag' : ''}`}
                                style={{ borderLeftColor: needsBottle ? '#EF4444' : accentColor }}
                                title={needsBottle ? `Imported as "${flagText}" – bottle not found. Please select a bottle.` : undefined}
                              >
                                {hasProduct || completed.length > 0 ? (
                                  <>
                                    <div className="flex items-center justify-between gap-1 mb-0.5">
                                      <p
                                        onMouseEnter={e => hasProduct && !isRunContinuation ? showTooltip(e, entry, mIdx, rowIdx) : undefined}
                                        onMouseMove={hasProduct ? moveTooltip : undefined}
                                        onMouseLeave={hasProduct ? hideTooltip : undefined}
                                        className={`text-sm font-semibold truncate leading-tight flex-1 cursor-default md:text-[18px] ${hasProduct ? 'text-[#111827]' : 'text-[#9CA3AF] italic'}`}>
                                        {hasProduct ? (isRunContinuation ? '' : entry.product) : 'No bottle set'}
                                      </p>
                                      {/* Job ID badge under bottle name */}
                                      {/* {hasProduct && entry.jobId && (
                                        <span className="text-[8px] font-mono text-[#6B7280] leading-none">
                                          Job {entry.jobId}
                                        </span>
                                      )} */}
                                      {/* Quick-edit shortcut beside "No bottle set" */}
                                      {canEdit && !hasProduct && (
                                        <button onClick={() => openEdit(mIdx, rowIdx)} title="Add bottle to this job"
                                          className="w-4 h-4 shrink-0 flex items-center justify-center rounded text-[#2563EB] bg-[#EFF6FF] hover:bg-[#DBEAFE] border border-[#BFDBFE] transition-colors">
                                          <Pencil size={7} />
                                        </button>
                                      )}
                                      {canEdit && (
                                        <button
                                          onClick={() => {
                                            if (!entry.startTime) {
                                              toast.error("Cannot delete: job start time is missing");
                                              return;
                                            }

                                            const planDate = dateRowToIso(dateRows[rowIdx]?.date || '');
                                            if (!planDate) return;

                                            // Consistent with how machine_no is built in handleSaveToDb (line 289)
                                            const machineNo = `MAC-${String(mIdx + 1).padStart(2, '0')}`;

                                            setDeleteModal({ planDate, machineNo, startTime: entry.startTime, jobId: entry.jobId, section: entry.section });
                                          }}
                                          title="Remove this job"
                                          className="w-4 h-4 shrink-0 flex items-center justify-center rounded text-[#DC2626] bg-[#ffffff] hover:bg-[#ffffff] border border-[#fdd1d1] transition-colors">
                                          <Minus size={7} />
                                        </button>
                                      )}
                                    </div>
                                    {entry.startTime && (
                                      <div className="flex items-center gap-0.5 mb-1">
                                        <Clock size={7} className="text-[#6B7280] shrink-0" />
                                        <span className="text-[9px] text-[#6B7280]">{fmtTime(entry.startTime)}</span>
                                      </div>
                                    )}
                                    <div className="flex items-center gap-1 flex-wrap">
                                      {canEdit && hasProduct && (
                                        <button onClick={() => openEdit(mIdx, rowIdx)} title="Edit"
                                          className="w-5 h-5 flex items-center justify-center rounded text-[#2563EB] bg-[#ffffff] hover:bg-[#d2e9ff] border border-[#ffffff] transition-colors">
                                          <Pencil size={8} />
                                        </button>
                                      )}
                                      {canEdit && canExtend && (
                                        <button onClick={() => handleExtendJob(mIdx, rowIdx, 1)}
                                          title="Extend this job by one day to the next blank date"
                                          className="w-5 h-5 flex items-center justify-center rounded text-[#047a30] bg-[#fdfdfd] hover:bg-[#d9ffde] border border-[#ffffff] transition-colors">
                                          <Plus size={8} />
                                        </button>
                                      )}
                                      {/* {canEdit && hasProduct && isLastDay && (
                                        <button onClick={() => handleAddJob(mIdx, rowIdx)}
                                          title="Schedule a new job after this one finishes"
                                          className="flex items-center gap-0.5 h-5 px-1.5 text-[9px] font-semibold text-[#7C3AED] bg-[#F5F3FF] hover:bg-[#EDE9FE] border border-[#DDD6FE] rounded transition-colors whitespace-nowrap">
                                          <ClipboardPlus size={8} /> End Job
                                        </button>
                                      )} */}
                                    </div>
                                  </>
                                ) : needsBottle ? (
                                  <div className="flex items-center justify-between gap-1 py-0.5">
                                    <span className="text-xs text-red-700 italic truncate flex-1 font-medium" title={flagText}>
                                      {flagText}
                                    </span>
                                    {canEdit && (
                                      <div className="flex items-center gap-1 shrink-0">
                                        <button
                                          onClick={() => openEdit(mIdx, rowIdx)}
                                          title={`Select bottle for "${flagText}"`}
                                          className="w-5 h-5 shrink-0 flex items-center justify-center rounded text-red-700 bg-red-100 hover:bg-red-200 border border-red-300 transition-colors cursor-pointer"
                                        >
                                          <Pencil size={8} />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => handleDismissFlag(dateKey!, mIdx + 1)}
                                          title="Remove highlight"
                                          aria-label={`Remove highlight for ${dateKey} machine ${mIdx + 1}`}
                                          className="w-5 h-5 shrink-0 flex items-center justify-center rounded text-gray-400 bg-white hover:bg-gray-100 hover:text-red-700 border border-gray-300 transition-colors cursor-pointer"
                                        >
                                          <X size={9} />
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-1 py-0.5">
                                    {canEdit && (
                                      <>
                                        <button onClick={() => openEdit(mIdx, rowIdx)} title="Edit"
                                          className="w-5 h-5 flex items-center justify-center rounded text-[#2563EB] bg-[#ffffff] hover:bg-[#DBEAFE] border border-[#ffffff] transition-colors">
                                          <Pencil size={8} />
                                        </button>
                                        {isBlank && (
                                          <button onClick={() => deleteBlankEntry(mIdx, rowIdx)} title="Remove row"
                                            className="w-5 h-5 flex items-center justify-center rounded text-[#DC2626] bg-[#ffffff] hover:bg-[#ffffff] border border-[#ffffff] transition-colors">
                                            <Minus size={8} />
                                          </button>
                                        )}
                                      </>
                                    )}
                                  </div>
                                )}
                              </td>
                              {/* Sec */}
                              {showSection && (
                                <td className={`px-0.5 text-center border-r border-[#E5E7EB] ${isLowSec ? 'bg-[#FEF2F2]' : cellBg}`}>
                                  {hasProduct && (
                                    <div className="relative inline-flex items-center justify-center">
                                      <select value={secVal}
                                        onChange={e => updateSection(mIdx, rowIdx, Number(e.target.value))}
                                        disabled={!canEdit}
                                        className={`text-xs font-semibold appearance-none bg-transparent focus:outline-none ${canEdit ? 'cursor-pointer' : 'cursor-default'} pr-3 ${isLowSec ? 'text-[#991B1B]' : 'text-[#7C3AED]'}`}>
                                        {[...valid].sort((a, b) => b - a).map(n => <option key={n} value={n}>{n}</option>)}
                                      </select>
                                      <ChevronDown size={8} className={`absolute right-0 top-1/2 -translate-y-1/2 pointer-events-none ${isLowSec ? 'text-[#991B1B]' : 'text-[#7C3AED]'}`} />
                                    </div>
                                  )}
                                </td>
                              )}
                              {/* Wt */}
                              {showWt && (
                                <td className={`px-1.5 text-center border-r border-[#E5E7EB] md:px-2 ${cellBg}`}>
                                  <span className="text-sm text-[#6B7280]">{hasProduct ? (entry.wt || '—') : ''}</span>
                                </td>
                              )}
                              {/* Cut */}
                              {showCut && (
                                <td className={`px-1.5 text-center border-r border-[#E5E7EB] md:px-2 ${cellBg}`}>
                                  <span className="text-sm text-[#6B7280]">{hasProduct ? (entry.speeds || '—') : ''}</span>
                                </td>
                              )}
                              {/* Qty */}
                              <td className={`px-1.5 text-center border-r border-[#E5E7EB] md:px-2 ${cellBg}`}>
                                <span className="text-sm font-medium text-[#111827]">
                                  {hasProduct
                                    ? (() => {
                                      const rQty = getCumulativeQty(rowIdx, entry, mIdx);
                                      return formatLakh(rQty);
                                    })()
                                    : ''}
                                </span>
                              </td>
                              {/* Draw — during changeover use previous job's draw rate */}
                              <td className={`px-1.5 text-center border-r border-[#E5E7EB] md:px-2 ${cellBg}`}>
                                {(() => {
                                  if (hasProduct) {
                                    return <span className="text-sm text-[#6B7280]">{runningDraw > 0 ? runningDraw.toFixed(1) : '—'}</span>;
                                  }
                                   if (completed.length > 0) {
                                     const lastIndex = completed.length - 1;
                                     const changeoverDraw = endJobBreakdown?.changeoverDraws[lastIndex];
                                     const last = completed[lastIndex];
                                     const lastDraw = getDrawForDateRow(rowIdx, last, mIdx);
                                     const drawToShow = changeoverDraw !== undefined ? changeoverDraw : lastDraw;
                                     return <span className="text-sm text-[#9CA3AF] italic">{drawToShow > 0 ? drawToShow.toFixed(1) : '—'}</span>;
                                   }
                                  return <span className="text-sm text-[#6B7280]"></span>;
                                })()}
                              </td>
                            </React.Fragment>
                          );
                        })}

                        {/* Total — rendered only on the last slot (running job row) */}
                        {isLastSlot ? (
                          <td className="px-1.5 text-center text-sm font-semibold text-[#111827] md:px-3">
                            {(() => { const t = calcTotal(rowIdx); return t > 0 ? `${t.toFixed(1)} T` : '—'; })()}
                          </td>
                        ) : (
                          <td className={`${baseBg}`} />
                        )}
                      </tr>
                    );
                  });
                })}
              </tbody>
            </table>
        </div>
      </div>

      {/* ── Save Bar ── */}
      <div className={`w-full max-w-full min-w-0 flex flex-col sm:flex-row items-stretch sm:items-center sm:justify-between gap-2 sm:gap-4 bg-white border rounded-lg px-5 py-3 transition-colors ${isDirty ? 'border-[#BFDBFE] bg-[#EFF6FF]' : 'border-[#E5E7EB]'}`}>
        <div className="flex items-center gap-2.5">
          <div className={`w-2 h-2 rounded-full shrink-0 ${isDirty ? 'bg-[#F59E0B]' : 'bg-[#16A34A]'}`} />
          <span className="text-sm text-[#374151]">
            {isDirty
              ? 'You have unsaved changes. Click Save to store them in the database.'
              : 'All changes are saved.'}
          </span>
        </div>
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 sm:gap-3 w-full sm:w-auto">
          {autoSaveStatus !== 'idle' && (
            <span
              className="flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap self-start sm:self-auto"
              style={{ color: AUTO_SAVE_STATUS_VIEW[autoSaveStatus].color }}
              role="status"
              aria-live="polite"
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{
                  backgroundColor: AUTO_SAVE_STATUS_VIEW[autoSaveStatus].color,
                  animation: autoSaveStatus === 'saving' ? 'pulse 1.5s cubic-bezier(0.4, 0, 0.6, 1) infinite' : undefined,
                }}
              />
              {AUTO_SAVE_STATUS_VIEW[autoSaveStatus].label}
            </span>
          )}
          {canEdit && (
            <button
              onClick={handleSaveToDb}
              disabled={!isDirty || isSaving}
              className={`h-10 flex items-center justify-center sm:justify-start gap-2 px-5 text-sm font-semibold rounded-md transition-colors w-full sm:w-auto
              ${isDirty && !isSaving
                ? 'bg-[#2563EB] text-white hover:bg-[#1D4ED8]'
                : 'bg-[#E5E7EB] text-[#9CA3AF] cursor-not-allowed'
              }`}
            >
              <Save size={15} />
              {isSaving ? 'Saving…' : 'Save'}
            </button>
          )}
        </div>
      </div>

      {/* Edit Modal */}
      {editModal && editingEntry && (
        <EditMachineModal
          machineNo={editModal.mIdx + 1}
          currentEntry={editingEntry}
          onSave={handleSave}
          onClose={() => setEditModal(null)}
          newJobStartTime={editModal.newJobStartTime}
          isContinuation={editModal.isContinuation}
        />
      )}

      {/* Delete Modal */}
      <ConfirmationModal
        isOpen={!!deleteModal}
        title={deleteModal?.isCompleted ? "Delete Historical Job" : "Delete Job"}
        message={
          deleteModal?.isCompleted
            ? "WARNING: This is a COMPLETED production record. Deleting it will permanently remove historical output data. Are you absolutely sure you want to proceed?"
            : "Are you sure you want to delete this job? This cannot be undone."
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        isDanger={true}
        requireWord={deleteModal?.isCompleted ? "DELETE" : undefined}
        onConfirm={() => {
          if (!deleteModal) return;
          const { planDate, machineNo, startTime, jobId, section, isCompleted } = deleteModal;

          // Derive mIdx from machineNo (same convention used elsewhere)
          const mIdx = parseInt(machineNo.replace('MAC-', ''), 10) - 1;
          const rowIdx = dateRows.findIndex(r => r.isoDate === planDate);
          if (mIdx < 0 || mIdx > 3 || rowIdx === -1) {
            toast.error('Could not locate the job in the grid.');
            setDeleteModal(null);
            return;
          }

          // ── Cascading delete ──────────────────────────────────────────────────
          // All rows sharing the same job_id on this machine (the selected day
          // and every later day) form ONE logical job. Deleting an extended
          // mid-job row removes that row AND every upcoming continuation row of
          // the same job_id so the job never leaves orphaned future days behind.
          // Earlier days of the job (before the selected day) are never touched.
          if (!jobId) {
            // Legacy row without a shared Job ID — delete only this exact slot.
            if (startTime) {
              markJobDeleted(planDate, machineNo, startTime, undefined, section);
            }
            if (isCompleted) {
              const key = `${mIdx}-${rowIdx}`;
              setCompletedJobMap(prev => {
                const list = prev[key] ?? [];
                const nextList = list.filter(e => e.startTime !== startTime);
                if (nextList.length === list.length) return prev;
                if (nextList.length === 0) {
                  const { [key]: _removed, ...rest } = prev;
                  return rest;
                }
                return { ...prev, [key]: nextList };
              });
            } else {
              // Remove the running job by blanking the row.
              // Upcoming jobs remain on their original dates – never shift.
              updateMachineLists(prev => {
                const next = [...prev] as MachineLists;
                const list = [...next[mIdx]];
                list[rowIdx] = makeNoneEntry(mIdx);
                next[mIdx] = list;
                return next;
              });
            }
          } else {
            // Track every DB row of the same job_id being removed so Save
            // persists the cascade via the DELETE endpoint (one call per day,
            // scoped by plan_date + start_time + job_id + section) instead of
            // re-creating the rows through a full-dataset diff.
            for (let r = rowIdx; r < dateRows.length; r++) {
              const dayIso = dateRows[r]?.isoDate;
              if (!dayIso) continue;

              const running = machineLists[mIdx]?.[r];
              if (running && !running.isBlank && running.product !== 'None' && running.jobId === jobId) {
                if (running.startTime) markJobDeleted(dayIso, machineNo, running.startTime, jobId, running.section);
              }

              const completed = completedJobMap[`${mIdx}-${r}`] ?? [];
              for (const c of completed) {
                if (c.jobId === jobId && c.startTime) {
                  markJobDeleted(dayIso, machineNo, c.startTime, jobId, c.section);
                }
              }
            }

            // Remove the completed entries of this job on this day and every later day.
            setCompletedJobMap(prev => {
              const next = { ...prev };
              for (let r = rowIdx; r < dateRows.length; r++) {
                const key = `${mIdx}-${r}`;
                const list = next[key] ?? [];
                if (list.length === 0) continue;
                const nextList = list.filter(e => e.jobId !== jobId);
                if (nextList.length !== list.length) {
                  if (nextList.length === 0) delete next[key];
                  else next[key] = nextList;
                }
              }
              return next;
            });

            // Blank the running rows of this job on this day and every later day.
            updateMachineLists(prev => {
              const next = [...prev] as MachineLists;
              const list = [...next[mIdx]];
              for (let r = rowIdx; r < dateRows.length; r++) {
                const entry = list[r];
                if (entry && !entry.isBlank && entry.jobId === jobId) {
                  list[r] = makeNoneEntry(mIdx);
                }
              }
              next[mIdx] = list;
              return next;
            });
          }

          setIsDirty(true);
          toast.success('Job removed.');
          setDeleteModal(null);
          const curFrom = appliedFromDate || defaultPlanningRange.startIso;
          const curTo = appliedToDate || defaultPlanningRange.endIso;
          if (curFrom && curTo) {
            void reloadFlags(curFrom, curTo);
          }
        }}
        onCancel={() => setDeleteModal(null)}
      />

      {/* End Job Modal */}
      {endJobModal && (() => {
        const { mIdx, rowIdx } = endJobModal;
        const entry = machineLists[mIdx][rowIdx];
        const completed = completedJobMap[`${mIdx}-${rowIdx}`] ?? [];
        return (
          <EndJobModal
            jobNumber={completed.length + 1}
            startTime={entry?.startTime}
            onConfirm={handleEndJobConfirm}
            onClose={() => setEndJobModal(null)}
          />
        );
      })()}

      {/* Dark hover tooltip/popover DISABLED: original render block is commented out below. To restore, remove the `// ` prefixes and the three wrapper lines. */}
      {(
      // {/* Fixed-position tooltip — renders above ALL table overflow */}
      // {/* Fixed-position tooltip */}
      // {tooltip && (() => {
        // const entry = tooltip.entry;
//
        // // Production calculation
        // const metrics = calcProductionMetrics(
          // entry.cut,
          // entry.wt,
          // tooltip.mIdx + 1
        // );
//
        // const goodLiters = metrics.goodLiters;
        // const goodBottles = metrics.goodBottles;
//
//
        // // REQUIRED BOTTLES
//
        // const requiredBottles = Number(
          // entry.requiredBottles ??
          // 0
        // );
//
//
        // // Packing allocation data preparation
        // const packingAllocationsData = typeof entry?.packingAllocations === 'string'
          // ? JSON.parse(entry.packingAllocations)
          // : entry?.packingAllocations;
//
        // const packing = packingAllocationsData && typeof packingAllocationsData === 'object'
          // ? Object.entries(packingAllocationsData)
          // : [];
//
        // const packingNames: Record<string, string> = {
          // ST: 'Shrink Tray',
          // SN: 'Shrink Naked',
          // SB: 'Shrink Box',
          // BT: 'Bottom Tray'
        // };
        // return (
          // <div
            // className="pointer-events-none fixed z-9999"
            // style={{
              // left: tooltip.x + 14,
              // top: tooltip.y - 8,
              // transform: 'translateY(-100%)'
            // }}
          // >
            // <div className="relative bg-[#1E293B] text-white rounded-xl shadow-2xl p-3.5 w-70 text-xs">
//
              // {/* BOTTLE */}
              // <div className="pb-2.5 border-b border-[#334155]">
                // <p className="text-[#94A3B8] text-[9px] font-medium uppercase tracking-widest">
                  // Bottle
                // </p>
//
                // <p className="font-bold text-white text-sm mt-1">
                  // {entry.product || '—'}
                // </p>
              // </div>
//
//
              // {/* DAILY GOOD BOTTLES
              // <div className="py-2.5 border-b border-[#334155]">
                // <p className="text-[#94A3B8] text-[9px] font-medium uppercase tracking-widest">
                  // Daily Good Bottles (90%)
                // </p>
//
                // <p className="font-bold text-[#38BDF8] text-sm mt-1">
                  // {goodLiters.toFixed(2)} L ({goodBottles.toLocaleString()} bottles)
                // </p>
              // </div> */}
//
//
              // {/* TOTAL REQUIRED BOTTLES */}
              // <div className="py-2.5 border-b border-[#334155]">
                // <p className="text-[#94A3B8] text-[9px] font-medium uppercase tracking-widest">
                  // Total Required Bottles <br />
                   // (Total quantity/24hr)
                // </p>
//
                // <p className="font-bold text-[#FCD34D] text-sm mt-1">
                  // {requiredBottles > 0
                    // ? requiredBottles.toLocaleString()
                    // : '—'}
                // </p>
              // </div>
//
//
              // {/* PACKING ALLOCATION */}
              // <div className="py-2.5 border-b border-[#334155]">
                // <p className="text-[#94A3B8] text-[9px] font-medium uppercase tracking-widest mb-2">
                  // Packing Allocation
                // </p>
//
                // {packing.length > 0 ? (
                  // <div className="space-y-1.5">
                    // {packing.map(([key, value]) => (
                      // <div
                        // key={key}
                        // className="flex items-center justify-between gap-2"
                      // >
                        // <div className="flex items-center gap-1.5 min-w-0">
                          // <span className="bg-[#475569] text-white px-1.5 py-0.5 rounded text-[9px] font-bold">
                            // {key}
                          // </span>
//
                          // <span className="text-white truncate">
                            // {packingNames[key] || key}
                          // </span>
                        // </div>
//
                        // <span className="text-[#38BDF8] font-semibold shrink-0">
                          // {Number(value).toLocaleString()}
                        // </span>
                      // </div>
                    // ))}
                  // </div>
                // ) : (
                  // <span className="text-[#64748B]">
                    // —
                  // </span>
                // )}
              // </div>
//
//
              // {/* PALLET PACKING QTY */}
              // <div className="pt-2.5">
                // <p className="text-[#94A3B8] text-[9px] font-medium uppercase tracking-widest">
                  // Pallet Packing Qty
                // </p>
//
                // <p className="text-white font-semibold text-sm mt-1">
                  // {entry.palletPackingQty
                    // ? entry.palletPackingQty.toLocaleString()
                    // : '—'}
                // </p>
              // </div>
//
//
              // {/* Tooltip arrow */}
              // <div
                // className="
            // absolute
            // top-full
            // left-4
            // border-l-[5px]
            // border-r-[5px]
            // border-t-[5px]
            // border-l-transparent
            // border-r-transparent
            // border-t-[#1E293B]
          // "
              // />
//
            // </div>
          // </div>
        // );
      // })()}
      null
      )}

      {/* Import Excel Modal */}
      {isImportModalOpen && selectedImportFile && (
        <ImportPlanModal
          file={selectedImportFile}
          isOpen={isImportModalOpen}
          currentFrom={appliedFromDate || defaultPlanningRange.startIso}
          currentTo={appliedToDate || defaultPlanningRange.endIso}
          onClose={() => {
            setIsImportModalOpen(false);
            setSelectedImportFile(null);
          }}
          onSuccess={handleImportSuccess}
        />
      )}
    </div>
  );
};

