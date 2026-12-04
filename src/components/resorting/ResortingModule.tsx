import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, CornerDownRight, Download, Package, Plus, Printer, RefreshCw, Save, Search, X } from 'lucide-react';
import { toast, Toaster } from 'sonner';
import {
  repackingRepository,
  RepackingNumberingEntry,
  RepackingSqcQcHoldEntry,
  BottleNameItem,
  ResortingLogRecord,
  ResortingLogSaveItem,
} from '../../services/repackingRepository';
import { qualityRepository } from '../../services/qualityRepository';
import { useERP } from '../../context/ERPContext';
import { useAuth, MODULES } from '../../context/AuthContext';
import {
  groupDefectsByType,
  styleForDefectCategory,
  type DefectGroup,
} from '../../utils/defectCategories';

/**
 * Resorting Module — classic, print-friendly SQC / QC HOLD / NUMBERING sheets.
 *
 * The view opens directly on the LIVE report built from the same saved entries
 * the Quality Module uses, via repackingRepository. Three header tabs switch
 * between the SQC / QC HOLD / NUMBERING sheets, each rendered full-width with
 * every pending entry across all dates. All progress is tracked in packs.
 */

const MACHINE_NUMBERS = [1, 2, 3, 4] as const;
type MachineNo = (typeof MACHINE_NUMBERS)[number];
type ResortingKind = 'sqc' | 'qc' | 'numbering';
type CategoryKind =
  | ResortingKind
  | 'pdi'
  | 'packingConversion'
  | 'repacking'
  | 'rfc';
const isResortingKind = (kind: CategoryKind): kind is ResortingKind =>
  kind === 'sqc' || kind === 'qc' || kind === 'numbering';
/** Local input sheets that keep a working copy until the user clicks Save. */
type InputSheetKind = 'pdi' | 'packingConversion' | 'repacking' | 'rfc';
type RepackingEntry = RepackingSqcQcHoldEntry | RepackingNumberingEntry;

const ROMAN_SHIFT: Record<number, string> = { 1: 'I', 2: 'II', 3: 'III' };

/** Status filter starts on Pending; the UI toggle can switch to Completed. */
type StatusFilter = 'pending' | 'completed' | 'all';
/** Independent screen pagination for the three left-hand resorting logs. */
const PAGE_SIZE = 20;
/** Completed tables page by parent record so child sessions stay grouped. */
const COMPLETED_PAGE_SIZE = 50;
type PageKey = 'sqcLog' | 'qcLog' | 'numberingLog' | 'sqc' | 'qc' | 'numbering';
type PageState = Record<PageKey, number>;
const INITIAL_PAGE_STATE: PageState = {
  sqcLog: 1, qcLog: 1, numberingLog: 1, sqc: 1, qc: 1, numbering: 1,
};
const matchesStatus = (balance: number, status: StatusFilter): boolean =>
  status === 'all' || (status === 'pending' ? balance > 0 : balance === 0);
const pageSlice = <T,>(rows: T[], page: number): T[] =>
  rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
const pageTotal = (rowCount: number): number => Math.max(1, Math.ceil(rowCount / PAGE_SIZE));

interface DetailColumn {
  label: string;
  width: string;
}

/**
 * Presentation-only column model for the detail grids. The <colgroup> is the
 * only width source. Remarks is deliberately compact; Resorting Date sits
 * immediately after Cav. and carries the existing per-row date state.
 */
const DETAIL_TABLE_COLUMNS: DetailColumn[] = [
  { label: 'MC No', width: '4%' },
  { label: 'Bottle Name', width: '12%' },
  { label: 'Date', width: '6%' },
  { label: 'Shift', width: '3.5%' },
  { label: 'Lot', width: '3%' },
  { label: 'Pack Size', width: '4.5%' },
  { label: 'Pack Type', width: '4.5%' },
  { label: 'Cartons', width: '4%' },
  { label: 'Bottles', width: '4.5%' },
  { label: 'Defects', width: '15.75%' },
  { label: 'Cavity', width: '6%' },
  { label: 'Resorting Date', width: '9%' },
  { label: 'OK Qty', width: '5%' },
  { label: 'Rejected', width: '5%' },
  { label: 'Balance', width: '5%' },
  { label: 'Remarks', width: '8.25%' },
];

/** NUMBERING has no Lot; its freed width goes back to Bottle Name and Defects. */
const NUMBERING_TABLE_COLUMNS: DetailColumn[] = DETAIL_TABLE_COLUMNS
  .filter((column) => column.label !== 'Lot')
  .map((column) => {
    if (column.label === 'Bottle Name') return { ...column, width: '14%' };
    if (column.label === 'Defects') return { ...column, width: '16.75%' };
    return column;
  });

/** Excel column widths keyed by the same visible labels. */
const EXPORT_COLUMN_WIDTHS: Record<string, number> = {
  'MC No': 11,
  Date: 12,
  'Bottle Name': 18,
  Shift: 8,
  Lot: 8,
  'Pack Size': 9,
  'Pack Type': 10,
  Cartons: 9,
  Bottles: 10,
  Defects: 30,
  Cavity: 11,
  'Resorting Date': 16,
  'OK Qty': 11,
  Rejected: 11,
  Balance: 11,
  Remarks: 16,
};

/**
 * Input-sheet widths mirror the compact, fixed layout of the resorting sheets.
 * All widths are explicit pixels; the final Remarks column absorbs any spare
 * sheet width instead of stretching the narrow numeric columns.
 */
const PDI_TABLE_COLUMNS: DetailColumn[] = [
  { label: '', width: '40px' },
  { label: 'Date', width: '125px' },
  { label: 'Batch ID', width: '120px' },
  { label: 'Bottle Name', width: '180px' },
  { label: 'Pack Size', width: '80px' },
  { label: 'Pack Type', width: '80px' },
  { label: 'Cartons', width: '80px' },
  { label: 'Bottles', width: '85px' },
  { label: 'Resorting Date', width: '135px' },
  { label: 'OK Qty', width: '90px' },
  { label: 'Rejected', width: '90px' },
  { label: 'Balance', width: '85px' },
  { label: 'Remarks', width: '160px' },
];

const PACKING_CONVERSION_TABLE_COLUMNS: DetailColumn[] = [
  { label: '', width: '40px' },
  { label: 'Date', width: '125px' },
  { label: 'Batch ID', width: '120px' },
  { label: 'Bottle Name', width: '170px' },
  { label: 'Pack Size', width: '75px' },
  { label: 'Pack Type', width: '75px' },
  { label: 'Cartons', width: '75px' },
  { label: 'Bottles', width: '80px' },
  { label: 'Repack Size', width: '85px' },
  { label: 'Repack Type', width: '85px' },
  { label: 'Cartons', width: '75px' },
  { label: 'OK Qty', width: '85px' },
  { label: 'Rejected', width: '85px' },
  { label: 'Remark', width: '150px' },
];

const RFC_TABLE_COLUMNS: DetailColumn[] = [
  { label: '', width: '40px' },
  { label: 'Date', width: '125px' },
  { label: 'Batch ID', width: '120px' },
  { label: 'Bottle Name', width: '180px' },
  { label: 'Pack Size', width: '80px' },
  { label: 'Pack Type', width: '80px' },
  { label: 'Cartons', width: '80px' },
  { label: 'Bottles', width: '85px' },
  { label: 'Resorting Date', width: '135px' },
  { label: 'OK Qty', width: '90px' },
  { label: 'Rejected', width: '90px' },
  { label: 'Balance', width: '85px' },
  { label: 'Remarks', width: '160px' },
];

/** New Repacking tab uses the same editable column layout as PDI and RFC. */
const REPACKING_TABLE_COLUMNS: DetailColumn[] = [
  { label: '', width: '40px' },
  { label: 'Date', width: '125px' },
  { label: 'Batch ID', width: '120px' },
  { label: 'Bottle Name', width: '180px' },
  { label: 'Pack Size', width: '80px' },
  { label: 'Pack Type', width: '80px' },
  { label: 'Cartons', width: '80px' },
  { label: 'Bottles', width: '85px' },
  { label: 'Resorting Date', width: '135px' },
  { label: 'OK Qty', width: '90px' },
  { label: 'Rejected', width: '90px' },
  { label: 'Balance', width: '85px' },
  { label: 'Remarks', width: '160px' },
];

/** Narrowest width at which every declared column keeps its requested size. */
const inputSheetMinWidth = (columns: DetailColumn[]): number =>
  columns.reduce((total, column) => total + (parseInt(column.width, 10) || 0), 0);

/** YYYY-MM-DD → DD.MM.YYYY (the format printed in the SQC / QC HOLD header). */
const toDisplayDate = (iso: string): string => {
  const [y, m, d] = iso.split('-');
  return `${d || '00'}.${m || '00'}.${y || '0000'}`;
};
const isValidIso = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

// ─── Small value helpers ────────────────────────────────────────────────────
const asNum = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const asText = (v: unknown): string => (v == null ? '' : String(v).trim());
/** Pack type is optional on older saved rows, so keep the fallback clean. */
const packTypeOf = (entry: RepackingEntry): string =>
  asText(entry.pack_type) ||
  asText((entry as RepackingEntry & { packing_type?: unknown }).packing_type);
/** Entry date for the new Date column; blank when a legacy row has no date. */
const formatEntryDate = (iso: string): string =>
  isValidIso(iso) ? toDisplayDate(iso) : asText(iso);
/** Current local date in the same DD.MM.YYYY format as the report header. */
const todayDisplayDate = (): string => {
  const now = new Date();
  return `${String(now.getDate()).padStart(2, '0')}.${String(now.getMonth() + 1).padStart(2, '0')}.${now.getFullYear()}`;
};
/** Local calendar day as YYYY-MM-DD for the date inputs and range matching. */
const localIsoDate = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const todayIsoDate = (): string => localIsoDate(new Date());
const isoDateDaysAgo = (days: number): string => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return localIsoDate(date);
};
/** Parsed calendar day, kept as parts so local time can be applied later. */
interface LocalDayParts {
  year: number;
  month: number;
  day: number;
}

/**
 * Accepts every date format this module deals with:
 *   YYYY-MM-DD (date inputs / DB values), DD.MM.YYYY (printed Resorting Date)
 *   and DD-MM-YYYY (From / To picker values). Returns null when unusable.
 */
const parseLocalDayParts = (value: string): LocalDayParts | null => {
  const raw = asText(value);
  if (!raw) return null;
  let year = 0;
  let month = 0;
  let day = 0;
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(raw);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else {
    const dayFirst = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(raw);
    if (!dayFirst) return null;
    day = Number(dayFirst[1]);
    month = Number(dayFirst[2]);
    year = Number(dayFirst[3]);
  }
  // Reject impossible calendar days such as 31.02 instead of silently rolling.
  const probe = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (
    probe.getFullYear() !== year ||
    probe.getMonth() !== month - 1 ||
    probe.getDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
};

/** Local 00:00:00.000 for the day (the From boundary). */
const localDayStart = (parts: LocalDayParts): number =>
  new Date(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0).getTime();

/** Local 23:59:59.999 for the day, so every entry on the To date matches. */
const localDayEnd = (parts: LocalDayParts): number =>
  new Date(parts.year, parts.month - 1, parts.day, 23, 59, 59, 999).getTime();

/**
 * Inclusive day-range comparison. The entry date is normalized to local
 * midnight regardless of its display format; From is the start of its day and
 * To is the very end of its day, so a row on the To date always matches.
 * Blank bounds leave that side unfiltered.
 */
const matchesDateRange = (value: string, from: string, to: string): boolean => {
  if (!from && !to) return true;
  const entry = parseLocalDayParts(value);
  if (!entry) return false;
  const entryTs = localDayStart(entry);
  const fromParts = parseLocalDayParts(from);
  if (from && fromParts && entryTs < localDayStart(fromParts)) return false;
  const toParts = parseLocalDayParts(to);
  if (to && toParts && entryTs > localDayEnd(toParts)) return false;
  return true;
};
const dedupe = (values: string[]): string => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const v = asText(raw);
    if (!v) continue;
    const k = v.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out.join(', ');
};
/** DEFECTS are saved as defect_ids and returned by the backend as names. */
const defectNamesOf = (entry: RepackingEntry): string[] => {
  if (Array.isArray(entry.defect_names) && entry.defect_names.length > 0) {
    return entry.defect_names.map((n) => asText(n)).filter(Boolean);
  }
  return asText(entry.defect_name)
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
};
// ─── Strict SQC / QC classification ─────────────────────────────────────────
/** Numeric lot value; `NaN` for blank/non-numeric lots. */
const lotNumber = (entry: RepackingSqcQcHoldEntry): number => {
  const raw = asText(entry.lot_no);
  return /^\d+$/.test(raw) ? Number(raw) : NaN;
};
/** QC HOLD is only an explicitly entered Lot No. 0 with tracking details. */
const isQcHoldEntry = (entry: RepackingSqcQcHoldEntry): boolean => {
  if (asText(entry.lot_no) !== '0') return false;
  const filled = (v: unknown) => v !== null && v !== undefined && asText(v) !== '';
  return (
    filled(entry.pcs_per_pack) ||
    filled(entry.cartons) ||
    filled(entry.defective_bottles) ||
    defectNamesOf(entry).length > 0 ||
    !!asText(entry.mould) ||
    !!asText(entry.section_no) ||
    !!asText(entry.checker_name) ||
    !!asText(entry.qa_shift_ex_name) ||
    !!asText(entry.remarks)
  );
};
/** SQC is only an explicitly positive Lot No.; zero and blank lots never land here. */
const isSqcEntry = (entry: RepackingSqcQcHoldEntry): boolean => {
  const lot = lotNumber(entry);
  return Number.isFinite(lot) && lot > 0;
};
/** Qty is always derived per entry, never copied from raw cartons/packs. */
const entryQty = (entry: RepackingEntry): number =>
  asNum(entry.cartons) * asNum(entry.pcs_per_pack) +
  asNum((entry as RepackingSqcQcHoldEntry).defective_bottles);

// ─── Aggregated report row ──────────────────────────────────────────────────
interface MergedGroupRow {
  key: string;
  /** DB source key: exact merged-row key plus the matrix kind prefix. */
  sourceKey: string;
  /** The report date the source entry was saved on (the batch's origin date). */
  productionDate: string;
  machineNo: MachineNo;
  /** First source Job ID for reference only; never part of the grouping key. */
  jobId: string;
  jobName: string;
  shift: number;
  lotNo: string;
  pcsPerPack: number;
  packType: string;
  packs: number;
  looseBottles: number;
  qty: number;
  reason: string;
  cav: string;
  sec: string;
  remarks: string;
  /** True for a job/bottle with no cartons or bottles entered (all-zero row). */
  isZero: boolean;
}

/** A saved QC HOLD line, kept separate from the SQC "kept aside" sheet. */
interface QcHoldGroupRow {
  key: string;
  /** DB source key: exact merged-row key plus the QC kind prefix. */
  sourceKey: string;
  /** The report date the source entry was saved on (the batch's origin date). */
  productionDate: string;
  machineNo: MachineNo;
  /** First source Job ID for reference only; never part of the grouping key. */
  jobId: string;
  jobName: string;
  shift: number;
  /** String so a genuine lot `0` is preserved. */
  lotNo: string;
  pcsPerPack: number;
  packType: string;
  packs: number;
  /** Per-entry (Cartons × Pack Size) + Loose Bottles, summed for the lot. */
  qty: number;
  /** User-entered defective bottle count from the QC Hold form. */
  looseBottles: number;
  mould: string;
  defects: string;
  checker: string;
  remarks: string;
}

// ─── Resorting working state — hydrated from and saved to PostgreSQL ──────────
interface ResortingEntry {
  id: string;
  /** Editable sorting date for this step of the batch. */
  date: string;
  okQty: number;
  rejected: number;
}

interface ResortingBatch {
  id: string;
  /** Which tracking matrix this batch belongs to. */
  kind: ResortingKind;
  /** Exact merged-row identity; one batch per visible detail line. */
  sourceKey: string;
  /** First source job ID (display only; never part of the grouping key). */
  jobId: string;
  /** Exact production date from the live database records. */
  originDate: string;
  machineNo: MachineNo;
  bottleName: string;
  lotNo: string;
  shift: number;
  /** Combined Pack count of every entry merged into this detail row. */
  initialHold: number;
  /** One entry per batch; its progress is edited on the detail row. */
  entries: ResortingEntry[];
}

/** One (Date + Bottle Name) line in the left-side pending queue (packs). */
interface ResortingLogRow {
  id: string;
  kind: ResortingKind;
  /** Exact ISO production date shared by every entry behind this row. */
  date: string;
  bottleName: string;
  /** Combined pending packs across all lots/entries of this bottle on this date. */
  balance: number;
}

/** Active category tab; date/bottle stay blank now that the full report is shown. */
interface ResortingSelection {
  kind: CategoryKind;
  date: string;
  bottleName: string;
}

let logSeq = 0;
const logId = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${(logSeq += 1).toString(36)}`;
/** Normalized key fragments shared by aggregation and progress tracking. */
const normalizedPackType = (entry: RepackingEntry): string =>
  packTypeOf(entry).toLowerCase();
const normalizedReasonKey = (entry: RepackingEntry): string =>
  defectNamesOf(entry).map((d) => asText(d).toLowerCase()).sort().join('|');
const normalizedCavKey = (entry: RepackingEntry): string =>
  asText(entry.mould).toLowerCase();

/** Exact merged-row key requested for the right-hand detail table. */
const mergedRowKey = (
  productionDate: string,
  machineNo: MachineNo,
  bottleName: string,
  shift: number,
  lotNo: string,
  packType: string,
  reasonKey: string,
  cavKey: string
): string =>
  `${productionDate}|${machineNo}|${bottleName.toLowerCase()}|${shift}|` +
  `${lotNo.toLowerCase()}|${packType.toLowerCase()}|${reasonKey}|${cavKey}`;

/**
 * DB identity: the exact merged-row key plus a kind prefix so an
 * SQC row and a QC HOLD row with identical visible values never collide.
 * job_id and pcs_per_pack deliberately do NOT split the row.
 */
const sqcBatchSourceKey = (
  originDate: string,
  machineNo: MachineNo,
  bottleName: string,
  shift: number,
  lotNo: string,
  packType: string,
  reasonKey: string,
  cavKey: string
): string =>
  `sqc|${mergedRowKey(originDate, machineNo, bottleName, shift, lotNo, packType, reasonKey, cavKey)}`;

/** Equivalent identity for QC HOLD rows (defects + mould fill Reason + Cav.). */
const qcBatchSourceKey = (
  originDate: string,
  machineNo: MachineNo,
  bottleName: string,
  shift: number,
  lotNo: string,
  packType: string,
  defectsKey: string,
  mouldKey: string
): string =>
  `qc|${mergedRowKey(originDate, machineNo, bottleName, shift, lotNo, packType, defectsKey, mouldKey)}`;

/** Equivalent identity for Numbering rows from the Quality Module's tab. */
const numberingBatchSourceKey = (
  originDate: string,
  machineNo: MachineNo,
  bottleName: string,
  shift: number,
  lotNo: string,
  packType: string,
  reasonKey: string,
  cavKey: string
): string =>
  `numbering|${mergedRowKey(originDate, machineNo, bottleName, shift, lotNo, packType, reasonKey, cavKey)}`;

/** Sheet kind carried by the `sqc|...` / `qc|...` / `numbering|...` prefix. */
const kindFromUiId = (uiId: string): ResortingKind | null => {
  const prefix = uiId.split('|')[0];
  return prefix === 'sqc' || prefix === 'qc' || prefix === 'numbering' ? prefix : null;
};

/** Read the stable leading fields of any cached key, including legacy keys. */
const legacyBatchFields = (sourceKey: string) => {
  const parts = sourceKey.split('|');
  const machine = Number(parts[2]);
  return {
    machineNo: (MACHINE_NUMBERS.includes(machine as MachineNo) ? machine : 1) as MachineNo,
    bottleName: parts[3] || '',
    shift: Number(parts[4]) || 1,
    lotNo: parts[5] || '',
  };
};

/**
 * The left logs are strictly (kind + production date + bottle name) summaries.
 * Several lots / shifts / job IDs for one bottle on one date become ONE row
 * whose Pending Qty is the sum of every entry's remaining packs.
 */
const groupLogRows = (batches: ResortingBatch[]): ResortingLogRow[] => {
  const grouped = new Map<string, ResortingLogRow>();
  for (const batch of batches) {
    const entry = batch.entries[0];
    if (!entry) continue;
    const okQty = Math.max(0, asNum(entry.okQty));
    const rejected = Math.max(0, asNum(entry.rejected));
    const balance = Math.max(0, asNum(batch.initialHold) - okQty - rejected);
    const date = batch.originDate || entry.date || '';
    const bottleName = batch.bottleName || '';
    const key = `${batch.kind}|${date}|${bottleName.toLowerCase()}`;
    const row = grouped.get(key) ?? {
      id: key,
      kind: batch.kind,
      date,
      bottleName,
      balance: 0,
    };
    row.balance += balance;
    grouped.set(key, row);
  }
  return [...grouped.values()].sort((a, b) =>
    a.date.localeCompare(b.date) || a.bottleName.localeCompare(b.bottleName)
  );
};

/** Sorting progress lives on one entry per batch, edited from the detail row. */
const setBatchProgress = (
  batch: ResortingBatch,
  hold: number,
  okQty: number,
  rejected: number
): ResortingBatch => {
  const entry = batch.entries[0];
  const cappedOk = Math.min(Math.max(0, okQty), Math.max(0, hold));
  const cappedRejected = Math.min(Math.max(0, rejected), Math.max(0, hold - cappedOk));
  return {
    ...batch,
    initialHold: hold,
    entries: [{
      id: entry?.id ?? logId('entry'),
      date: batch.originDate || entry?.date || '',
      okQty: cappedOk,
      rejected: cappedRejected,
    }],
  };
};

const PRM_STYLES = `
.prm-root {
  padding: 20px 24px 32px;
  max-width: 1920px;
  margin: 0 auto;
  color: #0f172a;
  font-family: "Segoe UI", Arial, Helvetica, sans-serif;
  box-sizing: border-box;
}
.prm-root *, .prm-root *::before, .prm-root *::after { box-sizing: border-box; }

/* ── Toolbar ─────────────────────────────────────────────────────────────── */
.prm-toolbar {
  position: sticky;
  top: 0;
  z-index: 40;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px 20px;
  width: 100%;
  box-sizing: border-box;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  padding: 12px 16px;
  margin-bottom: 20px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
}
.prm-category-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.prm-category-tab {
  display: inline-flex; align-items: center; justify-content: center;
  height: 32px; padding: 0 12px; border-radius: 7px;
  font-family: inherit; font-size: 12px; cursor: pointer; white-space: nowrap;
  transition: background-color 0.15s ease, box-shadow 0.15s ease;
}
.prm-actions { margin-left: auto; display: flex; gap: 8px; }
.prm-action-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  height: 34px; padding: 0 14px; border-radius: 7px; font-size: 12px; font-weight: 700;
  font-family: inherit; white-space: nowrap; cursor: pointer;
  transition: background-color 0.15s ease, box-shadow 0.15s ease;
}
.prm-action-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.prm-action-btn svg { width: 14px; height: 14px; }
.prm-action-btn--primary { background: #2563eb; color: #ffffff; border: 1px solid #2563eb; box-shadow: 0 1px 2px rgba(37, 99, 235, 0.25); }
.prm-action-btn--primary:hover:not(:disabled) { background: #1d4ed8; }
.prm-action-btn--save { background: #2563eb; color: #ffffff; border: 1px solid #2563eb; box-shadow: 0 1px 2px rgba(37, 99, 235, 0.25); }
.prm-action-btn--save:hover:not(:disabled) { background: #1d4ed8; }
.prm-action-btn--outline { background: #ffffff; color: #1d4ed8; border: 1px solid #93c5fd; }
.prm-action-btn--outline:hover:not(:disabled) { background: #eff6ff; }

/* ── Sheet / captions ────────────────────────────────────────────────────── */
.prm-sheet {
  background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px;
  padding: 22px 24px 26px; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
}
.prm-sheet-caption {
  display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline;
  gap: 8px 20px; margin-bottom: 9px; font-size: 12px; color: #1e293b;
}
.prm-status {
  font-size: 11px; font-weight: 600; color: #64748b;
  margin: 0 0 8px; padding: 5px 9px; border-radius: 6px; background: #f8fafc;
  border: 1px solid #e2e8f0;
}
.prm-status--error { color: #b91c1c; background: #fef2f2; border-color: #fecaca; }
/* Subtle amber warning shown beside the search field while edits are pending. */
.prm-unsaved-badge {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 9px; border-radius: 999px;
  border: 1px solid #fcd34d; background: #fffbeb;
  color: #92400e; font-size: 11px; font-weight: 700;
  line-height: 1.2; white-space: nowrap;
}
.prm-unsaved-dot { color: #f59e0b; font-size: 9px; line-height: 1; }

/* ── Classic bordered grid ───────────────────────────────────────────────── */
.prm-grid { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 11px; line-height: 1.25; color: #000000; }
.prm-grid th, .prm-grid td {
  border: 1px solid #000000; padding: 7px 4px; text-align: center; vertical-align: middle;
  overflow: hidden; word-break: break-word;
}
.prm-grid th { font-weight: 700; background: #f8fafc; }
.prm-grid-group { font-weight: 700; }
.prm-grid thead tr.prm-grid-group th:first-child { border-top-left-radius: 6px; }
.prm-grid thead tr.prm-grid-group th:last-child { border-top-right-radius: 6px; }
.prm-name-cell { text-align: left !important; padding-left: 7px !important; }
.prm-total-row td { font-weight: 700; background: #f8fafc; }
.prm-grid--sqc th { background: #D9E2F3; }
.prm-grid-code { font-weight: 700; }
.prm-muted-cell { color: #000000; }
/* Wide flexible columns: defect badges and remarks wrap instead of clipping. */
.prm-grid--sqc .prm-reason-cell,
.prm-grid--sqc .prm-remarks-cell {
  text-align: left !important;
  white-space: normal !important;
  overflow: visible !important;
  overflow-wrap: anywhere;
  word-break: break-word;
}

/* SQC / QC HOLD sheet — text-xs (12px), bold, pure black for every header and
   data cell. Tight padding keeps the narrow numeric columns compact inside the
   expanded 75% detail pane while Reason / Remarks wrap freely. */
.prm-grid--sqc { font-size: 12px; line-height: 1.2; color: #000000; }
.prm-grid--sqc th, .prm-grid--sqc td {
  font-size: 12px;
  font-weight: 700;
  color: #000000;
  border-color: #cbd5e1 !important;
  padding: 6px 6px;
}
/* Compact headers stay on one line inside their narrow <colgroup> slots;
   Bottle Name, Reason and Remarks wrap naturally. */
/* Editable OK Qty / Rejected cells shrink inside their 4.5% columns. */
.prm-grid--sqc .prm-progress-cell { padding: 2px !important; }
.prm-grid-progress-input {
  width: 100%; min-width: 0; padding: 2px; box-sizing: border-box;
  border: 1px solid #94a3b8; border-radius: 3px;
  background: #ffffff; color: #000000;
  font: inherit; font-weight: 700; text-align: center;
}
/* Original production date stays plain; Resorting Date owns the editor. */
.prm-date-cell { white-space: nowrap !important; }
.prm-production-date { display: block; white-space: nowrap; }
.prm-resorting-date-cell { position: relative; white-space: normal !important; overflow: visible !important; }
.prm-date-value-wrap { position: relative; display: inline-flex; align-items: center; min-width: 0; }
.prm-date-value {
  display: inline-flex; align-items: center; gap: 2px;
  padding: 0; border: 0; background: transparent;
  color: #000000; font-family: inherit; font-size: inherit; font-weight: inherit;
  line-height: 1.05; cursor: pointer; white-space: nowrap; text-decoration: none;
}
.prm-date-value:hover { text-decoration: underline; }
.prm-date-value svg { flex: 0 0 auto; width: 14px; height: 14px; opacity: 0.55; }
.prm-date-value:hover svg { opacity: 1; }
.prm-date-clear {
  position: absolute; right: -10px; top: 50%; transform: translateY(-50%);
  padding: 0 2px; border: 0; background: transparent;
  color: #94a3b8; font-family: inherit; font-size: 12px; line-height: 1;
  cursor: pointer; opacity: 0;
}
.prm-date-value-wrap:hover .prm-date-clear { opacity: 1; }
.prm-date-clear:hover { color: #b91c1c; }
/* Larger custom calendar: easier to see/click, still absolutely positioned. */
.prm-date-popover {
  position: absolute; top: calc(100% - 1px); left: 50%; transform: translateX(-50%);
  z-index: 30; width: 240px; padding: 8px; box-sizing: border-box;
  background: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.2);
  font-size: 12px; line-height: 1.2; color: #0f172a; text-align: center;
}
.prm-date-pop-head {
  display: flex; align-items: center; justify-content: space-between; gap: 4px;
  margin-bottom: 6px;
}
.prm-date-nav {
  padding: 2px 6px; border: 0; background: transparent;
  color: #1d4ed8; font-family: inherit; font-size: 14px; font-weight: 700; line-height: 1;
  cursor: pointer; border-radius: 4px;
}
.prm-date-nav:hover { background: #eff6ff; }
.prm-date-month { font-size: 13px; font-weight: 700; white-space: nowrap; }
.prm-date-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; }
.prm-date-dow { color: #64748b; font-size: 11px; font-weight: 700; padding: 2px 0; }
.prm-date-day {
  padding: 5px 0; border: 0; border-radius: 4px; background: transparent;
  color: #0f172a; font-family: inherit; font-size: 12px; font-weight: 600; line-height: 1;
  cursor: pointer;
}
.prm-date-day:hover { background: #dbeafe; color: #1d4ed8; }
.prm-date-day--selected, .prm-date-day--selected:hover { background: #2563eb; color: #ffffff; }
.prm-date-day--blank { visibility: hidden; }
/* Linked continuation rows for balance carried into the next resorting date.
   The first Bottle Name cell stays blank with no arrow or leading badge; the
   ↳ marker lives beside the Resorting Date instead. */
.prm-continuation-row td { background: #eaf3ff !important; }
.prm-date-text { display: inline-flex; align-items: center; gap: 1px; white-space: nowrap; }
.prm-date-arrow { flex: 0 0 auto; width: 10px; height: 10px; color: #000000; }
/* White separator space between consecutive machine groups (h-2.5). */
.prm-grid--sqc .prm-mc-spacer td {
  height: 10px;
  padding: 0 !important;
  border-top: 1px solid #cbd5e1 !important;
  border-bottom: 1px solid #cbd5e1 !important;
  border-left: 1px solid #cbd5e1;
  border-right: 1px solid #cbd5e1;
  background: #ffffff !important;
}

/* QC HOLD sheet reuses .prm-grid--sqc so both sheets share the exact same
   steel-blue headers, light-grey borders, bold type, spacing and spacer rows. */
.prm-report-left > .prm-grid + .prm-grid { margin-top: 14px; }
/* Note is a bordered row physically attached to the bottom of each sheet. */
.prm-grid--sqc .prm-note-row { border-color: #cbd5e1 !important; }
.prm-note-row td {
  border-top: 0 !important;
  text-align: left !important;
  padding: 8px 12px !important;
  font-size: 10.5px;
  font-weight: 700;
  color: #000000;
}

/* ── PDI / Packing Conversion / Repacking / RFC input sheets ─────────────── */
/* These sheets reuse .prm-grid / .prm-grid--sqc above, so their headers,
   borders, typography and padding are identical to SQC / QC HOLD / NUMBERING.
   Only compact input cells and the explicit <colgroup> widths are added here. */
.prm-input-sheet { margin-top: 0; }
.prm-input-sheet .prm-input-cell { padding: 2px !important; }
.prm-input-sheet .prm-grid-progress-input:focus {
  outline: none;
  border-color: #2563eb;
  box-shadow: 0 0 0 1px #2563eb;
}
.prm-input-sheet .prm-grid-progress-input:disabled {
  background: #f8fafc;
  opacity: 0.7;
}
.prm-input-sheet input[type='checkbox'] {
  display: inline-block;
  width: 14px;
  height: 14px;
  margin: 0;
  padding: 0;
  accent-color: #2563eb;
  cursor: pointer;
  vertical-align: middle;
}
.prm-input-sheet input[type='checkbox']:disabled { opacity: 0.55; cursor: not-allowed; }

/* ── Full-width report workspace: one sheet, no sidebar ──────────────────── */
.prm-report-left { width: 100%; min-width: 0; }

/* ── Pagination (screen only; print always includes every filtered row) ──── */
.prm-pager {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end;
  gap: 6px 12px; margin-top: 6px; font-size: 11px; color: #475569;
}
.prm-pager button {
  height: 26px; padding: 0 9px; border: 1px solid #cbd5e1; border-radius: 6px;
  background: #ffffff; color: #1d4ed8; font: inherit; font-weight: 700; cursor: pointer;
}
.prm-pager button:hover:not(:disabled) { background: #eff6ff; }
.prm-pager button:disabled { opacity: 0.45; cursor: not-allowed; }
.prm-pager-count { color: #64748b; font-weight: 600; white-space: nowrap; }

/* ── Print: A4 landscape, readable, headers repeat on each page ──────────── */
@media print {
  @page { size: A4 landscape; margin: 8mm; }
  .prm-root { padding: 0 !important; max-width: none !important; margin: 0 !important; }
  .prm-toolbar, .prm-status, .prm-sheet-caption, .prm-filter-bar, .prm-date-popover,
  .prm-date-clear, .prm-date-value svg { display: none !important; }
  .prm-sheet {
    border: 0 !important; border-radius: 0 !important; box-shadow: none !important;
    padding: 0 !important; overflow: visible !important;
  }
  .prm-report-header {
    display: block !important;
    margin-bottom: 8px !important; padding: 8px 10px !important;
    border: 1px solid #cbd5e1 !important; background: #ffffff !important;
    break-inside: avoid; page-break-inside: avoid;
  }
  .prm-report-company { font-size: 16pt !important; line-height: 1.2 !important; }
  .prm-report-title { font-size: 13pt !important; line-height: 1.2 !important; margin-top: 2px !important; }
  .prm-report-meta { font-size: 10pt !important; line-height: 1.3 !important; margin-top: 6px !important; padding-top: 6px !important; }
  .prm-report-left { display: block !important; width: 100% !important; max-width: 100% !important; overflow: visible !important; }
  .prm-report-left > .prm-grid { width: 100% !important; max-width: 100% !important; table-layout: fixed !important; }
  .prm-grid thead { display: table-header-group; }
  .prm-grid tfoot { display: table-footer-group; }
  .prm-grid, .prm-input-sheet { font-size: 9.5pt !important; line-height: 1.25 !important; color: #000000 !important; }
  .prm-grid th, .prm-input-sheet th {
    font-size: 10pt !important; font-weight: 700 !important;
    padding: 6px 4px !important; background: #D9E2F3 !important;
    border: 1px solid #64748b !important;
  }
  .prm-grid td, .prm-input-sheet td {
    font-size: 9.5pt !important; font-weight: 600 !important;
    color: #000000 !important; padding: 6px 4px !important;
    border: 1px solid #94a3b8 !important; vertical-align: middle !important;
  }
  .prm-total-row td { font-size: 10pt !important; font-weight: 700 !important; background: #f1f5f9 !important; }
  .prm-grid--sqc .prm-mc-spacer td { height: 6px !important; background: #ffffff !important; border-color: #cbd5e1 !important; }
  .prm-grid tr, .prm-input-sheet tr { break-inside: avoid; page-break-inside: avoid; }
  .prm-date-popover, .prm-date-clear, .prm-date-value svg { display: none !important; }
  .prm-root * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
}
`;

// ─── Aggregation helpers ────────────────────────────────────────────────────

const bottleNameFor = (
  entry: { bottle_id?: unknown; bottle_name?: unknown },
  lookup: Map<string, string>
): string => asText(entry.bottle_name) || lookup.get(String(entry.bottle_id ?? '')) || '';

/**
 * The right-hand detail rows are aggregated on the exact visible identity:
 * Date + Machine + Bottle + Shift + Lot + Pack Type + Reason + Cav. Two entries
 * merge only when all five editable attributes match; any difference keeps a
 * separate row. `job_id` and `pcs_per_pack` are display-only, never split keys.
 */
const aggregateSqc = (
  entries: RepackingSqcQcHoldEntry[],
  lookup: Map<string, string>
): Map<MachineNo, MergedGroupRow[]> => {
  const byMachine = new Map<MachineNo, MergedGroupRow[]>();
  for (const m of MACHINE_NUMBERS) byMachine.set(m, []);

  for (const entry of entries) {
    if (!isSqcEntry(entry)) continue;
    const machineNo = asNum(entry.machine_no) as MachineNo;
    if (!byMachine.has(machineNo)) continue;

    const productionDate = asText(entry.production_date);
    const jobName = bottleNameFor(entry, lookup);
    const shift = asNum(entry.shift) || 1;
    const lotNo = asText(entry.lot_no);
    const packType = packTypeOf(entry);
    const reasonKey = normalizedReasonKey(entry);
    const cavKey = normalizedCavKey(entry);
    const key = mergedRowKey(
      productionDate, machineNo, jobName, shift, lotNo, packType, reasonKey, cavKey
    );
    const sourceKey = sqcBatchSourceKey(
      productionDate, machineNo, jobName, shift, lotNo, packType, reasonKey, cavKey
    );

    const rows = byMachine.get(machineNo)!;
    let group = rows.find((r) => r.key === key);
    if (!group) {
      group = {
        key,
        sourceKey,
        productionDate,
        machineNo,
        // First source job is kept for reference only; the key never uses it.
        jobId: asText(entry.job_id),
        jobName,
        shift,
        lotNo,
        pcsPerPack: asNum(entry.pcs_per_pack),
        packType,
        packs: 0,
        looseBottles: 0,
        qty: 0,
        reason: dedupe(defectNamesOf(entry)),
        cav: dedupe([asText(entry.mould), asText(entry.section_no)]),
        sec: asText(entry.section_no),
        remarks: asText(entry.remarks),
        isZero: false,
      };
      rows.push(group);
    }
    group.packs += asNum(entry.cartons);
    group.looseBottles += asNum(entry.defective_bottles);
    group.qty += entryQty(entry);
    group.reason = dedupe([...group.reason.split(', '), ...defectNamesOf(entry)]);
    group.cav = dedupe([
      ...group.cav.split(', '), asText(entry.mould), asText(entry.section_no)
    ]);
    group.sec = dedupe([...group.sec.split(', '), asText(entry.section_no)]);
    const remark = asText(entry.remarks);
    if (remark) group.remarks = dedupe([...group.remarks.split(', '), remark]);
  }

  for (const rows of byMachine.values()) {
    for (const row of rows) {
      // A zero-quantity entry is still a real saved line, but the report shows
      // it as an empty job row. Its grouping key remains intact for progress.
      if (row.packs === 0 && row.qty === 0) {
        row.isZero = true;
        row.shift = 0;
        row.lotNo = '';
        row.pcsPerPack = 0;
        row.reason = '';
        row.cav = '';
        row.sec = '';
        row.remarks = '';
      }
    }
  }
  return byMachine;
};

/**
 * Numbering entries come from the same combined repacking fetch as SQC / QC,
 * but carry no lot number. They use the identical merged-row identity with an
 * empty Lot slot and a distinct `numbering|` source-key prefix.
 */
const aggregateNumbering = (
  entries: RepackingNumberingEntry[],
  lookup: Map<string, string>
): Map<MachineNo, MergedGroupRow[]> => {
  const byMachine = new Map<MachineNo, MergedGroupRow[]>();
  for (const m of MACHINE_NUMBERS) byMachine.set(m, []);

  for (const entry of entries) {
    const machineNo = asNum(entry.machine_no) as MachineNo;
    if (!byMachine.has(machineNo)) continue;

    const productionDate = asText(entry.production_date);
    const jobName = bottleNameFor(entry, lookup);
    const shift = asNum(entry.shift) || 1;
    // Numbering entries have no lot column; keep the slot empty so it never
    // collides with a real SQC lot and still participates in the exact key.
    const lotNo = '';
    const packType = packTypeOf(entry);
    const reasonKey = normalizedReasonKey(entry);
    const cavKey = normalizedCavKey(entry);
    const key = mergedRowKey(
      productionDate, machineNo, jobName, shift, lotNo, packType, reasonKey, cavKey
    );
    const sourceKey = numberingBatchSourceKey(
      productionDate, machineNo, jobName, shift, lotNo, packType, reasonKey, cavKey
    );

    const rows = byMachine.get(machineNo)!;
    let group = rows.find((row) => row.key === key);
    if (!group) {
      group = {
        key,
        sourceKey,
        productionDate,
        machineNo,
        jobId: asText(entry.job_id), // Reference only; never part of the key.
        jobName,
        shift,
        lotNo,
        pcsPerPack: asNum(entry.pcs_per_pack),
        packType,
        packs: 0,
        looseBottles: 0,
        qty: 0,
        reason: dedupe(defectNamesOf(entry)),
        cav: dedupe([asText(entry.mould), asText(entry.section_no)]),
        sec: asText(entry.section_no),
        // Checker / QA names stay in their own columns; only the saved free-text
        // remark belongs in the detail sheet's Remarks cell.
        remarks: asText(entry.remarks),
        isZero: false,
      };
      rows.push(group);
    }
    group.packs += asNum(entry.cartons);
    group.qty += entryQty(entry);
    group.reason = dedupe([...group.reason.split(', '), ...defectNamesOf(entry)]);
    group.cav = dedupe([
      ...group.cav.split(', '), asText(entry.mould), asText(entry.section_no)
    ]);
    group.sec = dedupe([...group.sec.split(', '), asText(entry.section_no)]);
    const remark = asText(entry.remarks);
    if (remark) group.remarks = dedupe([...group.remarks.split(', '), remark]);
  }

  for (const rows of byMachine.values()) {
    for (const row of rows) {
      if (row.packs === 0 && row.qty === 0) {
        row.isZero = true;
        row.shift = 0;
        row.lotNo = '';
        row.pcsPerPack = 0;
        row.reason = '';
        row.cav = '';
        row.sec = '';
        row.remarks = '';
      }
    }
  }
  return byMachine;
};

/** Blank for empty/unpopulated cells; a genuine `0` string is preserved. */
const blankOr = (value: string | number | null | undefined): string =>
  value === null || value === undefined || value === '' ? '' : String(value);

/**
 * Displays the same defect text used for aggregation/export, but colours each
 * name with the category from the live defect master. `Other` (and any future
 * category) gets the neutral tag style automatically; unknown names stay plain.
 */
const DefectTags: React.FC<{
  value: string;
  categoryByName: Map<string, string>;
}> = ({ value, categoryByName }) => {
  const names = value.split(',').map((n) => asText(n)).filter(Boolean);
  if (names.length === 0) return null;
  return (
    <>
      {names.map((name, idx) => {
        const category = categoryByName.get(name.toLowerCase());
        const s = styleForDefectCategory(category);
        return (
          <React.Fragment key={`${name}-${idx}`}>
            {idx > 0 ? ', ' : null}
            <span
              title={category || undefined}
              style={{
                display: 'inline-block',
                padding: '0 3px',
                borderRadius: '3px',
                backgroundColor: s.bg,
                color: s.color,
                border: `1px solid ${s.border}`,
              }}
            >
              {name}
            </span>
          </React.Fragment>
        );
      })}
    </>
  );
};

/**
 * Equivalent merged identity for QC HOLD entries. Defects fill Reason and the
 * saved mould/section fills Cav.; checker, QA name and remarks never split a
 * row, and remarks are concatenated from the saved free text only.
 */
const aggregateQcHolds = (
  entries: RepackingSqcQcHoldEntry[],
  lookup: Map<string, string>
): QcHoldGroupRow[] => {
  const rows: QcHoldGroupRow[] = [];
  for (const entry of entries) {
    if (!isQcHoldEntry(entry)) continue;
    const machineNo = asNum(entry.machine_no) as MachineNo;
    if (!MACHINE_NUMBERS.includes(machineNo)) continue;

    const productionDate = asText(entry.production_date);
    const jobName = bottleNameFor(entry, lookup);
    const shift = asNum(entry.shift) || 1;
    const lotNo = asText(entry.lot_no); // Genuine `0` stays visible as text.
    const packType = packTypeOf(entry);
    const defectsKey = normalizedReasonKey(entry);
    const mouldKey = normalizedCavKey(entry);
    const key = mergedRowKey(
      productionDate, machineNo, jobName, shift, lotNo, packType, defectsKey, mouldKey
    );
    const sourceKey = qcBatchSourceKey(
      productionDate, machineNo, jobName, shift, lotNo, packType, defectsKey, mouldKey
    );

    const mould = dedupe([asText(entry.mould), asText(entry.section_no)]);
    const defects = defectNamesOf(entry);
    const remark = asText(entry.remarks);
    let group = rows.find((row) => row.key === key);
    if (!group) {
      group = {
        key,
        sourceKey,
        productionDate,
        machineNo,
        jobId: asText(entry.job_id), // Reference only; never part of the key.
        jobName,
        shift,
        lotNo,
        pcsPerPack: asNum(entry.pcs_per_pack),
        packType,
        packs: 0,
        qty: 0,
        looseBottles: 0,
        mould,
        defects: dedupe(defects),
        checker: asText(entry.checker_name),
        remarks: remark,
      };
      rows.push(group);
    }
    group.packs += asNum(entry.cartons);
    group.qty += entryQty(entry);
    group.looseBottles += asNum(entry.defective_bottles);
    group.defects = dedupe([...group.defects.split(', '), ...defects]);
    group.mould = dedupe([...group.mould.split(', '), asText(entry.mould), asText(entry.section_no)]);
    if (remark) group.remarks = dedupe([...group.remarks.split(', '), remark]);
  }
  return rows.filter((row) => row.qty > 0 || row.packs > 0 || !!row.defects);
};

/**
 * One merged SQC / QC HOLD database line as a row of the right-hand detail
 * table. `sourceKey` is the exact grouping key, so progress always attaches to
 * the row the user sees and to no other row.
 */
interface ResortingDetailRow {
  key: string;
  kind: ResortingKind;
  sourceKey: string;
  machineNo: MachineNo;
  productionDate: string;
  /** Display-only Job / Batch ID carried from the first source entry. */
  jobId: string;
  bottleName: string;
  shift: number;
  lotNo: string;
  pcsPerPack: number;
  packType: string;
  packs: number;
  qty: number;
  /** User-entered defective bottle count (SQC/QC Hold/Numbering form value). */
  looseBottles: number;
  reason: string;
  cav: string;
  notes: string;
}

const detailRowFromSqcGroup = (group: MergedGroupRow): ResortingDetailRow => ({
  key: group.sourceKey,
  kind: 'sqc',
  sourceKey: group.sourceKey,
  machineNo: group.machineNo,
  productionDate: group.productionDate,
  jobId: group.jobId,
  bottleName: group.jobName,
  shift: group.shift,
  lotNo: group.lotNo,
  pcsPerPack: group.pcsPerPack,
  packType: group.packType,
  packs: group.packs,
  qty: group.qty,
  looseBottles: group.looseBottles,
  reason: group.reason,
  cav: group.cav,
  notes: group.remarks,
});

const detailRowFromQcGroup = (group: QcHoldGroupRow): ResortingDetailRow => ({
  key: group.sourceKey,
  kind: 'qc',
  sourceKey: group.sourceKey,
  machineNo: group.machineNo,
  productionDate: group.productionDate,
  jobId: group.jobId,
  bottleName: group.jobName,
  shift: group.shift,
  lotNo: group.lotNo,
  pcsPerPack: group.pcsPerPack,
  packType: group.packType,
  packs: group.packs,
  qty: group.qty,
  looseBottles: group.looseBottles,
  reason: group.defects,
  cav: group.mould,
  notes: group.remarks,
});

const detailRowFromNumberingGroup = (group: MergedGroupRow): ResortingDetailRow => ({
  key: group.sourceKey,
  kind: 'numbering',
  sourceKey: group.sourceKey,
  machineNo: group.machineNo,
  productionDate: group.productionDate,
  jobId: group.jobId,
  bottleName: group.jobName,
  shift: group.shift,
  lotNo: group.lotNo,
  pcsPerPack: group.pcsPerPack,
  packType: group.packType,
  packs: group.packs,
  qty: group.qty,
  looseBottles: group.looseBottles,
  reason: group.reason,
  cav: group.cav,
  notes: group.remarks,
});

/**
 * Display-only Job / Batch ID. Legacy source rows can carry the bottle name in
 * job_id, so that duplicate is suppressed instead of being shown twice.
 */
const jobIdForDisplay = (row: Pick<ResortingDetailRow, 'jobId' | 'bottleName'>): string => {
  const id = asText(row.jobId).trim();
  return id && id.toLowerCase() !== row.bottleName.trim().toLowerCase() ? id : '';
};
/** Bottle Name cell text, used by both the on-screen grid and Excel export. */
const bottleNameWithJobId = (row: Pick<ResortingDetailRow, 'jobId' | 'bottleName'>): string => {
  const id = jobIdForDisplay(row);
  return id ? `${row.bottleName} (${id})` : row.bottleName;
};

/** One working batch per merged detail row, clamped to its combined packs. */
const makeDetailBatch = (
  detail: ResortingDetailRow,
  okQty = 0,
  rejected = 0
): ResortingBatch =>
  setBatchProgress({
    id: logId('batch'),
    kind: detail.kind,
    sourceKey: detail.sourceKey,
    jobId: '',
    originDate: detail.productionDate,
    machineNo: detail.machineNo,
    bottleName: detail.bottleName,
    lotNo: detail.lotNo,
    shift: detail.shift,
    initialHold: detail.packs,
    entries: [{
      id: logId('entry'),
      date: detail.productionDate,
      okQty,
      rejected,
    }],
  }, detail.packs, okQty, rejected);

interface KindTotals {
  qty: number;
  ok: number;
  rejected: number;
  balance: number;
}

interface ProgressSnapshot {
  okQty: number;
  rejected: number;
  balance: number;
}

/** Progress entered on one linked continuation row, saved at depth >= 1. */
interface ChildProgressState {
  okQty: number;
  rejected: number;
}

/**
 * A visible report row. Base rows keep the exact aggregated identity; linked
 * continuation rows reuse the parent's static metadata under a unique UI id.
 */
interface DisplayDetailRow extends ResortingDetailRow {
  uiId: string;
  /** Exact database source_key shared by every depth of this base row. */
  baseSourceKey: string;
  isChild: boolean;
  depth: number;
}

/** Working month shown by the frameless inline calendar. */
interface DateDraft {
  year: number;
  month: number;
  day: number | null;
}

const MONTH_LABELS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];
const WEEKDAY_LABELS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

const draftFromIso = (iso: string): DateDraft => {
  if (isValidIso(iso)) {
    const [year, month, day] = iso.split('-').map(Number);
    return { year, month: month - 1, day };
  }
  const today = new Date();
  return { year: today.getFullYear(), month: today.getMonth(), day: null };
};
const isoFromDraft = (draft: DateDraft): string => {
  const day = draft.day ?? new Date(draft.year, draft.month, 1).getDate();
  return `${draft.year}-${String(draft.month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

/** Small calendar drop-down; absolutely positioned by the Date cell. */
const InlineDatePicker: React.FC<{
  draft: DateDraft;
  onChange: (draft: DateDraft) => void;
  onPick: (day: number) => void;
  onCommit: () => void;
  onClose: () => void;
}> = ({ draft, onChange, onPick, onCommit, onClose }) => {
  const popoverRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    popoverRef.current?.focus();
  }, []);
  const leading = (new Date(draft.year, draft.month, 1).getDay() + 6) % 7;
  const dayCount = new Date(draft.year, draft.month + 1, 0).getDate();
  const shiftMonth = (delta: number) => {
    const next = new Date(draft.year, draft.month + delta, 1);
    onChange({ year: next.getFullYear(), month: next.getMonth(), day: draft.day });
  };
  return (
    <div
      ref={popoverRef}
      className="prm-date-popover"
      data-prm-date-popover
      role="dialog"
      aria-label="Select resorting date"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); onCommit(); }
        else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
      }}
    >
      <div className="prm-date-pop-head">
        <button type="button" className="prm-date-nav" aria-label="Previous year" onClick={() => onChange({ ...draft, year: draft.year - 1 })}>«</button>
        <button type="button" className="prm-date-nav" aria-label="Previous month" onClick={() => shiftMonth(-1)}>‹</button>
        <span className="prm-date-month">{MONTH_LABELS[draft.month]} {draft.year}</span>
        <button type="button" className="prm-date-nav" aria-label="Next month" onClick={() => shiftMonth(1)}>›</button>
        <button type="button" className="prm-date-nav" aria-label="Next year" onClick={() => onChange({ ...draft, year: draft.year + 1 })}>»</button>
      </div>
      <div className="prm-date-grid">
        {WEEKDAY_LABELS.map((label) => <span key={label} className="prm-date-dow">{label}</span>)}
        {Array.from({ length: leading }, (_, i) => <span key={`lead-${i}`} className="prm-date-day prm-date-day--blank" />)}
        {Array.from({ length: dayCount }, (_, i) => {
          const day = i + 1;
          return (
            <button
              key={day}
              type="button"
              className={`prm-date-day${draft.day === day ? ' prm-date-day--selected' : ''}`}
              aria-label={`${day} ${MONTH_LABELS[draft.month]} ${draft.year}`}
              onClick={() => onPick(day)}
            >
              {day}
            </button>
          );
        })}
      </div>
    </div>
  );
};

/** Shared detail sheet for SQC, QC HOLD and NUMBERING selections. */
const DetailTable: React.FC<{
  kind: ResortingKind;
  matrixLabel: string;
  rows: DisplayDetailRow[];
  totals: KindTotals;
  allMachines: MachineNo[];
  defectCategoryByName: Map<string, string>;
  canEdit: boolean;
  progressFor: (row: DisplayDetailRow, holdPacks: number) => ProgressSnapshot;
  onProgressChange: (
    row: DisplayDetailRow,
    field: 'okQty' | 'rejected',
    value: string
  ) => void;
  resortingDateFor: (uiId: string) => string;
  datePickerOpenFor: (uiId: string) => boolean;
  onToggleDatePicker: (uiId: string, seedIso: string) => void;
  onClearResortingDate: (uiId: string) => void;
  dateDraft: DateDraft | null;
  onDateDraftChange: (draft: DateDraft) => void;
  onPickResortingDate: (day: number) => void;
  onCommitResortingDate: () => void;
  onCloseDatePicker: () => void;
  emptyMessage: string;
  /** Completed sheets omit the summary footer. */
  showTotal?: boolean;
  note?: string;
}> = ({
  kind, matrixLabel, rows, totals, allMachines,
  defectCategoryByName, canEdit, progressFor, onProgressChange,
  resortingDateFor, datePickerOpenFor, onToggleDatePicker,
  onClearResortingDate, dateDraft, onDateDraftChange,
  onPickResortingDate, onCommitResortingDate, onCloseDatePicker,
  emptyMessage, showTotal = true, note,
}) => {
  const columns = kind === 'numbering' ? NUMBERING_TABLE_COLUMNS : DETAIL_TABLE_COLUMNS;
  const columnCount = columns.length;
  const showLot = kind !== 'numbering';
  const nowrapHeaders = new Set([
    'MC No', 'Date', 'Shift', 'Lot', 'Pack Size', 'Pack Type',
    'Cartons', 'Bottles', 'Cavity', 'Resorting Date', 'OK Qty', 'Rejected', 'Balance',
  ]);
  // Newest production dates first inside each machine block. The sort is stable,
  // so a linked continuation row stays under its parent when dates match.
  const machineBlocks = allMachines
    .map((machineNo) => ({
      machineNo,
      rows: rows
        .filter((row) => row.machineNo === machineNo)
        .sort((a, b) => b.productionDate.localeCompare(a.productionDate)),
    }))
    .filter((block) => block.rows.length > 0);

  return (
  <table className="prm-grid prm-grid--sqc table-fixed w-full text-xs">
    <colgroup>
      {columns.map((column, i) => (
        <col key={`${kind}-detail-col-${i}`} style={{ width: column.width }} />
      ))}
    </colgroup>
    <thead>
      <tr className="prm-grid-group">
        {columns.map((column) => (
          <th
            key={column.label}
            className={`bg-[#D6E4FF] text-black font-bold border-black${
              nowrapHeaders.has(column.label) ? ' whitespace-nowrap' : ''
            }`}
          >
            {column.label}
          </th>
        ))}
      </tr>
    </thead>
    <tbody>
      {rows.length === 0 ? (
        <tr><td colSpan={columnCount}>{emptyMessage}</td></tr>
      ) : machineBlocks.map((block, blockIndex) => (
        <React.Fragment key={`${kind}-mc-${block.machineNo}`}>
          {block.rows.map((row) => {
              const active = row.packs > 0;
              const progress = active
                ? progressFor(row, row.packs)
                : { okQty: 0, rejected: 0, balance: 0 };
              const pickedDate = resortingDateFor(row.uiId);
              // Child balance rows default to today; parents keep their entry date.
              const effectiveDate = pickedDate || (row.isChild ? todayIsoDate() : row.productionDate);
              const dateOpen = datePickerOpenFor(row.uiId);
              const dateArrow = row.isChild ? (
                <CornerDownRight
                  size={10}
                  strokeWidth={2.5}
                  aria-hidden="true"
                  className="prm-date-arrow"
                />
              ) : null;
              const resortingDateButton = (
                <button
                  type="button"
                  data-prm-date-trigger
                  className="prm-date-value"
                  title="Select resorting date"
                  aria-label={`${matrixLabel} resorting date for ${row.bottleName}`}
                  onClick={() => onToggleDatePicker(row.uiId, effectiveDate)}
                >
                  <span className="prm-date-text">
                    {dateArrow}
                    {formatEntryDate(effectiveDate)}
                  </span>
                  <CalendarDays size={14} />
                </button>
              );
              const clearResortingDateButton = pickedDate ? (
                <button
                  type="button"
                  className="prm-date-clear"
                  title="Clear resorting date"
                  aria-label="Clear resorting date"
                  onClick={() => onClearResortingDate(row.uiId)}
                >
                  ×
                </button>
              ) : null;
              return (
                <tr key={row.uiId} className={row.isChild ? 'prm-continuation-row' : undefined}>
                  <td className="text-center whitespace-nowrap">
                    {row.isChild ? '' : block.machineNo}
                  </td>
                  <td className="prm-name-cell">
                    {row.isChild ? '' : (
                      <>
                        <span>{row.bottleName}</span>
                        {jobIdForDisplay(row) && (
                          <span className="ml-1 text-[10px] font-medium text-slate-500">({jobIdForDisplay(row)})</span>
                        )}
                      </>
                    )}
                  </td>
                  <td className="prm-date-cell">
                    {!row.isChild && (
                      <span className="prm-production-date">{formatEntryDate(row.productionDate)}</span>
                    )}
                  </td>
                  <td>{!row.isChild && row.shift ? ROMAN_SHIFT[row.shift] || String(row.shift) : ''}</td>
                  {showLot && <td>{row.isChild ? '' : blankOr(row.lotNo)}</td>}
                  <td>{!row.isChild && row.pcsPerPack > 0 ? row.pcsPerPack : ''}</td>
                  <td>{row.isChild ? '' : row.packType || '—'}</td>
                  <td>{!row.isChild && row.packs > 0 ? row.packs : ''}</td>
                  <td>{!row.isChild && row.looseBottles > 0 ? row.looseBottles : ''}</td>
                  <td className="prm-reason-cell">
                    {!row.isChild && <DefectTags value={row.reason} categoryByName={defectCategoryByName} />}
                  </td>
                  <td>{row.isChild ? '' : row.cav}</td>
                  <td className="prm-resorting-date-cell">
                    {canEdit && active ? (
                      <>
                        <span className="prm-date-value-wrap">
                          {resortingDateButton}
                          {clearResortingDateButton}
                        </span>
                        {dateOpen && dateDraft && (
                          <InlineDatePicker
                            draft={dateDraft}
                            onChange={onDateDraftChange}
                            onPick={onPickResortingDate}
                            onCommit={onCommitResortingDate}
                            onClose={onCloseDatePicker}
                          />
                        )}
                      </>
                    ) : (
                      <span className="prm-date-text">
                        {dateArrow}
                        {formatEntryDate(effectiveDate)}
                      </span>
                    )}
                  </td>
                  <td className="prm-progress-cell">
                    {active ? (
                      <input
                        type="number" min={0} max={row.packs} step={1}
                        className="prm-grid-progress-input" readOnly={!canEdit}
                        value={progress.okQty}
                        aria-label={`${matrixLabel} OK Packs for ${row.bottleName} on ${row.productionDate}`}
                        onChange={(e) => onProgressChange(row, 'okQty', e.target.value)}
                      />
                    ) : ''}
                  </td>
                  <td className="prm-progress-cell">
                    {active ? (
                      <input
                        type="number" min={0} max={row.packs} step={1}
                        className="prm-grid-progress-input" readOnly={!canEdit}
                        value={progress.rejected}
                        aria-label={`${matrixLabel} Rejected Packs for ${row.bottleName} on ${row.productionDate}`}
                        onChange={(e) => onProgressChange(row, 'rejected', e.target.value)}
                      />
                    ) : ''}
                  </td>
                  <td>{active ? progress.balance : ''}</td>
                  <td className="prm-remarks-cell prm-name-cell">{row.notes}</td>
                </tr>
              );
            })}
            {blockIndex < machineBlocks.length - 1 && (
              <tr className="prm-mc-spacer" key={`${kind}-mc-${block.machineNo}-spacer`}>
                <td colSpan={columnCount}>&nbsp;</td>
              </tr>
            )}
          </React.Fragment>
        ))}
      {showTotal && (
        <tr className="prm-total-row">
          <td className="prm-name-cell" colSpan={4}>Total</td>
          {showLot ? (
            <><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></>
          ) : (
            <><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></>
          )}
          <td>{totals.qty > 0 ? totals.qty : ''}</td>
          <td colSpan={3}>&nbsp;</td>
          <td>{totals.ok > 0 ? totals.ok : ''}</td>
          <td>{totals.rejected > 0 ? totals.rejected : ''}</td>
          <td>{totals.balance > 0 ? totals.balance : ''}</td>
          <td />
        </tr>
      )}
      {note && (
        <tr className="prm-note-row border border-t-0 border-black">
          <td colSpan={columnCount} className="border border-t-0 border-black px-3 py-2 font-bold text-black">
            {note}
          </td>
        </tr>
      )}
    </tbody>
  </table>
  );
};

/**
 * Shared column layout for the PDI / Packing Conversion / Repacking / RFC input sheets. The final
 * column is left unsized so it absorbs spare width; every other column keeps
 * its exact pixel width from the table's column model.
 */
const InputTableLayout: React.FC<{ prefix: string; columns: DetailColumn[] }> = ({
  prefix,
  columns,
}) => (
  <>
    <colgroup>
      {columns.map((column, index) => (
        <col
          key={`${prefix}-col-${index}`}
          style={index === columns.length - 1 ? undefined : { width: column.width }}
        />
      ))}
    </colgroup>
    <thead>
      <tr className="prm-grid-group">
        {columns.map((column, index) => (
          <th key={`${prefix}-head-${index}`}>{column.label}</th>
        ))}
      </tr>
    </thead>
  </>
);

// ─── Component ──────────────────────────────────────────────────────────────

export const ResortingModule: React.FC = () => {
  const { bottles } = useERP();
  const { hasPermission } = useAuth();
  const canEdit = hasPermission(MODULES.QUALITY_CONTROL, 'edit');
  /** Pending by default; the filter bar can switch to Completed. */
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('pending');
  /** Blank by default so all pending dates remain visible on first load. */
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  /** Shared search text for the Pending and Completed report/input tables. */
  const [searchQuery, setSearchQuery] = useState('');
  /** Completed tables show 50 parent records per page. */
  const [completedPage, setCompletedPage] = useState(1);
  /** Completed mode always starts with yesterday + today; Pending ignores dates. */
  const handleStatusFilterChange = (value: StatusFilter) => {
    setStatusFilter(value);
    if (value === 'completed') {
      setFromDate(isoDateDaysAgo(1));
      setToDate(todayIsoDate());
    } else {
      setFromDate('');
      setToDate('');
    }
  };

  // Input-tab UI state is initialized after data state declarations below.
  /** All saved SQC / QC HOLD / NUMBERING entries across every production date. */
  const [entries, setEntries] = useState<RepackingSqcQcHoldEntry[]>([]);
  const [numberingEntries, setNumberingEntries] = useState<RepackingNumberingEntry[]>([]);
  const [bottleNames, setBottleNames] = useState<BottleNameItem[]>([]);
  const [allDataLoaded, setAllDataLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  /** Bumping this re-runs the existing fetch effects without changing them. */
  const [refreshKey, setRefreshKey] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [saving, setSaving] = useState(false);
  // In-memory working copy of depth-0 progress; hydrated from PostgreSQL below.
  const [resortingBatches, setResortingBatches] = useState<ResortingBatch[]>([]);
  /** Saved rows loaded from the three sqc resorting tables. */
  const [savedResortingLogs, setSavedResortingLogs] = useState<ResortingLogRecord[]>([]);
  /** Bumps whenever a fetch completes so the hydration effect reseeds state. */
  const [resortingHydrationToken, setResortingHydrationToken] = useState(0);
  const hydratedTokenRef = useRef(0);
  /** Token whose saved state has actually landed in the editable state. */
  const [hydratedReportToken, setHydratedReportToken] = useState(-1);
  /** Tabs with progress/date edits that have not been saved yet. */
  const [dirtyKinds, setDirtyKinds] = useState<Set<ResortingKind>>(new Set());
  /** Active header tab; also tells Export Excel which matrix is active. */
  const [selectedLog, setSelectedLog] = useState<ResortingSelection>({
    kind: 'sqc', date: '', bottleName: '',
  });
  // Any filter or tab change returns the Completed table to its first page.
  useEffect(() => {
    setCompletedPage(1);
  }, [fromDate, searchQuery, selectedLog.kind, statusFilter, toDate]);
  /** Defect master is still used to colour the inline Reason badges. */
  const [defectGroups, setDefectGroups] = useState<DefectGroup[]>([]);

  // ── Multi-day resorting state, hydrated from and saved to PostgreSQL ─────
  const markKindDirty = (kind: ResortingKind | null) => {
    if (!kind) return;
    setDirtyKinds((prev) => (prev.has(kind) ? prev : new Set(prev).add(kind)));
  };
  /** Manual resorting date chosen for a base row or a linked child row. */
  const [resortingDateByUiId, setResortingDateByUiId] = useState<Record<string, string>>({});
  /** Progress entered on linked continuation rows, keyed by their UI id. */
  const [childProgressById, setChildProgressById] = useState<Record<string, ChildProgressState>>({});
  /** Only one compact date picker is open at a time. */
  const [openDateUiId, setOpenDateUiId] = useState<string | null>(null);
  /** Working month/day for the inline calendar of the open date picker. */
  const [dateDraft, setDateDraft] = useState<DateDraft | null>(null);

  useEffect(() => {
    if (!openDateUiId || !dateDraft) return;
    const closeOnOutsideClick = (event: MouseEvent | TouchEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        (target.closest('[data-prm-date-popover]') || target.closest('[data-prm-date-trigger]'))
      ) {
        return;
      }
      // Outside click locks in the currently displayed calendar value.
      setResortingDateByUiId((prev) => ({
        ...prev,
        [openDateUiId]: isoFromDraft(dateDraft),
      }));
      markKindDirty(kindFromUiId(openDateUiId));
      setOpenDateUiId(null);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('touchstart', closeOnOutsideClick);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('touchstart', closeOnOutsideClick);
    };
  }, [openDateUiId, dateDraft]);

  useEffect(() => {
    let active = true;
    qualityRepository.getDefects(true)
      .then((defects) => {
        if (active) setDefectGroups(groupDefectsByType(defects));
      })
      .catch(() => {
        if (active) setDefectGroups([]);
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  // The report is date-independent: one combined fetch returns every saved
  // numbering and SQC / QC HOLD entry on every date. The Status Filter is the
  // only visibility control here.
  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    setAllDataLoaded(false);

    Promise.all([
      repackingRepository.getAllRepackingData(),
      repackingRepository.getResortingLogs(),
    ])
      .then(([{ numbering, sqc, bottleNames: names }, resortingLogs]) => {
        if (!active) return;
        setEntries(Array.isArray(sqc) ? sqc : []);
        setNumberingEntries(Array.isArray(numbering) ? numbering : []);
        setBottleNames(Array.isArray(names) ? names : []);
        setSavedResortingLogs([
          ...(resortingLogs?.sqc ?? []),
          ...(resortingLogs?.qc ?? []),
          ...(resortingLogs?.numbering ?? []),
        ]);
        setResortingHydrationToken((token) => token + 1);
        setAllDataLoaded(true);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        console.error('Failed to load resorting report data:', err);
        setEntries([]);
        setNumberingEntries([]);
        setSavedResortingLogs([]);
        setLoadError('Could not load saved NUMBERING / SQC / QC HOLD entries or resorting logs.');
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [refreshKey]);

  // Same bottle-name sources the Quality Module uses for the JOB NAME column.
  const bottleLookup = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bottles) {
      const id = asText(b.id);
      if (id) map.set(id, asText(b.name));
    }
    for (const b of bottleNames) {
      map.set(String(b.bottle_id), asText(b.bottle_name));
    }
    return map;
  }, [bottles, bottleNames]);

  const selectedCategory: CategoryKind = selectedLog?.kind ?? 'sqc';
  const showResortingReport = isResortingKind(selectedCategory);

  interface PdiRow {
    id: string; date: string; batchId: string; bottleName: string; packSize: string; packType: string;
    cartons: string; bottles: string; resortingDate: string; okQty: string; rejected: string; balance: string; remarks: string;
    checked: boolean; status: 'pending' | 'completed';
  }
  interface PackingConversionRow {
    id: string; date: string; batchId: string; bottleName: string; packSize: string; packType: string;
    cartons: string; bottles: string; repackSize: string; repackType: string; repackCartons: string; okQty: string; rejected: string; remark: string;
    checked: boolean; status: 'pending' | 'completed';
  }
  interface RfcRow {
    id: string; date: string; batchId: string; bottleName: string; packSize: string; packType: string;
    cartons: string; bottles: string; resortingDate: string; okQty: string; rejected: string; balance: string; remarks: string;
    checked: boolean; status: 'pending' | 'completed';
  }
  /** New Repacking tab uses the same editable fields as PDI / RFC. */
  type RepackingRow = RfcRow;
  const emptyPdiRow = (): PdiRow => ({
    id: logId('pdi'), date: todayIsoDate(), batchId: '', bottleName: '', packSize: '', packType: '',
    cartons: '', bottles: '', resortingDate: todayIsoDate(), okQty: '', rejected: '', balance: '', remarks: '',
    checked: false, status: 'pending',
  });
  const emptyPackingConversionRow = (): PackingConversionRow => ({
    id: logId('rpk'), date: todayIsoDate(), batchId: '', bottleName: '', packSize: '', packType: '',
    cartons: '', bottles: '', repackSize: '', repackType: '', repackCartons: '', okQty: '', rejected: '', remark: '',
    checked: false, status: 'pending',
  });
  const emptyRfcRow = (): RfcRow => ({
    id: logId('rfc'), date: todayIsoDate(), batchId: '', bottleName: '', packSize: '', packType: '',
    cartons: '', bottles: '', resortingDate: todayIsoDate(), okQty: '', rejected: '', balance: '', remarks: '',
    checked: false, status: 'pending',
  });
  const emptyRepackingRow = (): RepackingRow => ({
    id: logId('rep'), date: todayIsoDate(), batchId: '', bottleName: '', packSize: '', packType: '',
    cartons: '', bottles: '', resortingDate: todayIsoDate(), okQty: '', rejected: '', balance: '', remarks: '',
    checked: false, status: 'pending',
  });
  const [pdiRows, setPdiRows] = useState<PdiRow[]>([emptyPdiRow()]);
  const [packingConversionRows, setPackingConversionRows] = useState<PackingConversionRow[]>([emptyPackingConversionRow()]);
  const [rfcRows, setRfcRows] = useState<RfcRow[]>([emptyRfcRow()]);
  const [repackingRows, setRepackingRows] = useState<RepackingRow[]>([emptyRepackingRow()]);
  /**
   * Snapshot of each input sheet as it stood at the last Save / Refresh. The
   * amber badge is derived from these, so undoing an edit (revert) also clears
   * it without an explicit "discard" action.
   */
  const [inputBaselines, setInputBaselines] = useState<Record<InputSheetKind, string>>(() => ({
    pdi: JSON.stringify(pdiRows),
    packingConversion: JSON.stringify(packingConversionRows),
    repacking: JSON.stringify(repackingRows),
    rfc: JSON.stringify(rfcRows),
  }));
  const dirtyInputKinds = useMemo(() => {
    const next = new Set<InputSheetKind>();
    if (JSON.stringify(pdiRows) !== inputBaselines.pdi) next.add('pdi');
    if (JSON.stringify(packingConversionRows) !== inputBaselines.packingConversion) {
      next.add('packingConversion');
    }
    if (JSON.stringify(repackingRows) !== inputBaselines.repacking) next.add('repacking');
    if (JSON.stringify(rfcRows) !== inputBaselines.rfc) next.add('rfc');
    return next;
  }, [inputBaselines, packingConversionRows, pdiRows, repackingRows, rfcRows]);
  /**
   * Report sheets compare current dates/progress with the last saved records,
   * so undoing a main-row or `↳` child-row edit also clears the warning.
   */
  const kindHasUnsavedChanges = (kind: ResortingKind): boolean => {
    const savedByUiId = new Map<string, ResortingLogRecord>();
    for (const rec of savedResortingLogs) {
      if (rec.kind !== kind) continue;
      const uiId = rec.depth === 0 ? rec.source_key : `${rec.source_key}#${rec.depth}`;
      savedByUiId.set(uiId, rec);
    }
    for (const [uiId, date] of Object.entries(resortingDateByUiId)) {
      if (kindFromUiId(uiId) !== kind) continue;
      const saved = savedByUiId.get(uiId);
      if (!saved || (saved.resorting_date || '') !== date) return true;
    }
    for (const [uiId, rec] of savedByUiId) {
      if (rec.resorting_date && !(uiId in resortingDateByUiId)) return true;
    }
    for (const batch of resortingBatches) {
      if (batch.kind !== kind) continue;
      const entry = batch.entries[0];
      const saved = savedByUiId.get(batch.sourceKey);
      const okQty = entry?.okQty ?? 0;
      const rejected = entry?.rejected ?? 0;
      if (!saved) {
        if (okQty !== 0 || rejected !== 0) return true;
        continue;
      }
      if (okQty !== saved.ok_qty || rejected !== saved.rejected) return true;
    }
    for (const [uiId, progress] of Object.entries(childProgressById)) {
      if (kindFromUiId(uiId) !== kind) continue;
      const saved = savedByUiId.get(uiId);
      if (!saved || saved.ok_qty !== progress.okQty || saved.rejected !== progress.rejected) {
        return true;
      }
    }
    for (const [uiId, rec] of savedByUiId) {
      if (rec.depth === 0) continue;
      const progress = childProgressById[uiId];
      if (!progress && (rec.ok_qty !== 0 || rec.rejected !== 0)) return true;
    }
    return false;
  };
  const reportKindsWithChanges = useMemo(() => {
    const next = new Set<ResortingKind>();
    // Before the saved rows have been hydrated the editable state is still
    // empty, which would otherwise look like local edits.
    if (loading || !allDataLoaded || hydratedReportToken !== resortingHydrationToken) {
      return next;
    }
    for (const kind of ['sqc', 'qc', 'numbering'] as const) {
      if (kindHasUnsavedChanges(kind)) next.add(kind);
    }
    return next;
  }, [
    allDataLoaded,
    childProgressById,
    hydratedReportToken,
    loading,
    resortingBatches,
    resortingDateByUiId,
    resortingHydrationToken,
    savedResortingLogs,
  ]);
  /** Report-sheet edits and input-sheet edits share the one amber warning. */
  const hasUnsavedChanges = reportKindsWithChanges.size > 0 || dirtyInputKinds.size > 0;

  const batchLookup = useMemo(() => {
    const map = new Map<string, { bottleName: string; packSize: string; packType: string; bottles: string }>();
    const add = (jobId: unknown, bottleName: unknown, packSize: unknown, packType: unknown, bottles: unknown) => {
      const id = asText(jobId).trim();
      if (!id || map.has(id.toLowerCase())) return;
      map.set(id.toLowerCase(), {
        bottleName: asText(bottleName),
        packSize: asNum(packSize) > 0 ? String(asNum(packSize)) : '',
        packType: asText(packType),
        bottles: asNum(bottles) > 0 ? String(asNum(bottles)) : '',
      });
    };
    for (const e of entries) add(e.job_id, bottleNameFor(e, bottleLookup), e.pcs_per_pack, e.pack_type, e.defective_bottles);
    for (const e of numberingEntries) add(e.job_id, bottleNameFor(e, bottleLookup), e.pcs_per_pack, e.pack_type, 0);
    return map;
  }, [entries, numberingEntries, bottleLookup]);

  const updatePdiRow = (id: string, patch: Partial<PdiRow>) => {
    setPdiRows((prev) => prev.map((r) => {
      if (r.id !== id) return r;
      const next = { ...r, ...patch };
      if (patch.batchId !== undefined) {
        const hit = batchLookup.get(patch.batchId.trim().toLowerCase());
        if (hit) {
          next.bottleName = hit.bottleName || next.bottleName;
          next.packSize = hit.packSize || next.packSize;
          next.packType = hit.packType || next.packType;
          next.bottles = hit.bottles || next.bottles;
        }
      }
      const cartons = asNum(next.cartons);
      const packSize = asNum(next.packSize);
      const total = cartons * packSize;
      const ok = asNum(next.okQty);
      const rej = asNum(next.rejected);
      if (patch.okQty !== undefined || patch.rejected !== undefined || patch.cartons !== undefined || patch.packSize !== undefined || patch.batchId !== undefined) {
        if (total > 0) next.balance = String(Math.max(0, total - ok - rej));
      }
      return next;
    }));
  };
  const updatePackingConversionRow = (id: string, patch: Partial<PackingConversionRow>) => {
    setPackingConversionRows((prev) => prev.map((r) => {
      if (r.id !== id) return r;
      const next = { ...r, ...patch };
      if (patch.batchId !== undefined) {
        const hit = batchLookup.get(patch.batchId.trim().toLowerCase());
        if (hit) {
          next.bottleName = hit.bottleName || next.bottleName;
          next.packSize = hit.packSize || next.packSize;
          next.packType = hit.packType || next.packType;
          next.bottles = hit.bottles || next.bottles;
        }
      }
      return next;
    }));
  };
  const updateRepackingRow = (id: string, patch: Partial<RepackingRow>) => {
    setRepackingRows((prev) => prev.map((r) => {
      if (r.id !== id) return r;
      const next = { ...r, ...patch };
      if (patch.batchId !== undefined) {
        const hit = batchLookup.get(patch.batchId.trim().toLowerCase());
        if (hit) {
          next.bottleName = hit.bottleName || next.bottleName;
          next.packSize = hit.packSize || next.packSize;
          next.packType = hit.packType || next.packType;
          next.bottles = hit.bottles || next.bottles;
        }
      }
      const cartons = asNum(next.cartons);
      const packSize = asNum(next.packSize);
      const total = cartons * packSize;
      const ok = asNum(next.okQty);
      const rej = asNum(next.rejected);
      if (patch.okQty !== undefined || patch.rejected !== undefined || patch.cartons !== undefined || patch.packSize !== undefined || patch.batchId !== undefined) {
        if (total > 0) next.balance = String(Math.max(0, total - ok - rej));
      }
      return next;
    }));
  };
  const updateRfcRow = (id: string, patch: Partial<RfcRow>) => {
    setRfcRows((prev) => prev.map((r) => {
      if (r.id !== id) return r;
      const next = { ...r, ...patch };
      const cartons = asNum(next.cartons);
      const packSize = asNum(next.packSize);
      const total = cartons * packSize;
      const ok = asNum(next.okQty);
      const rej = asNum(next.rejected);
      if (patch.okQty !== undefined || patch.rejected !== undefined || patch.cartons !== undefined || patch.packSize !== undefined) {
        if (total > 0) next.balance = String(Math.max(0, total - ok - rej));
      }
      return next;
    }));
  };

  /** Merged SQC / QC HOLD / NUMBERING rows — the only rows the sheets render. */
  const sqcGroupsByMachine = useMemo(
    () => aggregateSqc(entries, bottleLookup),
    [entries, bottleLookup]
  );
  const qcGroups = useMemo(
    () => aggregateQcHolds(entries, bottleLookup),
    [entries, bottleLookup]
  );
  const numberingGroupsByMachine = useMemo(
    () => aggregateNumbering(numberingEntries, bottleLookup),
    [numberingEntries, bottleLookup]
  );
  const allDetailRows = useMemo(() => {
    const rows: ResortingDetailRow[] = [];
    for (const groups of sqcGroupsByMachine.values()) {
      for (const group of groups) rows.push(detailRowFromSqcGroup(group));
    }
    for (const group of qcGroups) rows.push(detailRowFromQcGroup(group));
    for (const groups of numberingGroupsByMachine.values()) {
      for (const group of groups) rows.push(detailRowFromNumberingGroup(group));
    }
    return rows;
  }, [sqcGroupsByMachine, qcGroups, numberingGroupsByMachine]);

  /** Exact key of one persisted depth, used to decide which rows Save sends. */
  const savedDepthKeys = useMemo(
    () => new Set(savedResortingLogs.map((rec) => `${rec.kind}|${rec.source_key}|${rec.depth}`)),
    [savedResortingLogs]
  );

  // Category lookup comes from the DB master so inline Reason badges keep their
  // category colours; the separate breakdown legend is intentionally removed.
  const defectCategoryByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of defectGroups) {
      for (const name of group.items) map.set(name.toLowerCase(), group.group);
    }
    return map;
  }, [defectGroups]);

  /**
   * Hydrate all resorting state from PostgreSQL after a fetch (mount / Refresh).
   * Later detail-row changes only ensure every merged row still has a working
   * batch, so in-flight edits are never thrown away.
   */
  useEffect(() => {
    if (loading || loadError || !allDataLoaded) return;

    const isFreshHydration = resortingHydrationToken !== hydratedTokenRef.current;
    if (!isFreshHydration) {
      setResortingBatches((prev) => {
        const bySourceKey = new Map(prev.map((batch) => [`${batch.kind}|${batch.sourceKey}`, batch]));
        let changed = false;
        for (const detail of allDetailRows) {
          const key = `${detail.kind}|${detail.sourceKey}`;
          if (!bySourceKey.has(key)) {
            bySourceKey.set(key, makeDetailBatch(detail));
            changed = true;
          }
        }
        return changed ? [...bySourceKey.values()] : prev;
      });
      return;
    }
    hydratedTokenRef.current = resortingHydrationToken;

    const parentByKey = new Map<string, ResortingLogRecord>();
    const childProgress: Record<string, ChildProgressState> = {};
    const dates: Record<string, string> = {};
    for (const rec of savedResortingLogs) {
      const uiId = rec.depth === 0 ? rec.source_key : `${rec.source_key}#${rec.depth}`;
      dates[uiId] = rec.resorting_date;
      if (rec.depth === 0) {
        parentByKey.set(`${rec.kind}|${rec.source_key}`, rec);
      } else {
        childProgress[uiId] = { okQty: rec.ok_qty, rejected: rec.rejected };
      }
    }
    setChildProgressById(childProgress);
    setResortingDateByUiId(dates);

    const batches: ResortingBatch[] = allDetailRows.map((detail) => {
      const saved = parentByKey.get(`${detail.kind}|${detail.sourceKey}`);
      return makeDetailBatch(detail, saved?.ok_qty ?? 0, saved?.rejected ?? 0);
    });
    setResortingBatches(batches);
    setHydratedReportToken(resortingHydrationToken);
  }, [
    allDataLoaded,
    allDetailRows,
    loading,
    loadError,
    resortingHydrationToken,
    savedResortingLogs,
  ]);

  // Every sheet shows all machines; rows are narrowed by the filter bar.
  const allMachines = useMemo(() => [...MACHINE_NUMBERS] as MachineNo[], []);

  // Inline detail inputs and the resorting logs share the same saved batches.
  const reportBatchBySourceKey = useMemo(
    () => new Map(resortingBatches.map((batch) => [batch.sourceKey, batch])),
    [resortingBatches]
  );
  /** All progress values are pack counts, capped against the row's Packs. */
  const reportProgressFor = (sourceKey: string, holdPacks: number) => {
    const entry = reportBatchBySourceKey.get(sourceKey)?.entries[0];
    const okQty = Math.min(Math.max(0, entry?.okQty ?? 0), Math.max(0, holdPacks));
    const rejected = Math.min(
      Math.max(0, entry?.rejected ?? 0),
      Math.max(0, holdPacks - okQty)
    );
    return { okQty, rejected, balance: Math.max(0, holdPacks - okQty - rejected) };
  };

  /** Same pack-based clamp as the report rows, applied to continuation rows. */
  const childProgressFor = (uiId: string, holdPacks: number): ProgressSnapshot => {
    const saved = childProgressById[uiId];
    const okQty = Math.min(Math.max(0, saved?.okQty ?? 0), Math.max(0, holdPacks));
    const rejected = Math.min(
      Math.max(0, saved?.rejected ?? 0),
      Math.max(0, holdPacks - okQty)
    );
    return { okQty, rejected, balance: Math.max(0, holdPacks - okQty - rejected) };
  };

  /**
   * Live status: decided by the LAST continuation row. Used for display/totals.
   */
  const finalBalanceFor = (row: ResortingDetailRow): number => {
    if (row.packs <= 0) return 0;
    const parent = reportProgressFor(row.sourceKey, row.packs);
    let balance = parent.balance;
    let progress = parent.okQty + parent.rejected;
    let depth = 0;
    while (balance > 0 && progress > 0) {
      depth += 1;
      const child = childProgressFor(`${row.sourceKey}#${depth}`, balance);
      balance = child.balance;
      progress = child.okQty + child.rejected;
    }
    return balance;
  };

  /**
   * Saved/persisted status from the last successful load/save. Pending/Completed
   * tab filtering uses this so rows don't jump tabs during editing; they move
   * only after Save persists a final balance of 0.
   */
  const savedFinalBalanceFor = (row: ResortingDetailRow): number => {
    if (row.packs <= 0) return 0;
    const byDepth = new Map<number, ResortingLogRecord>();
    for (const rec of savedResortingLogs) {
      if (rec.kind === row.kind && rec.source_key === row.sourceKey) byDepth.set(rec.depth, rec);
    }
    const parent = byDepth.get(0);
    if (!parent) return row.packs;
    let balance = Math.max(0, parent.opening_packs - parent.ok_qty - parent.rejected);
    let progress = parent.ok_qty + parent.rejected;
    let depth = 0;
    while (balance > 0 && progress > 0) {
      depth += 1;
      const child = byDepth.get(depth);
      if (!child) break;
      balance = Math.max(0, child.opening_packs - child.ok_qty - child.rejected);
      progress = child.ok_qty + child.rejected;
    }
    return balance;
  };

  /**
   * Every resorting-session date belonging to one base record: the primary row
   * plus every linked continuation (`↳`) row. Child sessions without an
   * explicit date use the same today fallback the table renders for them.
   */
  const resortingSessionDatesBySourceKey = useMemo(() => {
    const map = new Map<string, string[]>();
    const add = (uiId: string, date: string | undefined) => {
      const child = /^(.*)#(\d+)$/.exec(uiId);
      const baseKey = child ? child[1] : uiId;
      const value = date || (child ? todayIsoDate() : '');
      if (!value) return;
      const list = map.get(baseKey) ?? [];
      list.push(value);
      map.set(baseKey, list);
    };
    for (const [uiId, date] of Object.entries(resortingDateByUiId)) add(uiId, date);
    for (const uiId of Object.keys(childProgressById)) {
      if (uiId in resortingDateByUiId) continue;
      add(uiId, undefined);
    }
    return map;
  }, [childProgressById, resortingDateByUiId]);

  /**
   * Completed rows match when ANY resorting session date — the primary row or
   * a `↳` continuation — falls inside the From/To range. The whole record is
   * then kept so the parent and all of its child sessions render intact.
   */
  const reportMatchesResortingRange = (row: ResortingDetailRow): boolean => {
    if (!fromDate && !toDate) return true;
    const parentDate = resortingDateByUiId[row.sourceKey] || row.productionDate;
    if (matchesDateRange(parentDate, fromDate, toDate)) return true;
    const sessionDates = resortingSessionDatesBySourceKey.get(row.sourceKey);
    if (!sessionDates) return false;
    return sessionDates.some((date) => matchesDateRange(date, fromDate, toDate));
  };

  /**
   * Builds the visible rows for one matrix. A row with partial progress and a
   * positive Balance spawns one linked continuation row for the remainder; the
   * same rule repeats recursively for each child. Totals sum original Qty once
   * per base row, all OK / Rejected entries, and only the final leaf Balance.
   */
  const buildReportView = (baseRows: ResortingDetailRow[]): {
    rows: DisplayDetailRow[];
    totals: KindTotals;
  } => {
    const rows: DisplayDetailRow[] = [];
    const totals: KindTotals = { qty: 0, ok: 0, rejected: 0, balance: 0 };

    for (const base of baseRows) {
      const parentProgress = reportProgressFor(base.sourceKey, base.packs);
      rows.push({
        ...base,
        uiId: base.sourceKey,
        baseSourceKey: base.sourceKey,
        isChild: false,
        depth: 0,
      });
      totals.qty += base.qty;
      totals.ok += parentProgress.okQty;
      totals.rejected += parentProgress.rejected;

      let balance = parentProgress.balance;
      let okQty = parentProgress.okQty;
      let rejected = parentProgress.rejected;
      let depth = 0;

      while (balance > 0 && okQty + rejected > 0) {
        depth += 1;
        const uiId = `${base.sourceKey}#${depth}`;
        const childProgress = childProgressFor(uiId, balance);
        const childPacks = balance;
        rows.push({
          ...base,
          key: uiId,
          sourceKey: uiId,
          uiId,
          baseSourceKey: base.sourceKey,
          isChild: true,
          depth,
          packs: childPacks,
          qty: childPacks * base.pcsPerPack,
        });
        totals.ok += childProgress.okQty;
        totals.rejected += childProgress.rejected;
        balance = childProgress.balance;
        okQty = childProgress.okQty;
        rejected = childProgress.rejected;
      }
      totals.balance += balance;
    }
    return { rows, totals };
  };

  /** Case-insensitive Bottle Name / Job ID substring match for both tabs. */
  const matchesRowSearch = (bottleName: string, jobId: string): boolean => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return bottleName.toLowerCase().includes(q) || asText(jobId).toLowerCase().includes(q);
  };

  /** Excel exports the same merged detail rows as the sheet, status-filtered.
   *  Pending/Completed is based on the last saved state so rows stay visible in
   *  Pending while being edited, and move only after Save persists them. */
  const sqcReportRows = useMemo(
    () => allDetailRows.filter((row) =>
      row.kind === 'sqc' &&
      (statusFilter !== 'completed' || reportMatchesResortingRange(row)) &&
      matchesStatus(savedFinalBalanceFor(row), statusFilter) &&
      matchesRowSearch(row.bottleName, row.jobId)
    ),
    [allDetailRows, savedResortingLogs, statusFilter, fromDate, toDate, resortingDateByUiId, resortingSessionDatesBySourceKey, searchQuery]
  );
  const qcReportRows = useMemo(
    () => allDetailRows.filter((row) =>
      row.kind === 'qc' &&
      (statusFilter !== 'completed' || reportMatchesResortingRange(row)) &&
      matchesStatus(savedFinalBalanceFor(row), statusFilter) &&
      matchesRowSearch(row.bottleName, row.jobId)
    ),
    [allDetailRows, savedResortingLogs, statusFilter, fromDate, toDate, resortingDateByUiId, resortingSessionDatesBySourceKey, searchQuery]
  );
  const numberingReportRows = useMemo(
    () => allDetailRows.filter((row) =>
      row.kind === 'numbering' &&
      (statusFilter !== 'completed' || reportMatchesResortingRange(row)) &&
      matchesStatus(savedFinalBalanceFor(row), statusFilter) &&
      matchesRowSearch(row.bottleName, row.jobId)
    ),
    [allDetailRows, savedResortingLogs, statusFilter, fromDate, toDate, resortingDateByUiId, resortingSessionDatesBySourceKey, searchQuery]
  );

  // ── Completed pagination (50 parent entries per page) ───────────────────
  // Input sheets are flat, but they must follow the same completed search,
  // date range and 50-row page limit as the report sheets.
  const pdiVisibleRows = pdiRows.filter((r) =>
    r.status === statusFilter &&
    (statusFilter !== 'completed' ||
      (matchesDateRange(r.resortingDate, fromDate, toDate) && matchesRowSearch(r.bottleName, r.batchId)))
  );
  const packingConversionVisibleRows = packingConversionRows.filter((r) =>
    r.status === statusFilter &&
    (statusFilter !== 'completed' ||
      (matchesDateRange(r.date, fromDate, toDate) && matchesRowSearch(r.bottleName, r.batchId)))
  );
  const repackingVisibleRows = repackingRows.filter((r) =>
    r.status === statusFilter &&
    (statusFilter !== 'completed' ||
      (matchesDateRange(r.resortingDate, fromDate, toDate) && matchesRowSearch(r.bottleName, r.batchId)))
  );
  const rfcVisibleRows = rfcRows.filter((r) =>
    r.status === statusFilter &&
    (statusFilter !== 'completed' ||
      (matchesDateRange(r.resortingDate, fromDate, toDate) && matchesRowSearch(r.bottleName, r.batchId)))
  );

  const activeEntryCount = selectedLog.kind === 'sqc'
    ? sqcReportRows.length
    : selectedLog.kind === 'qc'
      ? qcReportRows.length
      : selectedLog.kind === 'numbering'
        ? numberingReportRows.length
        : selectedLog.kind === 'pdi'
          ? pdiVisibleRows.length
          : selectedLog.kind === 'packingConversion'
            ? packingConversionVisibleRows.length
            : selectedLog.kind === 'repacking'
              ? repackingVisibleRows.length
              : rfcVisibleRows.length;
  const completedTotalPages = Math.max(1, Math.ceil(activeEntryCount / COMPLETED_PAGE_SIZE));
  const activeCompletedPage = Math.min(Math.max(1, completedPage), completedTotalPages);
  const completedPageStart = (activeCompletedPage - 1) * COMPLETED_PAGE_SIZE;
  const completedPageEnd = Math.min(completedPageStart + COMPLETED_PAGE_SIZE, activeEntryCount);
  /** Slice before rendering so only 50 parent records mount at a time. */
  const pageRows = <T,>(rows: T[]): T[] =>
    statusFilter === 'completed'
      ? rows.slice(completedPageStart, completedPageStart + COMPLETED_PAGE_SIZE)
      : rows;
  const completedPageNumbers = useMemo(() => {
    if (completedTotalPages <= 7) {
      return Array.from({ length: completedTotalPages }, (_, i) => i + 1) as (number | 'ellipsis')[];
    }
    const candidates = new Set<number>([
      1,
      completedTotalPages,
      activeCompletedPage,
      activeCompletedPage - 1,
      activeCompletedPage + 1,
    ]);
    const sorted = [...candidates]
      .filter((page) => page >= 1 && page <= completedTotalPages)
      .sort((a, b) => a - b);
    const items: (number | 'ellipsis')[] = [];
    sorted.forEach((page, index) => {
      if (index > 0 && page - sorted[index - 1] > 1) items.push('ellipsis');
      items.push(page);
    });
    return items;
  }, [activeCompletedPage, completedTotalPages]);

  const pdiPageRows = pageRows(pdiVisibleRows);
  const packingConversionPageRows = pageRows(packingConversionVisibleRows);
  const repackingPageRows = pageRows(repackingVisibleRows);
  const rfcPageRows = pageRows(rfcVisibleRows);

  // The active tab's filtered base rows. Pending keeps all rows; Completed
  // renders only the current 50 parents (children are built per parent).
  const sqcDetailRows = pageRows(sqcReportRows);
  const qcDetailRows = pageRows(qcReportRows);
  const numberingDetailRows = pageRows(numberingReportRows);

  // What the sheet actually renders: base rows plus their linked continuations.
  // The view totals are authoritative: Qty counts once per base (depth 0),
  // OK / Rejected sum every depth, and Balance uses only the final leaf.
  const sqcView = buildReportView(sqcDetailRows);
  const qcView = buildReportView(qcDetailRows);
  const numberingView = buildReportView(numberingDetailRows);

  const detailTotalsByKind: Record<ResortingKind, KindTotals> = {
    sqc: sqcView.totals,
    qc: qcView.totals,
    numbering: numberingView.totals,
  };

  const displayProgressFor = (row: DisplayDetailRow, holdPacks: number): ProgressSnapshot =>
    row.isChild
      ? childProgressFor(row.uiId, holdPacks)
      : reportProgressFor(row.sourceKey, holdPacks);

  /** Clamp one progress pair to its opening pack count (never negative). */
  const clampPair = (okQty: number, rejected: number, holdPacks: number) => {
    const ok = Math.min(Math.max(0, okQty), Math.max(0, holdPacks));
    const rej = Math.min(Math.max(0, rejected), Math.max(0, holdPacks - ok));
    return { okQty: ok, rejected: rej };
  };

  /**
   * After a depth is edited its new balance becomes the next depth's opening
   * packs. Clamp every later continuation row down the chain and drop rows that
   * no longer fit, so ok_qty + rejected <= opening_packs always holds.
   */
  const cascadeChildProgress = (sourceKey: string, fromDepth: number, openingPacks: number) => {
    setChildProgressById((prev) => {
      const prefix = `${sourceKey}#`;
      let maxDepth = fromDepth - 1;
      for (const key of Object.keys(prev)) {
        if (!key.startsWith(prefix)) continue;
        const suffix = key.slice(prefix.length);
        if (/^\d+$/.test(suffix)) maxDepth = Math.max(maxDepth, Number(suffix));
      }
      let next = prev;
      let balance = Math.max(0, openingPacks);
      for (let depth = fromDepth; depth <= maxDepth; depth += 1) {
        if (next === prev) next = { ...prev };
        const uiId = `${sourceKey}#${depth}`;
        const clamped = clampPair(next[uiId]?.okQty ?? 0, next[uiId]?.rejected ?? 0, balance);
        if (balance <= 0 || (clamped.okQty === 0 && clamped.rejected === 0)) {
          // No valid continuation from here: drop this depth and every deeper one.
          for (let deeper = depth; deeper <= maxDepth; deeper += 1) {
            delete next[`${sourceKey}#${deeper}`];
          }
          break;
        }
        next[uiId] = clamped;
        balance -= clamped.okQty + clamped.rejected;
      }
      return next;
    });
  };

  const handleDisplayProgressChange = (
    row: DisplayDetailRow,
    field: 'okQty' | 'rejected',
    value: string
  ) => {
    if (!canEdit) return;
    if (row.isChild) {
      const current = childProgressFor(row.uiId, row.packs);
      const requestedOk = field === 'okQty' ? Math.max(0, asNum(value)) : current.okQty;
      const requestedRejected = field === 'rejected' ? Math.max(0, asNum(value)) : current.rejected;
      const clamped = clampPair(requestedOk, requestedRejected, row.packs);
      if (requestedOk !== clamped.okQty || requestedRejected !== clamped.rejected) {
        toast.error(`OK Qty + Rejected cannot exceed the pack count of ${row.packs}.`, { duration: 1800 });
      }
      setChildProgressById((prev) => ({
        ...prev,
        [row.uiId]: { okQty: clamped.okQty, rejected: clamped.rejected },
      }));
      markKindDirty(row.kind);
      cascadeChildProgress(
        row.baseSourceKey,
        row.depth + 1,
        row.packs - clamped.okQty - clamped.rejected
      );
      return;
    }
    const current = reportProgressFor(row.sourceKey, row.packs);
    const requestedOk = field === 'okQty' ? Math.max(0, asNum(value)) : current.okQty;
    const requestedRejected = field === 'rejected' ? Math.max(0, asNum(value)) : current.rejected;
    const clamped = clampPair(requestedOk, requestedRejected, row.packs);
    if (requestedOk !== clamped.okQty || requestedRejected !== clamped.rejected) {
      toast.error(`OK Qty + Rejected cannot exceed the pack count of ${row.packs}.`, { duration: 1800 });
    }
    updateReportProgress(
      row.kind, row.sourceKey, row.productionDate, row.bottleName,
      row.lotNo, row.packs, field, String(clamped[field])
    );
    markKindDirty(row.kind);
    cascadeChildProgress(
      row.baseSourceKey,
      1,
      row.packs - clamped.okQty - clamped.rejected
    );
  };

  /** Opens (or closes) the frameless calendar seeded from the clicked date. */
  const toggleResortingDate = (uiId: string, seedIso: string) => {
    if (!canEdit) return;
    setDateDraft(draftFromIso(seedIso));
    setOpenDateUiId((prev) => (prev === uiId ? null : uiId));
  };

  const closeDatePicker = () => setOpenDateUiId(null);

  const commitResortingDate = () => {
    if (!canEdit || !openDateUiId || !dateDraft) return;
    setResortingDateByUiId((prev) => ({
      ...prev,
      [openDateUiId]: isoFromDraft(dateDraft),
    }));
    markKindDirty(kindFromUiId(openDateUiId));
    setOpenDateUiId(null);
  };

  const pickResortingDate = (day: number) => {
    if (!canEdit || !openDateUiId || !dateDraft) return;
    setResortingDateByUiId((prev) => ({
      ...prev,
      [openDateUiId]: isoFromDraft({ ...dateDraft, day }),
    }));
    markKindDirty(kindFromUiId(openDateUiId));
    setOpenDateUiId(null);
  };

  const clearResortingDate = (uiId: string) => {
    if (!canEdit) return;
    setResortingDateByUiId((prev) => {
      const next = { ...prev };
      delete next[uiId];
      return next;
    });
    markKindDirty(kindFromUiId(uiId));
    setOpenDateUiId((prev) => (prev === uiId ? null : prev));
  };

  const datePickerProps = {
    resortingDateFor: (uiId: string) => resortingDateByUiId[uiId] || '',
    datePickerOpenFor: (uiId: string) => openDateUiId === uiId,
    onToggleDatePicker: toggleResortingDate,
    onClearResortingDate: clearResortingDate,
    dateDraft,
    onDateDraftChange: setDateDraft,
    onPickResortingDate: pickResortingDate,
    onCommitResortingDate: commitResortingDate,
    onCloseDatePicker: closeDatePicker,
  };

  const sqcRowCount = sqcReportRows.length;
  const qcRowCount = qcReportRows.length;
  const numberingRowCount = numberingReportRows.length;

  /** Print CSS hides the toolbar and captions, leaving only the active grid. */
  const handlePrint = () => window.print();

  const updateReportProgress = (
    kind: ResortingKind,
    sourceKey: string,
    originDate: string,
    bottleName: string,
    lotNo: string,
    initialHold: number,
    field: 'okQty' | 'rejected',
    value: string
  ) => {
    if (!canEdit) return;
    const existing = reportBatchBySourceKey.get(sourceKey);
    const current = existing?.entries[0];
    const nextOk = field === 'okQty' ? Math.max(0, asNum(value)) : current?.okQty ?? 0;
    const nextRejected = field === 'rejected' ? Math.max(0, asNum(value)) : current?.rejected ?? 0;
    const hold = initialHold;
    if (nextOk + nextRejected > hold) {
      toast.error(`OK Qty + Rejected cannot exceed the pack count of ${hold}.`, { duration: 1800 });
      return;
    }
    setResortingBatches((prev) => {
      const batch = prev.find((item) => item.sourceKey === sourceKey);
      if (batch) {
        return prev.map((item) =>
          item.id === batch.id ? setBatchProgress(item, hold, nextOk, nextRejected) : item
        );
      }
      const start = originDate || '';
      // The merged source key carries the stable display identity; job_id and
      // entry ids are intentionally absent so progress follows the visible row.
      const inferred = legacyBatchFields(sourceKey);
      return [...prev, {
        id: logId('batch'),
        kind,
        sourceKey,
        jobId: '',
        originDate: start,
        machineNo: inferred.machineNo,
        bottleName,
        lotNo: lotNo || inferred.lotNo,
        shift: inferred.shift,
        initialHold,
        entries: [{
          id: logId('entry'), date: start, okQty: nextOk, rejected: nextRejected,
        }],
      }];
    });
  };

  const handleRefresh = () => {
    setOpenDateUiId(null);
    setDirtyKinds(new Set());
    // Refresh adopts the current input-sheet values as the clean baseline, so
    // the unsaved badge clears without discarding any locally entered rows.
    setInputBaselines({
      pdi: JSON.stringify(pdiRows),
      packingConversion: JSON.stringify(packingConversionRows),
      repacking: JSON.stringify(repackingRows),
      rfc: JSON.stringify(rfcRows),
    });
    setRefreshKey((key) => key + 1);
  };

  /**
   * Every depth row of one sheet that is either already saved or actively
   * edited. This deliberately ignores the Pending / Completed status filter:
   * changing the filter must never hide (and therefore drop) an unsaved edit.
   * Parent rows default to their production date; continuation rows default to
   * today until the user picks another date.
   */
  const buildSaveItems = (kind: ResortingKind): ResortingLogSaveItem[] => {
    const view = buildReportView(allDetailRows.filter((row) => row.kind === kind));
    const items: ResortingLogSaveItem[] = [];
    for (const row of view.rows) {
      const progress = row.isChild
        ? childProgressFor(row.uiId, row.packs)
        : reportProgressFor(row.sourceKey, row.packs);
      const hasSavedRow = savedDepthKeys.has(`${kind}|${row.baseSourceKey}|${row.depth}`);
      const hasDate = !!resortingDateByUiId[row.uiId];
      const hasProgress = progress.okQty > 0 || progress.rejected > 0;
      // Untouched depth-0 rows stay out of the payload; a row that already has
      // a DB record must be sent so the backend can clean up its children.
      if (!row.isChild && !hasSavedRow && !hasProgress && !hasDate) continue;
      const fallbackDate = row.isChild ? todayIsoDate() : row.productionDate;
      items.push({
        source_key: row.baseSourceKey,
        depth: row.depth,
        resorting_date: resortingDateByUiId[row.uiId] || fallbackDate,
        opening_packs: Math.max(0, row.packs),
        ok_qty: progress.okQty,
        rejected: progress.rejected,
        remarks: row.notes || null,
      });
    }
    return items;
  };

  const handleSave = async () => {
    if (!canEdit || saving) return;
    if (!showResortingReport) {
      const kind = selectedLog.kind;
      if (kind === 'pdi') {
        const next = pdiRows.map((r) => r.checked ? { ...r, status: 'completed' as const, checked: false } : r);
        setPdiRows(next);
        setInputBaselines((prev) => ({ ...prev, pdi: JSON.stringify(next) }));
      } else if (kind === 'packingConversion') {
        const next = packingConversionRows.map((r) => r.checked ? { ...r, status: 'completed' as const, checked: false } : r);
        setPackingConversionRows(next);
        setInputBaselines((prev) => ({ ...prev, packingConversion: JSON.stringify(next) }));
      } else if (kind === 'repacking') {
        const next = repackingRows.map((r) => r.checked ? { ...r, status: 'completed' as const, checked: false } : r);
        setRepackingRows(next);
        setInputBaselines((prev) => ({ ...prev, repacking: JSON.stringify(next) }));
      } else if (kind === 'rfc') {
        const next = rfcRows.map((r) => r.checked ? { ...r, status: 'completed' as const, checked: false } : r);
        setRfcRows(next);
        setInputBaselines((prev) => ({ ...prev, rfc: JSON.stringify(next) }));
      }
      toast.success('Changes saved successfully!', { duration: 2500 });
      return;
    }
    // Dirty sheets are all saved together; otherwise the active sheet is saved.
    const kinds: ResortingKind[] = dirtyKinds.size > 0
      ? (['sqc', 'qc', 'numbering'] as const).filter((kind) => dirtyKinds.has(kind))
      : (isResortingKind(selectedLog.kind) ? [selectedLog.kind] : ['sqc']);
    setSaving(true);
    try {
      const savedKinds = new Set<ResortingKind>();
      const savedRecords: ResortingLogRecord[] = [];
      for (const kind of kinds) {
        const records = await repackingRepository.saveResortingLogs(kind, buildSaveItems(kind));
        savedKinds.add(kind);
        savedRecords.push(...records);
      }

      setSavedResortingLogs((prev) => [
        ...prev.filter((rec) => !savedKinds.has(rec.kind)),
        ...savedRecords,
      ]);
      // Replace the local dates and child progress of every saved sheet with
      // the exact rows PostgreSQL now stores.
      setResortingDateByUiId((prev) => {
        const next = { ...prev };
        for (const key of Object.keys(next)) {
          const kind = kindFromUiId(key);
          if (kind && savedKinds.has(kind)) delete next[key];
        }
        for (const rec of savedRecords) {
          const uiId = rec.depth === 0 ? rec.source_key : `${rec.source_key}#${rec.depth}`;
          next[uiId] = rec.resorting_date;
        }
        return next;
      });
      setChildProgressById((prev) => {
        const next = { ...prev };
        for (const key of Object.keys(next)) {
          const kind = kindFromUiId(key);
          if (kind && savedKinds.has(kind)) delete next[key];
        }
        for (const rec of savedRecords) {
          if (rec.depth === 0) continue;
          next[`${rec.source_key}#${rec.depth}`] = { okQty: rec.ok_qty, rejected: rec.rejected };
        }
        return next;
      });
      setResortingBatches((prev) => prev.map((batch) => {
        if (!savedKinds.has(batch.kind)) return batch;
        const parent = savedRecords.find((rec) =>
          rec.kind === batch.kind && rec.depth === 0 && rec.source_key === batch.sourceKey
        );
        return parent
          ? setBatchProgress(batch, parent.opening_packs, parent.ok_qty, parent.rejected)
          : batch;
      }));
      setDirtyKinds(new Set());
      toast.success('Changes saved successfully!', { duration: 2500 });
    } catch (err) {
      console.error('Failed to save resorting logs:', err);
      toast.error('Could not save the resorting logs. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleExport = async () => {
    if (exporting) return;
    if (!showResortingReport) {
      setExporting(true);
      try {
        const exceljsModule: any = await import('exceljs');
        const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;
        const workbook = new ExcelJS.Workbook();
        const kind = selectedLog.kind as 'pdi' | 'packingConversion' | 'repacking' | 'rfc';
        const titleMap = {
          pdi: 'PDI - Resorting Log',
          packingConversion: 'Packing Conversion - Resorting Log',
          repacking: 'Repacking - Resorting Log',
          rfc: 'RFC - Return from Cust. - Resorting Log',
        };
        const statusLabel = statusFilter === 'completed' ? 'Completed' : 'Pending';
        const exportedOn = `${todayDisplayDate()} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`;
        let columns: string[] = [];
        let rows: any[][] = [];
        if (kind === 'pdi') {
          columns = ['Date','Batch ID','Bottle Name','Pack Size','Pack Type','Cartons','Bottles','Resorting Date','OK Qty','Rejected','Balance','Remarks'];
          rows = pdiRows.filter((r) => r.status === statusFilter).filter((r) => statusFilter !== 'completed' || matchesDateRange(r.resortingDate, fromDate, toDate))
            .map((r) => [formatEntryDate(r.date), r.batchId, r.bottleName, r.packSize, r.packType, r.cartons, r.bottles, formatEntryDate(r.resortingDate), r.okQty, r.rejected, r.balance, r.remarks]);
        } else if (kind === 'packingConversion') {
          columns = ['Date','Batch ID','Bottle Name','Pack Size','Pack Type','Cartons','Bottles','Repack Size','Repack Type','Cartons','OK Qty','Rejected','Remark'];
          rows = packingConversionRows.filter((r) => r.status === statusFilter).filter((r) => statusFilter !== 'completed' || matchesDateRange(r.date, fromDate, toDate))
            .map((r) => [formatEntryDate(r.date), r.batchId, r.bottleName, r.packSize, r.packType, r.cartons, r.bottles, r.repackSize, r.repackType, r.repackCartons, r.okQty, r.rejected, r.remark]);
        } else if (kind === 'repacking') {
          columns = ['Date','Batch ID','Bottle Name','Pack Size','Pack Type','Cartons','Bottles','Resorting Date','OK Qty','Rejected','Balance','Remarks'];
          rows = repackingRows.filter((r) => r.status === statusFilter).filter((r) => statusFilter !== 'completed' || matchesDateRange(r.resortingDate, fromDate, toDate))
            .map((r) => [formatEntryDate(r.date), r.batchId, r.bottleName, r.packSize, r.packType, r.cartons, r.bottles, formatEntryDate(r.resortingDate), r.okQty, r.rejected, r.balance, r.remarks]);
        } else {
          columns = ['Date','Batch ID','Bottle Name','Pack Size','Pack Type','Cartons','Bottles','Resorting Date','OK Qty','Rejected','Balance','Remarks'];
          rows = rfcRows.filter((r) => r.status === statusFilter).filter((r) => statusFilter !== 'completed' || matchesDateRange(r.resortingDate, fromDate, toDate))
            .map((r) => [formatEntryDate(r.date), r.batchId, r.bottleName, r.packSize, r.packType, r.cartons, r.bottles, formatEntryDate(r.resortingDate), r.okQty, r.rejected, r.balance, r.remarks]);
        }
        const sheet = workbook.addWorksheet(kind.toUpperCase());
        sheet.mergeCells(1, 1, 1, columns.length);
        sheet.getCell(1,1).value = 'EMPIRE INDUSTRIES LIMITED — VITRUM GLASS';
        sheet.getCell(1,1).font = { bold: true, size: 17, name: 'Calibri' };
        sheet.getCell(1,1).alignment = { horizontal: 'center', vertical: 'middle' };
        sheet.getCell(1,1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
        sheet.getRow(1).height = 28;
        sheet.mergeCells(2,1,2,columns.length);
        sheet.getCell(2,1).value = `${titleMap[kind]} (${statusLabel})`;
        sheet.getCell(2,1).font = { bold: true, size: 13, color: { argb: 'FF1E3A8A' }, name: 'Calibri' };
        sheet.getCell(2,1).alignment = { horizontal: 'center', vertical: 'middle' };
        sheet.getRow(2).height = 22;
        sheet.mergeCells(3,1,3,columns.length);
        sheet.getCell(3,1).value = exportedOn;
        sheet.getCell(3,1).font = { bold: true, size: 10, color: { argb: 'FF334155' }, name: 'Calibri' };
        sheet.getCell(3,1).alignment = { horizontal: 'center', vertical: 'middle' };
        sheet.getRow(3).height = 18;
        sheet.addRow([]).height = 6;
        const headerRow = sheet.addRow(columns);
        headerRow.height = 24;
        headerRow.eachCell((cell: any) => { cell.font = { bold: true, size: 11, name: 'Calibri' }; cell.fill = { type:'pattern', pattern:'solid', fgColor:{argb:'FFD9E2F3'} }; cell.border = { top:{style:'thin'},left:{style:'thin'},bottom:{style:'thin'},right:{style:'thin'} }; cell.alignment = { horizontal:'center', vertical:'middle', wrapText:true }; });
        rows.forEach((r) => { const row = sheet.addRow(r); row.height = 20; row.eachCell((cell: any) => { cell.font = { bold: true, size: 10, name: 'Calibri' }; cell.border = { top:{style:'thin'},left:{style:'thin'},bottom:{style:'thin'},right:{style:'thin'} }; cell.alignment = { horizontal:'center', vertical:'middle', wrapText:true }; }); });
        sheet.columns = columns.map(() => ({ width: 14 }));
        sheet.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9, printTitlesRow: '5:5' };
        const buffer = await workbook.xlsx.writeBuffer();
        const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url;
        a.download = `Resorting_${kind.toUpperCase()}_${todayIsoDate().replace(/-/g,'')}.xlsx`; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      } catch (err) { console.error('Failed to export:', err); } finally { setExporting(false); }
      return;
    }
    setExporting(true);
    try {
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;
      const workbook = new ExcelJS.Workbook();
      // Export typography: readable, bold, print-friendly.
      const tableFont = { bold: true, size: 10, color: { argb: 'FF000000' }, name: 'Calibri' };
      const headerFont = { bold: true, size: 11, color: { argb: 'FF000000' }, name: 'Calibri' };
      const border = {
        top: { style: 'thin' }, left: { style: 'thin' },
        bottom: { style: 'thin' }, right: { style: 'thin' },
      };
      const headerFill = {
        type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD6E4FF' },
      };
      const separatorFill = {
        type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' },
      };
      const separatorBorder = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
      const styleData = (row: any, opts?: { height?: number }) => {
        if (opts?.height) row.height = opts.height;
        row.eachCell({ includeEmpty: true }, (cell: any) => {
          cell.font = { ...tableFont };
          cell.border = border;
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        });
      };
      const styleHeader = (row: any) => {
        row.height = 24;
        row.eachCell({ includeEmpty: true }, (cell: any) => {
          cell.font = { ...headerFont };
          cell.fill = headerFill;
          cell.border = border;
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        });
      };
      const excelText = (value: string | number | null | undefined): string =>
        value === null || value === undefined ? '' : String(value);
      const excelNumber = (value: number): number | '' => (value > 0 ? value : '');

      const activeKind: ResortingKind = isResortingKind(selectedLog.kind) ? selectedLog.kind : 'sqc';
      const activeLabel: Record<ResortingKind, string> = {
        sqc: 'SQC - Resorting Log',
        qc: 'QC Hold - Resorting Log',
        numbering: 'Numbering - Resorting Log',
      };
      const exportedOn = `${todayDisplayDate()} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`;

      // Numbering export: include ALL Pending + Completed filtered by active date range.
      const isNumberingCombined = activeKind === 'numbering';
      const numberingPendingRows = isNumberingCombined
        ? buildReportView(allDetailRows.filter((row) => row.kind === 'numbering' && savedFinalBalanceFor(row) > 0))
        : null;
      const numberingCompletedRows = isNumberingCombined
        ? buildReportView(allDetailRows.filter((row) =>
            row.kind === 'numbering'
            && savedFinalBalanceFor(row) === 0
            && reportMatchesResortingRange(row)
          ))
        : null;

      const sheetMeta: Record<Exclude<ResortingKind, 'numbering'>, {
        sheet: string;
        file: string;
        rows: DisplayDetailRow[];
        totals: KindTotals;
      }> = {
        sqc: { sheet: 'SQC', file: 'SQC', rows: sqcView.rows, totals: sqcView.totals },
        qc: { sheet: 'QC HOLD', file: 'QC_HOLD', rows: qcView.rows, totals: qcView.totals },
      };

      const exportColumns = activeKind === 'numbering' ? NUMBERING_TABLE_COLUMNS : DETAIL_TABLE_COLUMNS;
      const columnCount = exportColumns.length;
      const showLot = activeKind !== 'numbering';
      const sheetName = activeKind === 'numbering' ? 'NUMBERING' : sheetMeta[activeKind].sheet;
      const fileName = activeKind === 'numbering' ? 'NUMBERING' : sheetMeta[activeKind].file;
      const sheet = workbook.addWorksheet(sheetName);

      const reportStatusLabel = isNumberingCombined
        ? 'Pending & Completed'
        : (statusFilter === 'completed' ? 'Completed' : 'Pending');

      // Structured report header above the table.
      sheet.mergeCells(1, 1, 1, columnCount);
      const companyCell = sheet.getCell(1, 1);
      companyCell.value = 'EMPIRE INDUSTRIES LIMITED — VITRUM GLASS';
      companyCell.font = { bold: true, size: 17, color: { argb: 'FF0F172A' }, name: 'Calibri' };
      companyCell.alignment = { horizontal: 'center', vertical: 'middle' };
      companyCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
      sheet.getRow(1).height = 28;

      sheet.mergeCells(2, 1, 2, columnCount);
      const reportTitleCell = sheet.getCell(2, 1);
      reportTitleCell.value = `${activeLabel[activeKind]} (${reportStatusLabel})`;
      reportTitleCell.font = { bold: true, size: 13, color: { argb: 'FF1E3A8A' }, name: 'Calibri' };
      reportTitleCell.alignment = { horizontal: 'center', vertical: 'middle' };
      sheet.getRow(2).height = 22;

      sheet.mergeCells(3, 1, 3, columnCount);
      const metaCell = sheet.getCell(3, 1);
      metaCell.value = exportedOn;
      metaCell.font = { bold: true, size: 10, color: { argb: 'FF334155' }, name: 'Calibri' };
      metaCell.alignment = { horizontal: 'center', vertical: 'middle' };
      metaCell.border = border;
      metaCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      sheet.getRow(3).height = 18;
      for (let col = 1; col <= columnCount; col += 1) {
        const cell = sheet.getCell(3, col);
        cell.border = border;
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }

      sheet.addRow([]); // spacer
      sheet.getRow(4).height = 6;

      const writeSection = (sectionLabel: string | null, rows: DisplayDetailRow[], totals: KindTotals) => {
        if (sectionLabel) {
          const sectionRowNum = sheet.rowCount + 1;
          sheet.mergeCells(sectionRowNum, 1, sectionRowNum, columnCount);
          const sectionCell = sheet.getCell(sectionRowNum, 1);
          sectionCell.value = sectionLabel;
          sectionCell.font = { bold: true, size: 11, color: { argb: 'FF1E3A8A' }, name: 'Calibri' };
          sectionCell.alignment = { horizontal: 'left', vertical: 'middle' };
          sectionCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDBEAFE' } };
          sectionCell.border = border;
          sheet.getRow(sectionRowNum).height = 20;
        }

        styleHeader(sheet.addRow(exportColumns.map((column) => column.label)));
        sheet.getRow(sheet.rowCount).height = 24;

        for (const machineNo of allMachines) {
          const machineRows = rows.filter((row) => row.machineNo === machineNo);
          if (machineRows.length === 0) continue;
          machineRows.forEach((row) => {
            const isActive = row.packs > 0;
            const progress = isActive
              ? displayProgressFor(row, row.packs)
              : { okQty: 0, rejected: 0, balance: 0 };
            const effectiveDate = resortingDateByUiId[row.uiId]
              || (row.isChild ? todayIsoDate() : row.productionDate);
            const data: (string | number)[] = [
              row.isChild ? '' : machineNo,
              row.isChild ? '' : bottleNameWithJobId(row),
              row.isChild ? '' : formatEntryDate(row.productionDate),
              !row.isChild && row.shift ? ROMAN_SHIFT[row.shift] || String(row.shift) : '',
            ];
            if (showLot) data.push(row.isChild ? '' : excelText(row.lotNo));
            data.push(
              !row.isChild && row.pcsPerPack > 0 ? row.pcsPerPack : '',
              row.isChild ? '' : excelText(row.packType),
              !row.isChild && row.packs > 0 ? row.packs : '',
              row.isChild ? '' : excelNumber(row.looseBottles),
              row.isChild ? '' : row.reason,
              row.isChild ? '' : row.cav,
              formatEntryDate(effectiveDate),
              isActive ? excelNumber(progress.okQty) : '',
              isActive ? excelNumber(progress.rejected) : '',
              isActive ? excelNumber(progress.balance) : '',
              row.notes
            );
            styleData(sheet.addRow(data), { height: 20 });
          });
          const spacer = sheet.addRow([]);
          spacer.height = 8;
          for (let col = 1; col <= columnCount; col += 1) {
            spacer.getCell(col).fill = separatorFill;
            spacer.getCell(col).border = separatorBorder;
          }
        }

        const totalData: (string | number)[] = ['', '', '', sectionLabel ? `Total (${sectionLabel})` : 'Total'];
        for (let i = 0; i < (showLot ? 4 : 3); i += 1) totalData.push('');
        totalData.push(
          excelNumber(totals.qty),
          '', '', '',
          excelNumber(totals.ok),
          excelNumber(totals.rejected),
          excelNumber(totals.balance),
          ''
        );
        const totalRow = sheet.addRow(totalData);
        totalRow.height = 22;
        totalRow.eachCell({ includeEmpty: true }, (cell: any) => {
          cell.font = { bold: true, size: 10, color: { argb: 'FF000000' }, name: 'Calibri' };
          cell.border = border;
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
        });
      };

      if (isNumberingCombined && numberingPendingRows && numberingCompletedRows) {
        writeSection('Pending', numberingPendingRows.rows, numberingPendingRows.totals);
        sheet.addRow([]).height = 6;
        writeSection('Completed', numberingCompletedRows.rows, numberingCompletedRows.totals);
      } else {
        const meta = sheetMeta[activeKind as Exclude<ResortingKind, 'numbering'>];
        writeSection(null, meta.rows, meta.totals);
      }

      if (activeKind === 'qc') {
        const noteRowNumber = sheet.rowCount + 1;
        sheet.mergeCells(noteRowNumber, 1, noteRowNumber, columnCount);
        const noteCell = sheet.getCell(noteRowNumber, 1);
        noteCell.value = 'Note : Amber colour of the bottle is within specification.';
        noteCell.font = { ...tableFont };
        noteCell.border = {
          top: { style: 'none' }, left: { style: 'thin' },
          bottom: { style: 'thin' }, right: { style: 'thin' },
        };
      }
      sheet.columns = exportColumns.map((column) => ({
        width: EXPORT_COLUMN_WIDTHS[column.label] ?? 10,
      }));
      // Repeat header (row 5, after company/title/meta/spacer) on every printed page.
      sheet.pageSetup = {
        orientation: 'landscape',
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        paperSize: 9,
        margins: { left: 0.2, right: 0.2, top: 0.35, bottom: 0.35, header: 0.1, footer: 0.1 },
        printTitlesRow: '5:5',
      };
      sheet.properties.pageSetUpPr = { fitToPage: true };
      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Resorting_${fileName}_${(selectedLog?.date || 'all').replace(/-/g, '')}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Failed to export resorting report:', err);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="prm-root">
      <style>{PRM_STYLES}</style>
      <Toaster position="bottom-right" richColors />

      {/* ── Top toolbar: category tabs + report actions ──────────────────── */}
      <div className="prm-toolbar">
        <div className="prm-category-tabs" role="group" aria-label="Resorting log category">
          {([
            ['sqc', 'SQC'],
            ['qc', 'QC - HOLD'],
            ['numbering', 'Numbering'],
            ['pdi', 'PDI'],
            ['repacking', 'Repacking'],
            ['packingConversion', 'Packing Conversion'],
            ['rfc', 'RFC - Return from Cust.'],
          ] as const).map(([kind, label]) => {
            const active = selectedLog?.kind === kind;
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedLog({ kind, date: '', bottleName: '' })}
                className={`prm-category-tab ${
                  active
                    ? 'bg-blue-600 text-white font-semibold shadow-sm border border-blue-600'
                    : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        <div className="prm-actions">
          <button
            className="prm-action-btn prm-action-btn--save"
            type="button"
            onClick={handleSave}
            disabled={!canEdit || saving}
          >
            <Save className={saving ? 'animate-pulse' : ''} /> {saving ? 'Saving…' : 'Save'}
          </button>
          <button
            className="prm-action-btn prm-action-btn--outline"
            type="button"
            onClick={handleRefresh}
            disabled={loading}
            title="Refresh report data"
            aria-label="Refresh report data"
          >
            <RefreshCw className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
          <button className="prm-action-btn prm-action-btn--primary" type="button" onClick={handleExport} disabled={exporting}>
            <Download /> {exporting ? 'Exporting…' : 'Export Excel'}
          </button>
          <button className="prm-action-btn prm-action-btn--outline" type="button" onClick={handlePrint}>
            <Printer /> Print PDF
          </button>
        </div>
      </div>

      {/* ── Full-width report/input sheet ────────────── */}
      <div className="prm-sheet">
        {(showResortingReport || selectedLog.kind === 'pdi' || selectedLog.kind === 'packingConversion' || selectedLog.kind === 'repacking' || selectedLog.kind === 'rfc') && (
        <>
        {/* ── Interactive report filters; hidden in print / PDF ─────────────── */}
        <div className="prm-filter-bar print:hidden mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 shadow-sm">
          <div className="inline-flex overflow-hidden rounded-md border border-slate-200 bg-white" role="group" aria-label="Resorting status">
            {([
              ['pending', 'Pending'],
              ['completed', 'Completed'],
            ] as const).map(([value, label]) => {
              const active = statusFilter === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleStatusFilterChange(value)}
                  className={`px-3 py-1.5 text-xs font-semibold transition-colors ${
                    active
                      ? 'bg-blue-600 text-white'
                      : 'bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {(showResortingReport || statusFilter === 'completed') && (
            <div className="relative ml-1 min-w-65 max-w-sm flex-1">
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by Bottle Name or Job ID..."
                aria-label="Search rows by Bottle Name or Job ID"
                className="h-8 w-full rounded-md border border-slate-300 bg-white py-1 pl-8 pr-8 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  title="Clear search"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                >
                  <X size={14} />
                </button>
              )}
            </div>
          )}

          {hasUnsavedChanges && (
            <span className="prm-unsaved-badge" role="status" aria-live="polite">
              <span className="prm-unsaved-dot" aria-hidden="true">●</span>
              Unsaved changes — click Save to apply
            </span>
          )}

          {statusFilter === 'completed' && (
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <span>From</span>
                <input
                  type="date"
                  aria-label="From Date"
                  value={fromDate}
                  onChange={(event) => setFromDate(event.target.value)}
                  className="h-8 rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </label>
              <span className="text-slate-400" aria-hidden="true">–</span>
              <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <span>To</span>
                <input
                  type="date"
                  aria-label="To Date"
                  value={toDate}
                  onChange={(event) => setToDate(event.target.value)}
                  className="h-8 rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </label>
              {(fromDate || toDate) && (
                <button
                  type="button"
                  title="Clear date filter"
                  aria-label="Clear date filter"
                  onClick={() => {
                    setFromDate('');
                    setToDate('');
                  }}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-500"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>

        {loading ? (
          <p className="prm-status">Loading saved NUMBERING / SQC / QC HOLD entries…</p>
        ) : loadError ? (
          <p className="prm-status prm-status--error">{loadError}</p>
        ) : sqcRowCount === 0 && qcRowCount === 0 && numberingRowCount === 0 ? (
          <p className="prm-status">No NUMBERING / SQC / QC HOLD entries match the selected filters.</p>
        ) : null}
        </>
        )}

        <div className="prm-report-left w-full min-w-0">
              {(() => {
                const activeKind = selectedLog.kind;
                const label: Record<CategoryKind, string> = {
                  sqc: 'SQC - Resorting Log',
                  qc: 'QC Hold - Resorting Log',
                  numbering: 'Numbering - Resorting Log',
                  pdi: 'PDI - Resorting Log',
                  packingConversion: 'Packing Conversion - Resorting Log',
                  repacking: 'Repacking - Resorting Log',
                  rfc: 'RFC - Return from Cust. - Resorting Log',
                };
                const statusLabel = activeKind === 'numbering'
                  ? 'Pending & Completed'
                  : (statusFilter === 'completed' ? 'Completed' : 'Pending');
                const exportedOn = `${todayDisplayDate()} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`;
                return (
                  <div className="prm-report-header hidden print:block mb-3 border border-slate-200 bg-white px-4 py-3">
                    <div className="prm-report-company text-center text-[18px] font-bold tracking-wide text-slate-900">
                      EMPIRE INDUSTRIES LIMITED — VITRUM GLASS
                    </div>
                    <div className="prm-report-title mt-1 text-center text-[14px] font-bold text-blue-900">
                      {label[activeKind]} ({statusLabel})
                    </div>
                    <div className="prm-report-meta mt-2 border-t border-slate-200 pt-2 text-center text-[11px] text-slate-700">
                      <span>{exportedOn}</span>
                    </div>
                  </div>
                );
              })()}
              {selectedLog?.kind === 'sqc' && (
                <DetailTable
                  kind="sqc"
                  matrixLabel="SQC"
                  rows={sqcView.rows}
                  totals={sqcView.totals}
                  allMachines={allMachines}
                  defectCategoryByName={defectCategoryByName}
                  canEdit={canEdit}
                  progressFor={displayProgressFor}
                  onProgressChange={handleDisplayProgressChange}
                  {...datePickerProps}
                  emptyMessage="No SQC records match the selected filters."
                  showTotal={statusFilter !== 'completed'}
                />
              )}
              {selectedLog?.kind === 'qc' && (
                <DetailTable
                  kind="qc"
                  matrixLabel="QC HOLD"
                  rows={qcView.rows}
                  totals={qcView.totals}
                  allMachines={allMachines}
                  defectCategoryByName={defectCategoryByName}
                  canEdit={canEdit}
                  progressFor={displayProgressFor}
                  onProgressChange={handleDisplayProgressChange}
                  {...datePickerProps}
                  emptyMessage="No QC HOLD records match the selected filters."
                  note="Note : Amber colour of the bottle is within specification."
                  showTotal={statusFilter !== 'completed'}
                />
              )}
              {selectedLog?.kind === 'numbering' && (
                <>
                  <div className="print:hidden">
                    <DetailTable
                      kind="numbering"
                      matrixLabel="NUMBERING"
                      rows={numberingView.rows}
                      totals={numberingView.totals}
                      allMachines={allMachines}
                      defectCategoryByName={defectCategoryByName}
                      canEdit={canEdit}
                      progressFor={displayProgressFor}
                      onProgressChange={handleDisplayProgressChange}
                      {...datePickerProps}
                      emptyMessage="No NUMBERING records match the selected filters."
                      showTotal={statusFilter !== 'completed'}
                    />
                  </div>
                  <div className="hidden print:block">
                    {(() => {
                      const pendingView = buildReportView(
                        allDetailRows.filter((row) => row.kind === 'numbering' && savedFinalBalanceFor(row) > 0)
                      );
                      const completedView = buildReportView(
                        allDetailRows.filter((row) =>
                          row.kind === 'numbering'
                          && savedFinalBalanceFor(row) === 0
                          && reportMatchesResortingRange(row)
                        )
                      );
                      return (
                        <>
                          <div className="mb-2 mt-1 text-[11px] font-bold text-blue-900">Pending</div>
                          <DetailTable
                            kind="numbering"
                            matrixLabel="NUMBERING - PENDING"
                            rows={pendingView.rows}
                            totals={pendingView.totals}
                            allMachines={allMachines}
                            defectCategoryByName={defectCategoryByName}
                            canEdit={false}
                            progressFor={displayProgressFor}
                            onProgressChange={handleDisplayProgressChange}
                            {...datePickerProps}
                            emptyMessage="No pending NUMBERING records."
                          />
                          <div className="mb-2 mt-4 text-[11px] font-bold text-blue-900">Completed</div>
                          <DetailTable
                            kind="numbering"
                            matrixLabel="NUMBERING - COMPLETED"
                            rows={completedView.rows}
                            totals={completedView.totals}
                            allMachines={allMachines}
                            defectCategoryByName={defectCategoryByName}
                            canEdit={false}
                            progressFor={displayProgressFor}
                            onProgressChange={handleDisplayProgressChange}
                            {...datePickerProps}
                            emptyMessage="No completed NUMBERING records match the selected date range."
                            showTotal={false}
                          />
                        </>
                      );
                    })()}
                  </div>
                </>
              )}

              {selectedLog?.kind === 'pdi' && (
                <div className="prm-report-left w-full min-w-0 overflow-x-auto">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-bold text-slate-800">PDI</div>
                    {statusFilter !== 'completed' && (
                      <button type="button" className="prm-action-btn prm-action-btn--outline" onClick={() => setPdiRows((p) => [...p, emptyPdiRow()])} disabled={!canEdit}>
                        <Plus size={14} /> Add Row
                      </button>
                    )}
                  </div>
                  <table
                    className="prm-grid prm-grid--sqc prm-input-sheet table-fixed w-full text-xs"
                    style={{ minWidth: inputSheetMinWidth(PDI_TABLE_COLUMNS) }}
                  >
                    <InputTableLayout prefix="pdi" columns={PDI_TABLE_COLUMNS} />
                    <tbody>
                      {pdiPageRows.map((row) => (
                        <tr key={row.id}>
                          <td className="prm-input-cell prm-input-check-cell"><input type="checkbox" checked={row.checked} onChange={(e) => updatePdiRow(row.id, { checked: e.target.checked })} disabled={!canEdit || row.status === 'completed'} /></td>
                          <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.date} onChange={(e) => updatePdiRow(row.id, { date: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.batchId} onChange={(e) => updatePdiRow(row.id, { batchId: e.target.value })} placeholder="Batch ID" /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottleName} onChange={(e) => updatePdiRow(row.id, { bottleName: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packSize} onChange={(e) => updatePdiRow(row.id, { packSize: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packType} onChange={(e) => updatePdiRow(row.id, { packType: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.cartons} onChange={(e) => updatePdiRow(row.id, { cartons: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottles} onChange={(e) => updatePdiRow(row.id, { bottles: e.target.value })} /></td>
                          <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.resortingDate} onChange={(e) => updatePdiRow(row.id, { resortingDate: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.okQty} onChange={(e) => updatePdiRow(row.id, { okQty: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.rejected} onChange={(e) => updatePdiRow(row.id, { rejected: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.balance} onChange={(e) => updatePdiRow(row.id, { balance: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.remarks} onChange={(e) => updatePdiRow(row.id, { remarks: e.target.value })} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {selectedLog?.kind === 'packingConversion' && (
                <div className="prm-report-left w-full min-w-0 overflow-x-auto">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-bold text-slate-800">Packing Conversion</div>
                    {statusFilter !== 'completed' && (
                      <button type="button" className="prm-action-btn prm-action-btn--outline" onClick={() => setPackingConversionRows((p) => [...p, emptyPackingConversionRow()])} disabled={!canEdit}>
                        <Plus size={14} /> Add Row
                      </button>
                    )}
                  </div>
                  <table
                    className="prm-grid prm-grid--sqc prm-input-sheet table-fixed w-full text-xs"
                    style={{ minWidth: inputSheetMinWidth(PACKING_CONVERSION_TABLE_COLUMNS) }}
                  >
                    <InputTableLayout prefix="packingConversion" columns={PACKING_CONVERSION_TABLE_COLUMNS} />
                    <tbody>
                      {packingConversionPageRows.map((row) => (
                        <tr key={row.id}>
                          <td className="prm-input-cell prm-input-check-cell"><input type="checkbox" checked={row.checked} onChange={(e) => updatePackingConversionRow(row.id, { checked: e.target.checked })} disabled={!canEdit || row.status === 'completed'} /></td>
                          <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.date} onChange={(e) => updatePackingConversionRow(row.id, { date: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.batchId} onChange={(e) => updatePackingConversionRow(row.id, { batchId: e.target.value })} placeholder="Batch ID" /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottleName} onChange={(e) => updatePackingConversionRow(row.id, { bottleName: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packSize} onChange={(e) => updatePackingConversionRow(row.id, { packSize: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packType} onChange={(e) => updatePackingConversionRow(row.id, { packType: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.cartons} onChange={(e) => updatePackingConversionRow(row.id, { cartons: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottles} onChange={(e) => updatePackingConversionRow(row.id, { bottles: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.repackSize} onChange={(e) => updatePackingConversionRow(row.id, { repackSize: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.repackType} onChange={(e) => updatePackingConversionRow(row.id, { repackType: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.repackCartons} onChange={(e) => updatePackingConversionRow(row.id, { repackCartons: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.okQty} onChange={(e) => updatePackingConversionRow(row.id, { okQty: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.rejected} onChange={(e) => updatePackingConversionRow(row.id, { rejected: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.remark} onChange={(e) => updatePackingConversionRow(row.id, { remark: e.target.value })} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {selectedLog?.kind === 'repacking' && (
                <div className="prm-report-left w-full min-w-0 overflow-x-auto">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-bold text-slate-800">Repacking</div>
                    {statusFilter !== 'completed' && (
                      <button type="button" className="prm-action-btn prm-action-btn--outline" onClick={() => setRepackingRows((p) => [...p, emptyRepackingRow()])} disabled={!canEdit}>
                        <Plus size={14} /> Add Row
                      </button>
                    )}
                  </div>
                  <table
                    className="prm-grid prm-grid--sqc prm-input-sheet table-fixed w-full text-xs"
                    style={{ minWidth: inputSheetMinWidth(REPACKING_TABLE_COLUMNS) }}
                  >
                    <InputTableLayout prefix="repacking" columns={REPACKING_TABLE_COLUMNS} />
                    <tbody>
                      {repackingPageRows.map((row) => (
                        <tr key={row.id}>
                          <td className="prm-input-cell prm-input-check-cell"><input type="checkbox" checked={row.checked} onChange={(e) => updateRepackingRow(row.id, { checked: e.target.checked })} disabled={!canEdit || row.status === 'completed'} /></td>
                          <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.date} onChange={(e) => updateRepackingRow(row.id, { date: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.batchId} onChange={(e) => updateRepackingRow(row.id, { batchId: e.target.value })} placeholder="Batch ID" /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottleName} onChange={(e) => updateRepackingRow(row.id, { bottleName: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packSize} onChange={(e) => updateRepackingRow(row.id, { packSize: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packType} onChange={(e) => updateRepackingRow(row.id, { packType: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.cartons} onChange={(e) => updateRepackingRow(row.id, { cartons: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottles} onChange={(e) => updateRepackingRow(row.id, { bottles: e.target.value })} /></td>
                          <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.resortingDate} onChange={(e) => updateRepackingRow(row.id, { resortingDate: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.okQty} onChange={(e) => updateRepackingRow(row.id, { okQty: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.rejected} onChange={(e) => updateRepackingRow(row.id, { rejected: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.balance} onChange={(e) => updateRepackingRow(row.id, { balance: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.remarks} onChange={(e) => updateRepackingRow(row.id, { remarks: e.target.value })} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {selectedLog?.kind === 'rfc' && (
                <div className="prm-report-left w-full min-w-0 overflow-x-auto">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-bold text-slate-800">RFC - Return from Cust.</div>
                    {statusFilter !== 'completed' && (
                      <button type="button" className="prm-action-btn prm-action-btn--outline" onClick={() => setRfcRows((p) => [...p, emptyRfcRow()])} disabled={!canEdit}>
                        <Plus size={14} /> Add Row
                      </button>
                    )}
                  </div>
                  <table
                    className="prm-grid prm-grid--sqc prm-input-sheet table-fixed w-full text-xs"
                    style={{ minWidth: inputSheetMinWidth(RFC_TABLE_COLUMNS) }}
                  >
                    <InputTableLayout prefix="rfc" columns={RFC_TABLE_COLUMNS} />
                    <tbody>
                      {rfcPageRows.map((row) => (
                        <tr key={row.id}>
                          <td className="prm-input-cell prm-input-check-cell"><input type="checkbox" checked={row.checked} onChange={(e) => updateRfcRow(row.id, { checked: e.target.checked })} disabled={!canEdit || row.status === 'completed'} /></td>
                          <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.date} onChange={(e) => updateRfcRow(row.id, { date: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.batchId} onChange={(e) => updateRfcRow(row.id, { batchId: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottleName} onChange={(e) => updateRfcRow(row.id, { bottleName: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packSize} onChange={(e) => updateRfcRow(row.id, { packSize: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packType} onChange={(e) => updateRfcRow(row.id, { packType: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.cartons} onChange={(e) => updateRfcRow(row.id, { cartons: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottles} onChange={(e) => updateRfcRow(row.id, { bottles: e.target.value })} /></td>
                          <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.resortingDate} onChange={(e) => updateRfcRow(row.id, { resortingDate: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.okQty} onChange={(e) => updateRfcRow(row.id, { okQty: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.rejected} onChange={(e) => updateRfcRow(row.id, { rejected: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.balance} onChange={(e) => updateRfcRow(row.id, { balance: e.target.value })} /></td>
                          <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.remarks} onChange={(e) => updateRfcRow(row.id, { remarks: e.target.value })} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {statusFilter === 'completed' && !loading && !loadError && (
                <div className="prm-pagination print:hidden mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3">
                  <span className="text-xs font-medium text-slate-600">
                    Showing {activeEntryCount === 0 ? 0 : completedPageStart + 1}–{completedPageEnd} of {activeEntryCount} entries
                  </span>
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setCompletedPage((page) => Math.max(1, page - 1))}
                      disabled={activeCompletedPage <= 1}
                      className="inline-flex h-8 items-center rounded-md border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Previous
                    </button>
                    {completedPageNumbers.map((page, index) =>
                      page === 'ellipsis' ? (
                        <span key={`ellipsis-${index}`} className="px-1.5 text-xs text-slate-400" aria-hidden="true">
                          …
                        </span>
                      ) : (
                        <button
                          key={page}
                          type="button"
                          aria-current={page === activeCompletedPage ? 'page' : undefined}
                          onClick={() => setCompletedPage(page)}
                          className={`inline-flex h-8 min-w-8 items-center justify-center rounded-md border px-2 text-xs font-semibold transition-colors ${
                            page === activeCompletedPage
                              ? 'border-blue-600 bg-blue-600 text-white'
                              : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          {page}
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      onClick={() => setCompletedPage((page) => Math.min(completedTotalPages, page + 1))}
                      disabled={activeCompletedPage >= completedTotalPages}
                      className="inline-flex h-8 items-center rounded-md border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
        </div>
      </div>
    </div>
  );
};
